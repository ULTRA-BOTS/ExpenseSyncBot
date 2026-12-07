// Detect calendar-based bank payment series and closed-month residuals without side effects.
import Big from 'big.js';
import type { CurrencyCode } from '../../config/constants';
import {
  gappedMonthlyEvidence,
  paymentPurpose,
  possibleSubscriptionReason,
} from './payment-purpose';
import {
  chargeValue,
  dayDistance,
  moneyRound,
  monthIndex,
  normalizedCharges,
  type ProposalCharge,
  sameMoney,
  scheduledDate,
  validDate,
} from './subscription-data';
import type {
  BankProposalAnalysis,
  BankProposalCandidate,
  BankProposalDiagnostic,
  BankProposalInput,
  BankRelatedSeriesOption,
  ConfirmedSubscriptionSeries,
} from './subscription-types';

interface PaymentSeries {
  key: string;
  scope: string;
  currency: CurrencyCode;
  amount: number;
  anchor: number;
  interval: 1 | 3 | 6 | 12;
  history: ProposalCharge[];
  lastDate: string;
  lastScheduledMonth: number;
  confirmedAt?: string;
  confirmedSourceExternalId?: string;
}

function scheduledMonth(date: string, anchor: number): number {
  const month = monthIndex(date);
  return (
    [month - 1, month, month + 1].sort(
      (a, b) =>
        dayDistance(date, scheduledDate(a, anchor)) - dayDistance(date, scheduledDate(b, anchor)),
    )[0] ?? month
  );
}

function dueInterval(
  series: PaymentSeries,
  charge: ProposalCharge,
): PaymentSeries['interval'] | null {
  const intervals: PaymentSeries['interval'][] =
    !series.confirmedAt && series.history.length === 1 ? [1, 3, 6, 12] : [series.interval];
  for (const interval of intervals) {
    const expected = scheduledDate(series.lastScheduledMonth + interval, series.anchor);
    const previous = scheduledDate(series.lastScheduledMonth, series.anchor);
    const expectedGap = dayDistance(expected, previous);
    const actualGap = dayDistance(charge.tx.date, series.lastDate);
    if (dayDistance(charge.tx.date, expected) <= 3 && Math.abs(actualGap - expectedGap) <= 3)
      return interval;
  }
  return null;
}

function dueFor(series: PaymentSeries, charge: ProposalCharge): boolean {
  return dueInterval(series, charge) !== null;
}

function activeSeries(series: PaymentSeries, charge: ProposalCharge): boolean {
  if (series.scope !== charge.scope || series.currency !== charge.currency) return false;
  if (
    series.confirmedAt &&
    (series.confirmedAt.slice(0, 10) > charge.tx.date ||
      (series.history.length === 0 && charge.tx.date <= series.lastDate))
  )
    return false;
  const age = monthIndex(charge.tx.date) - monthIndex(series.lastDate);
  return (
    age >= 0 &&
    age <= (!series.confirmedAt && series.history.length === 1 ? 13 : series.interval + 1)
  );
}

function claimedByOtherIntervals(
  charge: ProposalCharge,
  confirmed: ConfirmedSubscriptionSeries[],
  interval: PaymentSeries['interval'],
): Set<string | undefined> {
  return new Set(
    confirmed
      .filter(
        (series) =>
          series.connectionId === charge.tx.connection_id &&
          series.accountId === charge.tx.account_id &&
          series.merchantKey === charge.merchantKey &&
          series.currency === charge.currency &&
          validDate(series.confirmedAt.slice(0, 10)) &&
          series.confirmedAt.slice(0, 10) <= charge.tx.date &&
          series.intervalMonths !== interval &&
          series.sourceExternalId,
      )
      .map((series) => series.sourceExternalId),
  );
}

function calendarSlots(
  matching: ProposalCharge[],
  start: number,
  anchor: number,
  interval: PaymentSeries['interval'],
  minimum: 2 | 3,
) {
  const nominal = Array.from({ length: minimum }, (_, index) =>
    scheduledDate(start + index * interval, anchor),
  );
  const slots = nominal.map((date, index) => {
    const month = start + index * interval;
    const lower = (Date.parse(scheduledDate(month - interval, anchor)) + Date.parse(date)) / 2;
    const upper = (Date.parse(date) + Date.parse(scheduledDate(month + interval, anchor))) / 2;
    return matching.filter((charge) => {
      const time = Date.parse(charge.tx.date);
      return time >= lower && time < upper;
    });
  });
  return { nominal, slots };
}

