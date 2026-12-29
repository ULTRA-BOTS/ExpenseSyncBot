// Stores bank proposal cards and commits a confirmation with its source links atomically.
import type { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import {
  bankMerchantIdentity,
  bankOriginalAmount,
  dayDistance,
  monthIndex,
  sameMoney,
  scheduledDate,
} from '../../services/bank/subscription-data';
import type {
  BankPaymentFeedback,
  BankPaymentPurpose,
  BankReconciliationHint,
  ConfirmedSubscriptionSeries,
} from '../../services/bank/subscription-types';
import type {
  BankProposalBatch,
  BankProposalConfirmation,
  BankProposalItem,
  BankProposalPayload,
  BankProposalSettings,
} from '../bank-proposals.types';
import type { BankTransaction } from '../types';

interface ItemRow extends Omit<BankProposalItem, 'payload' | 'category_candidates'> {
  payload_json: string;
  category_candidates_json: string;
}
interface StoredSeries extends Omit<ConfirmedSubscriptionSeries, 'intervalMonths'> {
  intervalMonths: ConfirmedSubscriptionSeries['intervalMonths'] | null;
}
interface SourceRow extends BankTransaction {
  is_excluded: number;
}

function parseItem(row: ItemRow): BankProposalItem {
  return {
    ...row,
    payload: JSON.parse(row.payload_json) as BankProposalPayload,
    category_candidates: JSON.parse(row.category_candidates_json) as number[],
  };
}

function purposePresentation(
  purpose: BankPaymentPurpose,
): Pick<BankProposalPayload, 'kind' | 'reason'> {
  switch (purpose) {
    case 'manual':
      return { kind: 'manual_payment', reason: 'Пополнение по необходимости.' };
    case 'one_off':
      return { kind: 'one_off', reason: 'Разовая покупка.' };
    case 'subscription':
      return { kind: 'subscription', reason: 'Подписка подтверждена.' };
    default:
      return { kind: 'possible_subscription', reason: 'Назначение пока не установлено.' };
  }
}

function seriesIdentity(item: BankProposalItem, isNew: boolean) {
  const payload = item.payload;
  if (
    !payload.connectionId ||
    !payload.accountId ||
    (!isNew && !payload.seriesKey) ||
    payload.amount === null
  )
    return null;
  const key = isNew ? `confirmed:${item.id}` : payload.seriesKey;
  if (!key) return null;
  return {
    key,
    connectionId: payload.connectionId,
    accountId: payload.accountId,
    amount: payload.amount,
  };
}

function seriesAnchor(
  payload: BankProposalPayload,
  previous: ConfirmedSubscriptionSeries | undefined,
  isNew: boolean,
): number {
  const sourceDay = Number(payload.date.slice(8, 10));
  return isNew ? sourceDay : (previous?.anchorDay ?? payload.anchorDay ?? sourceDay);
}

type SeriesPriceEvidence = Pick<
  ConfirmedSubscriptionSeries,
  'expectedAmount' | 'anchorDay' | 'intervalMonths' | 'lastTransactionDate' | 'sourceExternalId'
>;

function followsSeriesCalendar(date: string, baseline: SeriesPriceEvidence): boolean {
  const month = monthIndex(baseline.lastTransactionDate);
  const previousMonth =
    [month - 1, month, month + 1].sort(
      (a, b) =>
        dayDistance(baseline.lastTransactionDate, scheduledDate(a, baseline.anchorDay)) -
        dayDistance(baseline.lastTransactionDate, scheduledDate(b, baseline.anchorDay)),
    )[0] ?? month;
  const previous = scheduledDate(previousMonth, baseline.anchorDay);
  const expected = scheduledDate(previousMonth + baseline.intervalMonths, baseline.anchorDay);
  return (
    dayDistance(date, expected) <= 3 &&
    Math.abs(dayDistance(date, baseline.lastTransactionDate) - dayDistance(expected, previous)) <= 3
  );
}

function preservedSeriesPrice(
  payload: BankProposalPayload,
  previous: ConfirmedSubscriptionSeries | undefined,
  isNew: boolean,
): SeriesPriceEvidence | null | undefined {
  if (isNew) return undefined;
  const baseline =
    payload.relatedSeriesOptions?.find((option) => option.key === payload.seriesKey) ?? previous;
  if (!baseline) return payload.kind === 'off_cycle' ? null : undefined;
  return followsSeriesCalendar(payload.date, baseline) ? undefined : baseline;
}

export class BankProposalsRepository {
  constructor(private db: Database) {}

  settings(groupId: number): BankProposalSettings | null {
    this.db
      .query(`INSERT OR IGNORE INTO bank_proposal_settings (group_id)
      SELECT id FROM groups WHERE id = ?`)
      .run(groupId);
    return this.db
      .query<BankProposalSettings, [number]>(
        'SELECT * FROM bank_proposal_settings WHERE group_id = ?',
      )
      .get(groupId);
  }

  setEnabled(groupId: number, enabled: boolean, timezone: string): void {
    new Intl.DateTimeFormat('en', { timeZone: timezone }).format();
    this.settings(groupId);
    this.db
      .query(`UPDATE bank_proposal_settings
      SET enabled = ?, timezone = ?, enabled_at = CASE WHEN ? = 1 THEN COALESCE(enabled_at, ?) ELSE NULL END,
      updated_at = datetime('now') WHERE group_id = ?`)
      .run(enabled ? 1 : 0, timezone, enabled ? 1 : 0, new Date().toISOString(), groupId);
  }

  ensureBatch(groupId: number, periodKey: string, threadId: number | null): BankProposalBatch {
    this.db
      .query(`INSERT OR IGNORE INTO bank_proposal_batches
      (group_id, period_key, message_thread_id) VALUES (?, ?, ?)`)
      .run(groupId, periodKey, threadId);
    const batch = this.db
      .query<BankProposalBatch, [number, string]>(
        'SELECT * FROM bank_proposal_batches WHERE group_id = ? AND period_key = ?',
      )
      .get(groupId, periodKey);
    if (!batch) throw new Error('Bank proposal batch could not be persisted');
    return batch;
  }

  batch(id: number, groupId: number): BankProposalBatch | null {
    return this.db
      .query<BankProposalBatch, [number, number]>(
        'SELECT * FROM bank_proposal_batches WHERE id = ? AND group_id = ?',
      )
      .get(id, groupId);
  }

  claimDelivery(id: number, groupId: number): boolean {
    return (
      this.db
        .query(`UPDATE bank_proposal_batches SET delivery_state = 'sending',
      updated_at = datetime('now') WHERE id = ? AND group_id = ? AND delivery_state = 'pending'`)
        .run(id, groupId).changes === 1
    );
  }

  bindMessage(id: number, groupId: number, messageId: number): void {
    this.db
      .query(`UPDATE bank_proposal_batches SET telegram_message_id = ?, delivery_state = 'sent',
      updated_at = datetime('now') WHERE id = ? AND group_id = ?`)
      .run(messageId, id, groupId);
  }

  markDeliveryUnknown(id: number, groupId: number): void {
    this.db
      .query(`UPDATE bank_proposal_batches SET delivery_state = 'unknown',
      updated_at = datetime('now') WHERE id = ? AND group_id = ? AND delivery_state = 'sending'`)
      .run(id, groupId);
  }

  find(id: number, groupId: number): BankProposalItem | null {
    const row = this.db
      .query<ItemRow, [number, number]>(
        'SELECT * FROM bank_proposal_items WHERE id = ? AND group_id = ? AND id NOT IN (SELECT id FROM bank_tbc_protected_proposals)',
      )
      .get(id, groupId);
    return row ? parseItem(row) : null;
  }

  list(batchId: number, groupId: number): BankProposalItem[] {
    return this.db
      .query<ItemRow, [number, number]>(
        'SELECT * FROM bank_proposal_items WHERE batch_id = ? AND group_id = ? AND id NOT IN (SELECT id FROM bank_tbc_protected_proposals) ORDER BY id',
      )
      .all(batchId, groupId)
      .map(parseItem);
  }

  sources(groupId: number, ids: number[]): SourceRow[] {
    const unique = [...new Set(ids)].sort((a, b) => a - b);
    if (unique.length === 0) return [];
    return this.db
      .query<SourceRow, (number | string)[]>(`
      SELECT bt.*, COALESCE(ba.is_excluded, 0) AS is_excluded
      FROM bank_transactions bt JOIN bank_connections bc ON bc.id = bt.connection_id
      LEFT JOIN bank_accounts ba ON ba.connection_id = bt.connection_id AND ba.account_id = bt.account_id
      WHERE bc.group_id = ? AND bt.id IN (SELECT value FROM json_each(?))
        AND bt.id NOT IN (SELECT id FROM bank_tbc_protected_transactions) ORDER BY bt.id
    `)
      .all(groupId, JSON.stringify(unique));
  }

  private sourceHash(groupId: number, payload: BankProposalPayload): string | null {
    const ids = [
      ...new Set([
        ...payload.transactionIds,
        ...payload.matchedTransactionIds,
        ...(payload.refundTransactionIds ?? []),
      ]),
    ];
    const rows = this.sources(groupId, ids);
    if (rows.length !== ids.length || payload.transactionIds.length === 0) return null;
    const facts = rows.map((tx) => ({
      id: tx.id,
      connectionId: tx.connection_id,
      accountId: tx.account_id,
      date: tx.date,
      amount: tx.amount,
      currency: tx.currency,
      invoiceAmount: tx.invoice_amount,
      invoiceCurrency: tx.invoice_currency,
      merchant: tx.merchant,
      mcc: tx.mcc,
      sign: tx.sign_type,
      matchedExpense: tx.matched_expense_id,
      matchedReceipt: tx.matched_receipt_id,
      editing: tx.edit_in_progress,
      commentPending: tx.awaiting_comment,
      excluded: tx.is_excluded,
      status: tx.status,
      booked: tx.booked_at !== null && tx.booked_at !== undefined,
    }));
    return createHash('sha256').update(JSON.stringify(facts)).digest('hex');
  }

  upsert(groupId: number, batchId: number, payload: BankProposalPayload): BankProposalItem | null {
    const suppressionKey = payload.suppressionKey ?? payload.merchantKey;
    if (!this.batch(batchId, groupId) || this.isSuppressed(groupId, suppressionKey)) return null;
    const sourceHash = this.sourceHash(groupId, payload);
    if (
      !sourceHash ||
      (payload.amount === null
        ? !payload.reviewRequired || !payload.nativeAmounts?.length
        : !Number.isFinite(payload.amount) || payload.amount <= 0)
    )
      return null;
    return this.db.transaction(() => {
      const old = this.db
        .query<ItemRow, [number, string]>(
          'SELECT * FROM bank_proposal_items WHERE group_id = ? AND candidate_key = ?',
        )
        .get(groupId, payload.key);
      if (old && old.status !== 'pending' && old.status !== 'stale') return parseItem(old);
      const payloadJson = JSON.stringify(payload);
      if (old) {
        if (
          old.payload_json !== payloadJson ||
          old.source_hash !== sourceHash ||
          old.status === 'stale'
        ) {
          this.db
            .query(`UPDATE bank_proposal_items SET payload_json = ?, source_hash = ?, merchant_key = ?,
            status = 'pending', revision = revision + 1, updated_at = datetime('now')
            WHERE id = ? AND group_id = ?`)
            .run(payloadJson, sourceHash, suppressionKey, old.id, groupId);
        }
        return this.find(old.id, groupId);
      }
      const result = this.db
        .query(`INSERT INTO bank_proposal_items
        (group_id, batch_id, candidate_key, merchant_key, payload_json, source_hash)
        VALUES (?, ?, ?, ?, ?, ?)`)
        .run(groupId, batchId, payload.key, suppressionKey, payloadJson, sourceHash);
      return this.find(Number(result.lastInsertRowid), groupId);
    })();
  }

  setCategories(id: number, groupId: number, ids: number[]): void {
    this.db.transaction(() => {
      const item = this.find(id, groupId);
      if (!item || item.status !== 'pending') return;
      const valid = [...new Set(ids)]
        .filter((categoryId) => this.categoryName(categoryId, groupId))
        .slice(0, 3);
      const selected =
        item.category_id && this.categoryName(item.category_id, groupId)
          ? item.category_id
          : (valid[0] ?? null);
      const serialized = JSON.stringify(valid);
      if (serialized === JSON.stringify(item.category_candidates) && selected === item.category_id)
        return;
      this.db
        .query(`UPDATE bank_proposal_items SET category_candidates_json = ?, category_id = ?,
        revision = revision + 1, updated_at = datetime('now') WHERE id = ? AND group_id = ?`)
        .run(serialized, selected, id, groupId);
    })();
  }

  categoryName(id: number, groupId: number): string | null {
    return (
      this.db
        .query<{ name: string }, [number, number]>(
          'SELECT name FROM categories WHERE id = ? AND group_id = ?',
        )
        .get(id, groupId)?.name ?? null
    );
  }

  selectCategory(id: number, groupId: number, revision: number, categoryId: number): boolean {
    if (!this.categoryName(categoryId, groupId)) return false;
    return (
      this.db
        .query(`UPDATE bank_proposal_items SET category_id = ?, revision = revision + 1,
      updated_at = datetime('now') WHERE id = ? AND group_id = ? AND revision = ? AND status = 'pending'`)
        .run(categoryId, id, groupId, revision).changes === 1
    );
  }

  isSuppressed(groupId: number, merchantKey: string): boolean {
    return !!this.db
      .query<{ found: number }, [number, string]>(
        'SELECT 1 AS found FROM bank_proposal_suppressions WHERE group_id = ? AND merchant_key = ?',
      )
      .get(groupId, merchantKey);
  }

  dismiss(
    id: number,
    groupId: number,
    revision: number,
    status: 'skipped' | 'suppressed',
  ): boolean {
    return this.db.transaction(() => {
      const item = this.find(id, groupId);
      if (!item || item.status !== 'pending' || item.revision !== revision) return false;
      this.db
        .query(`UPDATE bank_proposal_items SET status = ?, revision = revision + 1,
        updated_at = datetime('now') WHERE id = ? AND group_id = ?`)
        .run(status, id, groupId);
      if (status === 'suppressed') {
        this.db
          .query(
            'INSERT OR IGNORE INTO bank_proposal_suppressions (group_id, merchant_key) VALUES (?, ?)',
          )
          .run(groupId, item.merchant_key);
        this.db
          .query(`UPDATE bank_proposal_items SET status = 'suppressed', revision = revision + 1
          WHERE group_id = ? AND merchant_key = ? AND status = 'pending'`)
          .run(groupId, item.merchant_key);
      }
      return true;
    })();
  }

  reconciliationHints(groupId: number): BankReconciliationHint[] {
    return this.db
      .query<
        {
          connection_id: number;
          external_id: string;
          possible_expense_ids_json: string;
          evidence_at: string;
          source: string;
          resolution: 'new' | null;
        },
        [number]
      >(`
      SELECT h.* FROM bank_reconciliation_hints h
      JOIN bank_connections bc ON bc.id = h.connection_id WHERE bc.group_id = ?
    `)
      .all(groupId)
      .map((row) => ({
        connectionId: row.connection_id,
        externalId: row.external_id,
        possibleExpenseIds: JSON.parse(row.possible_expense_ids_json) as number[],
        evidenceAt: row.evidence_at,
        source: row.source,
        ...(row.resolution === 'new' ? { resolution: 'new' as const } : {}),
      }));
  }

  /** Resolve one source at a time; a monthly card may contain several different manual matches. */
  reviewSource(
    id: number,
    groupId: number,
    revision: number,
    transactionId: number,
    expenseId: number | null,
  ): boolean {
    return this.db.transaction(() => {
      const item = this.find(id, groupId);
      if (
        !item ||
        item.status !== 'pending' ||
        item.revision !== revision ||
        !item.payload.transactionIds.includes(transactionId) ||
        this.sourceHash(groupId, item.payload) !== item.source_hash
      )
        return false;
      const source = this.sources(groupId, [transactionId])[0];
      if (
        !source ||
        source.matched_expense_id ||
        source.matched_receipt_id ||
        source.edit_in_progress ||
        source.awaiting_comment ||
        source.is_excluded ||
        source.sign_type !== 'debit'
      )
        return false;
      const possible = item.payload.possibleMatches?.find(
        (match) => match.transactionId === transactionId,
      );
      if (expenseId !== null) {
        const expense = this.db
          .query<{ id: number }, [number, number]>(
            'SELECT id FROM expenses WHERE id = ? AND group_id = ?',
          )
          .get(expenseId, groupId);
        if (!expense || !possible?.expenseIds.includes(expenseId)) return false;
        this.db
          .query(`UPDATE bank_transactions SET matched_expense_id = ?, status = 'confirmed'
          WHERE id = ? AND matched_expense_id IS NULL AND matched_receipt_id IS NULL`)
          .run(expenseId, transactionId);
      } else {
        this.db
          .query(`INSERT INTO bank_reconciliation_hints
          (connection_id, external_id, possible_expense_ids_json, evidence_at, source, resolution)
          VALUES (?, ?, '[]', ?, 'user-confirmed-new', 'new')
          ON CONFLICT(connection_id, external_id) DO UPDATE SET
            possible_expense_ids_json = '[]', evidence_at = excluded.evidence_at,
            source = excluded.source, resolution = 'new'`)
          .run(source.connection_id, source.external_id, new Date().toISOString());
      }
      const allMatched = this.sources(groupId, item.payload.transactionIds).every(
        (tx) => tx.matched_expense_id !== null || tx.matched_receipt_id !== null,
      );
      this.db
        .query(`UPDATE bank_proposal_items SET status = ?, revision = revision + 1,
        updated_at = datetime('now') WHERE id = ? AND group_id = ?`)
        .run(allMatched ? 'matched' : 'pending', id, groupId);
      return true;
    })();
  }

  paymentFeedback(groupId: number): BankPaymentFeedback[] {
    return this.db
      .query<{ payload_json: string }, [number]>(
        'SELECT f.payload_json FROM bank_payment_feedback f JOIN bank_connections c ON c.id=f.connection_id WHERE f.group_id=? AND c.group_id=f.group_id',
      )
      .all(groupId)
      .map((row) => JSON.parse(row.payload_json) as BankPaymentFeedback);
  }

  private paymentFeedbackFor(
    item: BankProposalItem,
    purpose: BankPaymentPurpose,
  ): BankPaymentFeedback | null {
    if (item.payload.transactionIds.length !== 1) return null;
    const source = this.sources(item.group_id, item.payload.transactionIds)[0];
    if (
      !source?.account_id ||
      source.connection_id !== item.payload.connectionId ||
      source.account_id !== item.payload.accountId ||
      source.date !== item.payload.date ||
      source.sign_type !== 'debit' ||
      source.is_excluded ||
      (item.status === 'recorded' && source.matched_expense_id !== item.expense_id)
    )
      return null;
    const original = bankOriginalAmount(source);
    if (
      !original ||
      original.currency !== item.payload.currency ||
      bankMerchantIdentity(source.merchant || source.merchant_normalized || '', source.mcc) !==
        item.payload.merchantKey ||
      !sameMoney(
        original.amount,
        item.payload.grossAmount ?? item.payload.amount ?? 0,
        original.currency,
      )
    )
      return null;
    const feedback: BankPaymentFeedback = {
      connectionId: source.connection_id,
      accountId: source.account_id,
      merchantKey: item.payload.merchantKey,
      currency: item.payload.currency,
      externalId: source.external_id,
      sourceDate: source.date,
      observedAt: new Date().toISOString(),
      purpose,
    };
    return feedback;
  }

  private storePaymentFeedback(groupId: number, feedback: BankPaymentFeedback): void {
    this.db
      .query(`INSERT INTO bank_payment_feedback(group_id,connection_id,external_id,payload_json) VALUES(?,?,?,?)
      ON CONFLICT(group_id,connection_id,external_id) DO UPDATE SET payload_json=excluded.payload_json`)
      .run(groupId, feedback.connectionId, feedback.externalId, JSON.stringify(feedback));
  }

  private purposeAnswerItem(
    id: number,
    groupId: number,
    revision: number,
  ): BankProposalItem | null {
    const item = this.find(id, groupId);
    if (
      !item ||
      item.revision !== revision ||
      item.payload.kind === 'monthly' ||
      !item.payload.purposeQuestion ||
      (item.status !== 'pending' &&
        !(item.status === 'recorded' && item.relation_state === 'pending')) ||
      item.payload.transactionIds.length !== 1
    )
      return null;
    if (item.status === 'pending' && this.sourceHash(groupId, item.payload) !== item.source_hash)
      return null;
    return item;
  }

  private savePurposeSeries(item: BankProposalItem, purpose: BankPaymentPurpose): boolean {
    if (
      purpose === 'subscription' &&
      item.payload.kind === 'subscription' &&
      item.payload.seriesKey &&
      item.payload.intervalMonths
    )
      return this.saveSeries(item, false);
    return true;
  }

  private writePurposeAnswer(item: BankProposalItem, purpose: BankPaymentPurpose): void {
    // Recording does not confirm a subscription; this answer alone writes no expense.
    if (item.status === 'recorded') {
      this.db
        .query(`UPDATE bank_proposal_items SET relation_state='unknown', revision=revision+1,
        payload_json=?, updated_at=datetime('now') WHERE id=? AND group_id=?`)
        .run(
          JSON.stringify({
            ...item.payload,
            purposeQuestion: false,
            ...purposePresentation(purpose),
          }),
          item.id,
          item.group_id,
        );
      return;
    }
    this.db
      .query('UPDATE bank_proposal_items SET revision=revision+1 WHERE id=? AND group_id=?')
      .run(item.id, item.group_id);
  }

  /** User answers about a specific source. Manual applies only to future top-ups with the exact same scope. */
  resolvePurpose(
    id: number,
    groupId: number,
    revision: number,
    purpose: BankPaymentPurpose,
  ): boolean {
    return this.db.transaction(() => {
      const item = this.purposeAnswerItem(id, groupId, revision);
      if (!item) return false;
      const feedback = this.paymentFeedbackFor(item, purpose);
      if (!feedback || !this.savePurposeSeries(item, purpose)) return false;
      this.storePaymentFeedback(groupId, feedback);
      this.writePurposeAnswer(item, purpose);
      return true;
    })();
  }

  confirmedSeries(groupId: number): ConfirmedSubscriptionSeries[] {
    return this.db
      .query<{ payload_json: string }, [number]>(
        'SELECT payload_json FROM bank_subscription_series WHERE group_id = ?',
      )
      .all(groupId)
      .map((row) => JSON.parse(row.payload_json) as StoredSeries)
      .filter(
        (series): series is ConfirmedSubscriptionSeries =>
          series.intervalMonths !== null && [1, 3, 6, 12].includes(series.intervalMonths),
      );
  }

  private singleSourceExternalId(item: BankProposalItem): string | undefined {
    if (item.payload.transactionIds.length !== 1) return undefined;
    return this.sources(item.group_id, item.payload.transactionIds)[0]?.external_id;
  }

  private saveSeries(item: BankProposalItem, isNew: boolean): boolean {
    const identity = seriesIdentity(item, isNew);
    if (!identity) return false;
    const payload = item.payload;
    const previous = this.confirmedSeries(item.group_id).find(
      (series) => series.key === identity.key,
    );
    // A late answer confirms this old payment's purpose, not a rollback of newer billing evidence.
    if (previous && previous.lastTransactionDate > payload.date) return true;
    const intervalMonths = isNew
      ? null
      : (previous?.intervalMonths ?? payload.intervalMonths ?? null);
    if (!isNew && intervalMonths === null) return false;
    // An extra charge confirms identity, not a new recurring price or calendar reference.
    const preserved = preservedSeriesPrice(payload, previous, isNew);
    if (preserved === null) return false;
    const sourceExternalId = preserved
      ? preserved.sourceExternalId
      : this.singleSourceExternalId(item);
    const series: StoredSeries = {
      key: identity.key,
      connectionId: identity.connectionId,
      accountId: identity.accountId,
      merchantKey: payload.merchantKey,
      currency: payload.currency,
      expectedAmount: preserved?.expectedAmount ?? payload.grossAmount ?? identity.amount,
      anchorDay: seriesAnchor(payload, previous, isNew),
      intervalMonths,
      confirmedAt: new Date().toISOString(),
      lastTransactionDate: preserved?.lastTransactionDate ?? payload.date,
      ...(sourceExternalId ? { sourceExternalId } : {}),
    };
    this.db
      .query(`INSERT INTO bank_subscription_series (group_id, series_key, payload_json)
      VALUES (?, ?, ?) ON CONFLICT(group_id, series_key) DO UPDATE SET payload_json = excluded.payload_json`)
      .run(item.group_id, identity.key, JSON.stringify(series));
    return true;
  }

  private relationAnswerItem(
    id: number,
    groupId: number,
    revision: number,
    relation: 'same' | 'new' | 'unknown',
  ): BankProposalItem | null {
    const item = this.find(id, groupId);
    if (
      !item ||
      item.status !== 'recorded' ||
      item.revision !== revision ||
      item.relation_state !== 'pending'
    )
      return null;
    if (relation === 'same' && !item.payload.seriesKey) return null;
    return item;
  }

  resolveRelation(
    id: number,
    groupId: number,
    revision: number,
    relation: 'same' | 'new' | 'unknown',
  ): boolean {
    return this.db.transaction(() => {
      const item = this.relationAnswerItem(id, groupId, revision, relation);
      if (!item) return false;
      // New-series answers teach the next charge even when the period is not yet established.
      const needsFeedback =
        item.payload.purposeQuestion && item.payload.transactionIds.length === 1;
      const checksSource =
        needsFeedback || (relation !== 'unknown' && item.payload.transactionIds.length === 1);
      const feedback = checksSource
        ? this.paymentFeedbackFor(item, relation === 'unknown' ? 'unknown' : 'subscription')
        : null;
      if (checksSource && !feedback) return false;
      if (relation === 'same' && !this.saveSeries(item, false)) return false;
      if (relation === 'new' && !this.saveSeries(item, true)) return false;
      // A rejected relation must not teach the detector a subscription it did not accept.
      if (needsFeedback && feedback) this.storePaymentFeedback(groupId, feedback);
      this.db
        .query(`UPDATE bank_proposal_items SET relation_state = ?, revision = revision + 1,
        updated_at = datetime('now') WHERE id = ? AND group_id = ?`)
        .run(relation, id, groupId);
      return true;
    })();
  }

  private seriesChoiceItem(
    id: number,
    groupId: number,
    revision: number,
    messageId: number,
    threadId: number | null,
  ): BankProposalItem | null {
    const item = this.relationAnswerItem(id, groupId, revision, 'unknown');
    if (
      !item ||
      item.payload.transactionIds.length !== 1 ||
      (item.payload.relatedSeriesOptions?.length ?? 0) < 2
    )
      return null;
    const batch = this.batch(item.batch_id, groupId);
    return batch?.telegram_message_id === messageId && batch.message_thread_id === threadId
      ? item
      : null;
  }

  private selectedSeriesItem(
    item: BankProposalItem,
    optionNumber: number,
    current: BankProposalPayload | null,
  ): BankProposalItem | null {
    if (
      !Number.isSafeInteger(optionNumber) ||
      optionNumber < 1 ||
      !current ||
      current.key !== item.candidate_key ||
      JSON.stringify(current) !== JSON.stringify(item.payload)
    )
      return null;
    const option = current.relatedSeriesOptions?.[optionNumber - 1];
    if (
      !option ||
      !current.relatedSeriesKeys?.includes(option.key) ||
      option.connectionId !== current.connectionId ||
      option.accountId !== current.accountId ||
      option.merchantKey !== current.merchantKey ||
      option.currency !== current.currency
    )
      return null;
    return {
      ...item,
      payload: {
        ...current,
        seriesKey: option.key,
        anchorDay: option.anchorDay,
        expectedAmount: option.expectedAmount,
        intervalMonths: option.intervalMonths,
        relatedSeriesKeys: [option.key],
        relatedSeriesOptions: [option],
        purposeQuestion: false,
        recurrenceSource: 'confirmed',
        reason: 'Связано с выбранной подпиской.',
      },
    };
  }

  /** A relationship choice teaches only the selected, freshly verified calendar; it never writes an expense. */
  resolveSeriesChoice(
    id: number,
    groupId: number,
    revision: number,
    optionNumber: number,
    messageId: number,
    threadId: number | null,
    refresh: () => BankProposalPayload | null,
  ): boolean {
    return this.db.transaction(() => {
      const item = this.seriesChoiceItem(id, groupId, revision, messageId, threadId);
      if (!item) return false;
      const selected = this.selectedSeriesItem(item, optionNumber, refresh());
      if (!selected) return false;
      const feedback = this.paymentFeedbackFor(selected, 'subscription');
      if (!feedback || !this.saveSeries(selected, false)) return false;
      this.storePaymentFeedback(groupId, feedback);
      this.db
        .query(`UPDATE bank_proposal_items SET relation_state='same',payload_json=?,revision=revision+1,
        updated_at=datetime('now') WHERE id=? AND group_id=?`)
        .run(JSON.stringify(selected.payload), id, groupId);
      return true;
    })();
  }

  markStale(id: number, groupId: number): void {
    this.db
      .query(`UPDATE bank_proposal_items SET status = 'stale', revision = revision + 1,
      updated_at = datetime('now') WHERE id = ? AND group_id = ? AND status = 'pending'`)
      .run(id, groupId);
  }

  private confirmationGate(
    item: BankProposalItem,
    revision: number,
    messageId: number,
    threadId: number | null,
  ): BankProposalConfirmation | null {
    const batch = this.batch(item.batch_id, item.group_id);
    if (batch?.telegram_message_id !== messageId || batch.message_thread_id !== threadId)
      return { status: 'unavailable' };
    if (item.status === 'recorded' && item.expense_id)
      return { status: 'already_recorded', expenseId: item.expense_id };
    if (item.status !== 'pending') return { status: 'unavailable' };
    if (item.revision !== revision) return { status: 'stale' };
    return null;
  }

  private refreshConfirmationPayload(
    item: BankProposalItem,
    refresh: () => BankProposalPayload | null,
  ): BankProposalPayload | null {
    const current = refresh();
    if (!current || current.key !== item.payload.key) {
      this.markStale(item.id, item.group_id);
      return null;
    }
    if (
      JSON.stringify(current) !== JSON.stringify(item.payload) ||
      this.sourceHash(item.group_id, current) !== item.source_hash
    ) {
      this.upsert(item.group_id, item.batch_id, current);
      return null;
    }
    return current;
  }

  private confirmationValues(
    item: BankProposalItem,
    current: BankProposalPayload,
  ): BankProposalConfirmation | { category: string } {
    if (current.amount === null) return { status: 'rate_required' };
    if (current.reviewRequired) return { status: 'review_required' };
    const sources = this.sources(item.group_id, current.transactionIds);
    if (
      sources.length !== new Set(current.transactionIds).size ||
      sources.some(
        (tx) =>
          tx.matched_expense_id !== null ||
          tx.matched_receipt_id !== null ||
          tx.edit_in_progress ||
          tx.awaiting_comment ||
          tx.is_excluded ||
          tx.sign_type !== 'debit' ||
          !['pending', 'confirmed'].includes(tx.status),
      )
    ) {
      this.markStale(item.id, item.group_id);
      return { status: 'stale' };
    }
    const category = item.category_id ? this.categoryName(item.category_id, item.group_id) : null;
    if (!category) return { status: 'category_required' };
    if (current.eurAmount === null || !Number.isFinite(current.eurAmount) || current.eurAmount < 0)
      return { status: 'rate_required' };
    return { category };
  }

  private recordConfirmation(
    item: BankProposalItem,
    current: BankProposalPayload,
    expenseId: number,
  ): void {
    const expense = this.db
      .query<{ id: number }, [number, number]>(
        'SELECT id FROM expenses WHERE id = ? AND group_id = ?',
      )
      .get(expenseId, item.group_id);
    if (!expense) throw new Error('Confirmed bank expense was not persisted in its group');
    for (const txId of current.transactionIds) {
      this.db
        .query(`UPDATE bank_transactions SET matched_expense_id = ?, status = 'confirmed'
        WHERE id = ? AND matched_expense_id IS NULL AND matched_receipt_id IS NULL`)
        .run(expenseId, txId);
    }
    this.db
      .query(`UPDATE bank_proposal_items SET status = 'recorded', expense_id = ?,
      relation_state = CASE WHEN json_extract(payload_json, '$.purposeQuestion') = 1
        OR json_extract(payload_json, '$.kind') IN ('amount_change', 'off_cycle')
        OR json_array_length(json_extract(payload_json, '$.relatedSeriesOptions')) > 1
        THEN 'pending' ELSE 'none' END,
      revision = revision + 1, updated_at = datetime('now') WHERE id = ? AND group_id = ?`)
      .run(expenseId, item.id, item.group_id);
    if (current.kind === 'subscription' && !current.purposeQuestion) this.saveSeries(item, false);
  }

  confirm(
    id: number,
    groupId: number,
    revision: number,
    messageId: number,
    threadId: number | null,
    refresh: () => BankProposalPayload | null,
    write: (payload: BankProposalPayload, category: string) => number,
  ): BankProposalConfirmation {
    return this.db.transaction(() => {
      const item = this.find(id, groupId);
      if (!item) return { status: 'unavailable' } as const;
      const gate = this.confirmationGate(item, revision, messageId, threadId);
      if (gate) return gate;
      const current = this.refreshConfirmationPayload(item, refresh);
      if (!current) return { status: 'stale' } as const;
      const values = this.confirmationValues(item, current);
      if ('status' in values) return values;
      const expenseId = write(current, values.category);
      this.recordConfirmation(item, current, expenseId);
      return { status: 'recorded', expenseId } as const;
    })();
  }
}