function evidenceFromSlots(
  slots: ProposalCharge[][],
  nominal: string[],
  occurrence: number,
  claimedElsewhere: Set<string | undefined>,
): ProposalCharge[] {
  const evidence: ProposalCharge[] = [];
  for (let index = 0; index < slots.length; index++) {
    const slot = slots[index];
    const date = nominal[index];
    const member = slot?.[occurrence - 1];
    if (
      !slot ||
      !date ||
      !member ||
      slot.some((charge) => dayDistance(charge.tx.date, date) > 3) ||
      claimedElsewhere.has(member.tx.external_id)
    )
      break;
    const previous = evidence.at(-1);
    const previousDate = nominal[index - 1];
    if (
      previous &&
      previousDate &&
      Math.abs(dayDistance(previous.tx.date, member.tx.date) - dayDistance(previousDate, date)) > 3
    )
      break;
    evidence.push(member);
  }
  return evidence;
}

function calendarEvidenceFrom(
  first: ProposalCharge,
  charge: ProposalCharge,
  matching: ProposalCharge[],
  interval: PaymentSeries['interval'],
  minimum: 2 | 3,
  claimedElsewhere: Set<string | undefined>,
): ProposalCharge[] | null {
  const start = monthIndex(first.tx.date);
  const anchor = Number(first.tx.date.slice(8, 10));
  const last = start + (minimum - 1) * interval;
  if (
    Math.abs(monthIndex(charge.tx.date) - last) > 1 ||
    dayDistance(charge.tx.date, scheduledDate(last, anchor)) > 3
  )
    return null;
  const { nominal, slots } = calendarSlots(matching, start, anchor, interval, minimum);
  const current = slots.at(-1) ?? [];
  const occurrence = current.length;
  if (
    !occurrence ||
    current.at(-1)?.tx.id !== charge.tx.id ||
    slots[0]?.[occurrence - 1]?.tx.id !== first.tx.id
  )
    return null;
  const evidence = evidenceFromSlots(slots, nominal, occurrence, claimedElsewhere);
  return evidence.length === minimum ? evidence : null;
}

// Recognize repeated cash-flow evidence without assigning a payment to a contract hypothesis.
export function independentCalendarEvidence(
  charge: ProposalCharge,
  past: ProposalCharge[],
  minimum: 2 | 3,
  confirmed: ConfirmedSubscriptionSeries[],
): ProposalCharge[] | null {
  const matching = [...past, charge].filter(
    (candidate) =>
      candidate.scope === charge.scope &&
      candidate.currency === charge.currency &&
      candidate.remaining > 0 &&
      sameMoney(candidate.amount, charge.amount, charge.currency),
  );
  if (matching.length < minimum) return null;
  for (const interval of [1, 3, 6, 12] as const) {
    const claimedElsewhere = claimedByOtherIntervals(charge, confirmed, interval);
    for (const first of matching) {
      const evidence = calendarEvidenceFrom(
        first,
        charge,
        matching,
        interval,
        minimum,
        claimedElsewhere,
      );
      if (evidence) return evidence;
    }
  }
  return null;
}

function quietCalendarPhase(
  charge: ProposalCharge,
  past: ProposalCharge[],
  amount: number,
  interval: PaymentSeries['interval'],
  minimum: 2 | 3,
): boolean {
  const cutoff = scheduledDate(monthIndex(charge.tx.date) - minimum * interval + 1, 1);
  const dates = [...past, charge]
    .filter(
      (c) =>
        c.scope === charge.scope &&
        c.currency === charge.currency &&
        c.tx.date >= cutoff &&
        sameMoney(c.amount, amount, charge.currency),
    )
    .map((c) => c.tx.date);
  return Array.from({ length: 31 }, (_, i) => i + 1).some((anchor) =>
    dates.every(
      (date) => dayDistance(date, scheduledDate(scheduledMonth(date, anchor), anchor)) > 3,
    ),
  );
}

function seededSeries(seed: ConfirmedSubscriptionSeries): PaymentSeries {
  return {
    key: seed.key,
    scope: JSON.stringify([seed.connectionId, seed.accountId, seed.merchantKey]),
    currency: seed.currency,
    amount: seed.expectedAmount,
    anchor: seed.anchorDay,
    interval: seed.intervalMonths,
    history: [],
    lastDate: seed.lastTransactionDate,
    lastScheduledMonth: scheduledMonth(seed.lastTransactionDate, seed.anchorDay),
    confirmedAt: seed.confirmedAt,
    ...(seed.sourceExternalId === undefined
      ? {}
      : { confirmedSourceExternalId: seed.sourceExternalId }),
  };
}

function totalValue(
  charges: ProposalCharge[],
  currency: CurrencyCode,
  input: BankProposalInput,
): number | null {
  let value = new Big(0);
  for (const charge of charges) {
    const amount = chargeValue(charge, currency, input);
    if (amount === null) return null;
    value = value.plus(amount);
  }
  return moneyRound(value.toNumber(), currency);
}

function topicFor(connectionId: number, input: BankProposalInput): number | null {
  return (
    input.connectionTopics?.find((connection) => connection.connectionId === connectionId)
      ?.topicId ?? null
  );
}

function baseCandidate(
  charges: ProposalCharge[],
  allCharges: ProposalCharge[],
  input: BankProposalInput,
  diagnostics: BankProposalDiagnostic[],
  monthly = false,
): BankProposalCandidate | null {
  const first = charges[0];
  if (!first || !first.tx.account_id) return null;
  const currency = charges.every((c) => c.currency === first.currency) ? first.currency : 'EUR';
  const amount = totalValue(charges, currency, input);
  if (amount === null) {
    diagnostics.push({ code: 'missing_dated_fx', transactionIds: charges.map((c) => c.tx.id) });
  }
  const accountScopes = [
    ...new Map(
      charges.map((charge) => [
        JSON.stringify([charge.tx.connection_id, charge.tx.account_id]),
        { connectionId: charge.tx.connection_id, accountId: charge.tx.account_id ?? '' },
      ]),
    ).values(),
  ];
  const nativeAmounts = [...new Set(charges.map((charge) => charge.currency))].map(
    (nativeCurrency) => ({
      currency: nativeCurrency,
      amount: moneyRound(
        charges
          .filter((charge) => charge.currency === nativeCurrency)
          .reduce((sum, charge) => sum.plus(charge.remaining), new Big(0))
          .toNumber(),
        nativeCurrency,
      ),
    }),
  );
  return {
    key: '',
    kind: 'monthly',
    merchantKey: monthly ? first.merchantGroupKey : first.merchantKey,
    suppressionKey: first.merchantGroupKey,
    merchantName: first.tx.merchant_normalized || first.tx.merchant || first.merchantKey,
    connectionId: first.tx.connection_id,
    accountId: first.tx.account_id,
    date: charges.at(-1)?.tx.date ?? first.tx.date,
    transactionIds: charges.map((c) => c.tx.id),
    matchedTransactionIds: allCharges
      .filter(
        (c) =>
          (monthly
            ? c.merchantGroupKey === first.merchantGroupKey &&
              topicFor(c.tx.connection_id, input) === topicFor(first.tx.connection_id, input)
            : c.scope === first.scope) &&
          c.matched &&
          c.tx.date.slice(0, 7) === (monthly ? input.month : first.tx.date.slice(0, 7)),
      )
      .map((c) => c.tx.id),
    evidenceTransactionIds: [],
    refundTransactionIds: charges.flatMap((charge) => charge.refundIds),
    reviewRequired: amount === null || charges.some((charge) => charge.reviewRequired),
    possibleExpenseIds: [...new Set(charges.flatMap((charge) => charge.possibleExpenseIds))],
    possibleMatches: charges
      .filter((charge) => charge.reviewRequired)
      .map((charge) => ({
        transactionId: charge.tx.id,
        expenseIds: charge.possibleExpenseIds,
      })),
    amount,
    ...(!monthly && charges.length === 1 ? { grossAmount: first.amount } : {}),
    currency,
    nativeAmounts,
    accountScopes,
    usdAmount: totalValue(charges, 'USD', input),
    eurAmount: totalValue(charges, 'EUR', input),
    reason: '',
    mcc: first.tx.mcc,
  };
}

function actionable(charge: ProposalCharge): boolean {
  return (
    !charge.matched &&
    !charge.blocked &&
    !charge.tx.edit_in_progress &&
    !charge.tx.awaiting_comment &&
    charge.remaining > 0 &&
    charge.tx.status !== 'skipped' &&
    charge.tx.status !== 'skipped_reversal'
  );
}

interface DetectionState {
  charges: ProposalCharge[];
  input: BankProposalInput;
  diagnostics: BankProposalDiagnostic[];
  minimum: 2 | 3;
  series: PaymentSeries[];
  proposals: BankProposalCandidate[];
  classified: Set<number>;
  past: ProposalCharge[];
  observed: ProposalCharge[];
}
interface ChargeHypotheses {
  relevant: PaymentSeries[];
  exactMatches: PaymentSeries[];
  due: PaymentSeries[];
  continuation: PaymentSeries | undefined;
  quietFor: (amount: number, interval: PaymentSeries['interval']) => boolean;
  isEstablished: (series: PaymentSeries) => boolean;
}
interface SeriesDecision {
  selected: PaymentSeries | undefined;
  previousSeries?: PaymentSeries;
  kind: BankProposalCandidate['kind'] | null;
  reason: string;
  expectedAmount: number | undefined;
  relatedSeriesKeys: string[] | undefined;
  ambiguousMatches: PaymentSeries[];
}

function chargeCandidate(charge: ProposalCharge, state: DetectionState) {
  const candidate = baseCandidate([charge], state.charges, state.input, state.diagnostics);
  return candidate
    ? {
        ...candidate,
        key: JSON.stringify(['charge', charge.tx.connection_id, charge.tx.external_id]),
      }
    : null;
}

function proposeAnsweredPurpose(
  charge: ProposalCharge,
  purpose: 'manual' | 'one_off' | 'unknown',
  state: DetectionState,
): void {
  if (!actionable(charge)) return;
  const candidate = chargeCandidate(charge, state);
  if (!candidate) return;
  state.proposals.push({
    ...candidate,
    kind:
      purpose === 'manual'
        ? 'manual_payment'
        : purpose === 'one_off'
          ? 'one_off'
          : 'possible_subscription',
    reason:
      purpose === 'manual'
        ? 'Пополнение по необходимости, без фиксированного графика.'
        : purpose === 'one_off'
          ? 'Разовая покупка.'
          : 'Назначение платежа пока не установлено.',
    purposeQuestion: false,
  });
}

// A reviewed seed replaces learned history only through a proven shared source, never price/date similarity.
function relevantSeries(series: PaymentSeries[], charge: ProposalCharge): PaymentSeries[] {
  const active = series.filter((candidate) => activeSeries(candidate, charge));
  return active.filter(
    (candidate) =>
      candidate.confirmedAt ||
      !active.some(
        (confirmed) =>
          confirmed.confirmedAt &&
          (confirmed.key === candidate.key ||
            (confirmed.confirmedSourceExternalId &&
              candidate.history.some(
                (history) => history.tx.external_id === confirmed.confirmedSourceExternalId,
              ))),
      ),
  );
}

function calendarContinuation(
  charge: ProposalCharge,
  state: DetectionState,
  relevant: PaymentSeries[],
  exactMatches: PaymentSeries[],
  due: PaymentSeries[],
  isEstablished: ChargeHypotheses['isEstablished'],
): PaymentSeries | undefined {
  const exact = exactMatches.length === 1 ? exactMatches[0] : undefined;
  const calendar = due.length === 1 ? due[0] : undefined;
  const knownIds = new Set([
    ...(calendar?.history ?? []).map((previous) => previous.tx.id),
    ...relevant
      .filter(isEstablished)
      .flatMap((series) => series.history.map((previous) => previous.tx.id)),
  ]);
  const cleanHistory = state.past
    .filter((previous) => previous.scope === charge.scope && previous.currency === charge.currency)
    .every((previous) => knownIds.has(previous.tx.id));
  return exact ?? (calendar && (isEstablished(calendar) || cleanHistory) ? calendar : undefined);
}

function hypothesesFor(charge: ProposalCharge, state: DetectionState): ChargeHypotheses {
  const quietCache = new Map<string, boolean>();
  const quietFor = (amount: number, interval: PaymentSeries['interval']): boolean => {
    const key = JSON.stringify([amount, interval]);
    const cached = quietCache.get(key);
    if (cached !== undefined) return cached;
    const value = quietCalendarPhase(charge, state.past, amount, interval, state.minimum);
    quietCache.set(key, value);
    return value;
  };
  const isEstablished = (series: PaymentSeries): boolean =>
    Boolean(series.confirmedAt) ||
    (series.history.length >= state.minimum && quietFor(series.amount, series.interval));
  const relevant = relevantSeries(state.series, charge);
  const exactMatches = relevant.filter(
    (series) => sameMoney(series.amount, charge.amount, charge.currency) && dueFor(series, charge),
  );
  const due = relevant.filter((series) => dueFor(series, charge));
  return {
    relevant,
    exactMatches,
    due,
    quietFor,
    isEstablished,
    continuation: calendarContinuation(charge, state, relevant, exactMatches, due, isEstablished),
  };
}

function emptyDecision(selected?: PaymentSeries): SeriesDecision {
  return {
    selected,
    kind: null,
    reason: '',
    expectedAmount: selected?.amount,
    relatedSeriesKeys: undefined,
    ambiguousMatches: [],
  };
}

function continueSeries(
  charge: ProposalCharge,
  continuation: PaymentSeries,
  isEstablished: ChargeHypotheses['isEstablished'],
): SeriesDecision {
  const decision = emptyDecision(continuation);
  const establishedBefore = isEstablished(continuation);
  const changed = !sameMoney(continuation.amount, charge.amount, charge.currency);
  continuation.interval = dueInterval(continuation, charge) ?? continuation.interval;
  // Keep the last observed regular payment before advancing this in-memory series.
  decision.previousSeries = { ...continuation, history: [...continuation.history] };
  continuation.history.push(charge);
  continuation.lastDate = charge.tx.date;
  continuation.lastScheduledMonth += continuation.interval;
  continuation.amount = charge.amount;
  if (isEstablished(continuation)) {
    decision.kind = changed && establishedBefore ? 'amount_change' : 'subscription';
    decision.reason =
      decision.kind === 'amount_change'
        ? 'Сумма отличается от предыдущих регулярных платежей.'
        : 'Списание повторяется по календарному графику.';
  }
  return decision;
}

function unassignedSeriesDecision(
  charge: ProposalCharge,
  state: DetectionState,
  hypotheses: ChargeHypotheses,
): SeriesDecision {
  const { relevant, exactMatches, due, isEstablished, quietFor } = hypotheses;
  const established = relevant.filter(isEstablished);
  const knownIds = new Set(
    established.flatMap((series) => series.history.map((previous) => previous.tx.id)),
  );
  const onlySeriesBefore = state.past
    .filter((previous) => previous.scope === charge.scope)
    .every((previous) => knownIds.has(previous.tx.id) || state.classified.has(previous.tx.id));
  const explicitContext =
    established.some((series) => series.confirmedAt) &&
    /\b(?:sub|subscr|subscription|subscriptions|recurring)\b/u.test(charge.merchantKey);
  const establishedExact = exactMatches.filter(isEstablished);
  if (exactMatches.length > 1 && establishedExact.length > 0) {
    return {
      ...emptyDecision(),
      ambiguousMatches: exactMatches,
      relatedSeriesKeys: [...new Set(exactMatches.map((series) => series.key))],
      kind: 'subscription',
      reason:
        'Списание подходит к нескольким регулярным платежам; связь с конкретной подпиской пока неизвестна.',
    };
  }
  const confirmedDue = due.filter((series) => series.confirmedAt);
  if (confirmedDue.length > 1) {
    return {
      ...emptyDecision(),
      ambiguousMatches: confirmedDue,
      relatedSeriesKeys: [...new Set(confirmedDue.map((series) => series.key))],
      kind: 'amount_change',
      reason:
        'Дата совпадает с несколькими подписками, но сумма отличается. Уточни, к какой подписке относится платёж.',
    };
  }
  if (
    established.length > 0 &&
    (onlySeriesBefore || explicitContext) &&
    (explicitContext || quietFor(charge.amount, 1))
  ) {
    const selected = established[0];
    return {
      ...emptyDecision(selected),
      relatedSeriesKeys: [...new Set(established.map((series) => series.key))],
      kind: 'off_cycle',
      reason: 'Платёж вне обычной даты; это может быть новая подписка или изменение существующей.',
    };
  }
  return emptyDecision();
}

function newSeries(charge: ProposalCharge): PaymentSeries {
  return {
    key: JSON.stringify(['series', charge.scope, charge.currency, charge.tx.external_id]),
    scope: charge.scope,
    currency: charge.currency,
    amount: charge.amount,
    anchor: Number(charge.tx.date.slice(8, 10)),
    interval: 1,
    history: [charge],
    lastDate: charge.tx.date,
    lastScheduledMonth: monthIndex(charge.tx.date),
  };
}

// Only an unambiguous decision may attach a concrete subscription baseline.
function seriesBaseline(
  decision: SeriesDecision,
): Pick<BankProposalCandidate, 'seriesKey' | 'anchorDay' | 'expectedAmount' | 'intervalMonths'> {
  if (decision.ambiguousMatches.length > 0) return {};
  if (decision.kind === 'off_cycle' && (decision.relatedSeriesKeys?.length ?? 0) !== 1) return {};
  const baseline = decision.selected;
  if (!baseline) return {};
  return {
    seriesKey: baseline.key,
    anchorDay: baseline.anchor,
    expectedAmount: decision.expectedAmount ?? baseline.amount,
    intervalMonths: baseline.interval,
  };
}

function relatedSeriesChoices(
  charge: ProposalCharge,
  decision: SeriesDecision,
  state: DetectionState,
): BankRelatedSeriesOption[] {
  if (!charge.tx.account_id) return [];
  const options: BankRelatedSeriesOption[] = [];
  const keys = decision.relatedSeriesKeys ?? (decision.selected ? [decision.selected.key] : []);
  for (const key of keys) {
    const series =
      decision.previousSeries?.key === key
        ? decision.previousSeries
        : state.series.find(
            (candidate) => candidate.key === key && candidate.scope === charge.scope,
          );
    if (!series || series.scope !== charge.scope) continue;
    const sourceExternalId =
      series.confirmedSourceExternalId ?? series.history.at(-1)?.tx.external_id;
    options.push({
      key: series.key,
      connectionId: charge.tx.connection_id,
      accountId: charge.tx.account_id,
      merchantKey: charge.merchantKey,
      currency: series.currency,
      expectedAmount: series.amount,
      anchorDay: series.anchor,
      intervalMonths: series.interval,
      lastTransactionDate: series.lastDate,
      ...(sourceExternalId === undefined ? {} : { sourceExternalId }),
    });
  }
  return options;
}

function proposeSeriesDecision(
  charge: ProposalCharge,
  decision: SeriesDecision,
  state: DetectionState,
): void {
  const { kind, selected, ambiguousMatches, relatedSeriesKeys } = decision;
  if (!kind || (!selected && ambiguousMatches.length === 0)) return;
  if (kind !== 'off_cycle') state.classified.add(charge.tx.id);
  if (!actionable(charge)) return;
  const candidate = chargeCandidate(charge, state);
  if (!candidate) return;
  const options = relatedSeriesChoices(charge, decision, state);
  state.proposals.push({
    ...candidate,
    kind,
    reason: decision.reason,
    recurrenceSource:
      selected?.confirmedAt || ambiguousMatches.some((series) => series.confirmedAt)
        ? 'confirmed'
        : 'calendar',
    ...(relatedSeriesKeys === undefined ? {} : { relatedSeriesKeys }),
    ...(options.length > 0 ? { relatedSeriesOptions: options } : {}),
    ...seriesBaseline(decision),
    evidenceTransactionIds:
      ambiguousMatches.length > 0
        ? [
            ...new Set(
              ambiguousMatches.flatMap((series) =>
                series.history.map((previous) => previous.tx.id),
              ),
            ),
          ]
        : (selected?.history ?? []).map((previous) => previous.tx.id),
  });
}

function proposeDescriptor(charge: ProposalCharge, state: DetectionState): boolean {
  if (
    !/\b(?:subscription|subscriptions|recurring)\b/u.test(charge.merchantKey) &&
    !/\S+\s+subscr$/u.test(charge.merchantKey)
  )
    return false;
  const candidate = chargeCandidate(charge, state);
  if (!candidate) return false;
  state.proposals.push({
    ...candidate,
    kind: 'subscription',
    recurrenceSource: 'descriptor',
    reason: 'В описании банковского списания указана подписка; период пока неизвестен.',
  });
  return true;
}

function independentEvidenceForCharge(charge: ProposalCharge, state: DetectionState) {
  const { input, past, minimum } = state;
  const confirmed = input.confirmedSeries ?? [];
  const two = independentCalendarEvidence(charge, past, 2, confirmed);
  const verifiedPrevious = two?.some(
    (previous) =>
      previous.tx.id !== charge.tx.id &&
      paymentPurpose(previous, { ...input, asOf: charge.tx.date }) === 'subscription',
  );
  return (
    (verifiedPrevious ? two : null) ??
    independentCalendarEvidence(charge, past, minimum, confirmed) ??
    gappedMonthlyEvidence(charge, past, confirmed)
  );
}

function proposeWithoutSeries(
  charge: ProposalCharge,
  state: DetectionState,
  hypotheses: ChargeHypotheses,
  purpose: ReturnType<typeof paymentPurpose>,
): void {
  const evidence = independentEvidenceForCharge(charge, state);
  if (evidence) {
    const candidate = chargeCandidate(charge, state);
    if (candidate)
      state.proposals.push({
        ...candidate,
        kind: 'subscription',
        recurrenceSource: 'calendar',
        reason:
          'Сумма повторяется по календарному графику; конкретная подписка пока не установлена.',
        evidenceTransactionIds: evidence.map((previous) => previous.tx.id),
      });
    return;
  }
  // Evidence-only proposals never mutate series, selected or classified.
  const prices = [
    ...new Set(hypotheses.relevant.filter(hypotheses.isEstablished).map((series) => series.amount)),
  ];
  const reason = possibleSubscriptionReason(charge, state.observed, prices);
  if (!reason && purpose !== 'subscription') return;
  const candidate = chargeCandidate(charge, state);
  if (!candidate) return;
  state.proposals.push({
    ...candidate,
    kind: purpose === 'subscription' ? 'subscription' : 'possible_subscription',
    ...(purpose === 'subscription' ? { recurrenceSource: 'confirmed' as const } : {}),
    reason:
      purpose === 'subscription'
        ? 'Назначение подписки подтверждено пользователем.'
        : (reason ?? ''),
  });
}

function withPurposeQuestion(
  candidate: BankProposalCandidate,
  state: DetectionState,
): BankProposalCandidate {
  const charge = state.charges.find((current) => current.tx.id === candidate.transactionIds[0]);
  const purpose = charge ? paymentPurpose(charge, state.input) : null;
  if (candidate.purposeQuestion === false) return candidate;
  if (purpose === 'subscription')
    return {
      ...candidate,
      kind: candidate.kind === 'possible_subscription' ? 'subscription' : candidate.kind,
      purposeQuestion: false,
      reason: 'Назначение подписки подтверждено пользователем.',
    };
  return {
    ...candidate,
    purposeQuestion:
      candidate.kind === 'possible_subscription' ||
      (candidate.kind === 'subscription' &&
        (candidate.recurrenceSource !== 'confirmed' ||
          (candidate.relatedSeriesKeys?.length ?? 0) > 1)) ||
      candidate.kind === 'amount_change' ||
      candidate.kind === 'off_cycle',
  };
}

function subscriptionCandidates(
  charges: ProposalCharge[],
  input: BankProposalInput,
  diagnostics: BankProposalDiagnostic[],
): BankProposalCandidate[] {
  const state: DetectionState = {
    charges,
    input,
    diagnostics,
    minimum: input.minimumOccurrences ?? 3,
    series: (input.confirmedSeries ?? [])
      .filter(
        (series) =>
          validDate(series.lastTransactionDate) &&
          validDate(series.confirmedAt.slice(0, 10)) &&
          Number.isFinite(series.expectedAmount) &&
          series.expectedAmount > 0 &&
          series.anchorDay >= 1 &&
          series.anchorDay <= 31,
      )
      .map(seededSeries),
    proposals: [],
    classified: new Set(),
    past: [],
    observed: [],
  };
  for (const charge of charges) {
    if (charge.remaining <= 0) continue;
    const hasConfirmedDueSeries = state.series.some(
      (series) =>
        Boolean(series.confirmedAt) && activeSeries(series, charge) && dueFor(series, charge),
    );
    const purpose = paymentPurpose(charge, input, hasConfirmedDueSeries);
    if (purpose === 'manual' || purpose === 'one_off' || purpose === 'unknown') {
      proposeAnsweredPurpose(charge, purpose, state);
      // Preserve novelty history without treating negative answers as calendar evidence.
      state.observed.push(charge);
      continue;
    }
    const hypotheses = hypothesesFor(charge, state);
    const decision = hypotheses.continuation
      ? continueSeries(charge, hypotheses.continuation, hypotheses.isEstablished)
      : unassignedSeriesDecision(charge, state, hypotheses);
    if (!hypotheses.continuation) state.series.push(newSeries(charge));
    proposeSeriesDecision(charge, decision, state);
    if (!decision.kind && actionable(charge) && !proposeDescriptor(charge, state)) {
      proposeWithoutSeries(charge, state, hypotheses, purpose);
    }
    state.past.push(charge);
    state.observed.push(charge);
  }
  return state.proposals.map((candidate) => withPurposeQuestion(candidate, state));
}

function monthlyChargeGroups(charges: ProposalCharge[], input: BankProposalInput) {
  const groups = new Map<string, ProposalCharge[]>();
  for (const charge of charges) {
    if (!actionable(charge) || charge.tx.date.slice(0, 7) !== input.month) continue;
    const groupKey = JSON.stringify([
      charge.merchantGroupKey,
      topicFor(charge.tx.connection_id, input),
    ]);
    const group = groups.get(groupKey) ?? [];
    group.push(charge);
    groups.set(groupKey, group);
  }
  return groups;
}

function monthlyCandidate(
  scope: string,
  group: ProposalCharge[],
  charges: ProposalCharge[],
  input: BankProposalInput,
  diagnostics: BankProposalDiagnostic[],
): BankProposalCandidate | null {
  const candidate = baseCandidate(group, charges, input, diagnostics, true);
  if (!candidate) return null;
  if (candidate.usdAmount === null)
    diagnostics.push({ code: 'missing_dated_fx', transactionIds: candidate.transactionIds });
  if (candidate.usdAmount !== null && candidate.usdAmount <= 10) return null;
  const missingFx =
    candidate.usdAmount === null || candidate.eurAmount === null || candidate.amount === null;
  return {
    ...candidate,
    key: JSON.stringify([
      'monthly',
      input.month,
      scope,
      group
        .map((charge) => [charge.tx.connection_id, charge.tx.external_id] as const)
        .sort((first, second) => first[0] - second[0] || first[1].localeCompare(second[1])),
    ]),
    reviewRequired: candidate.reviewRequired || missingFx,
    reason: missingFx
      ? 'Нужен подтверждённый курс на даты списаний; итог пока не рассчитан.'
      : candidate.reviewRequired
        ? 'Возможно, часть платежей уже записана; нужно сверить с найденными расходами.'
        : 'Не найдено соответствующих записей расходов за завершённый месяц.',
  };
}

function monthlyCandidates(
  charges: ProposalCharge[],
  input: BankProposalInput,
  diagnostics: BankProposalDiagnostic[],
): BankProposalCandidate[] {
  if (input.month >= input.asOf.slice(0, 7)) return [];
  const monthly: BankProposalCandidate[] = [];
  for (const [scope, group] of monthlyChargeGroups(charges, input)) {
    const candidate = monthlyCandidate(scope, group, charges, input, diagnostics);
    if (candidate) monthly.push(candidate);
  }
  return monthly;
}

export function analyzeBankProposals(input: BankProposalInput): BankProposalAnalysis {
  const diagnostics: BankProposalDiagnostic[] = [];
  if (!validDate(input.asOf) || !/^\d{4}-(0[1-9]|1[0-2])$/.test(input.month)) {
    return {
      subscriptions: [],
      monthly: [],
      diagnostics: [{ code: 'invalid_period', transactionIds: [] }],
    };
  }
  const charges = normalizedCharges(input, diagnostics);
  const subscriptions = subscriptionCandidates(charges, input, diagnostics);
  const monthly = monthlyCandidates(charges, input, diagnostics);
  return { subscriptions, monthly, diagnostics };
}
