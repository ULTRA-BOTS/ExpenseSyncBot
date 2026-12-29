import type { OwnAccountTransfer } from '../../database/types';
import type { ScrapeResult, ZenTransaction } from './registry';

export interface EsbTbcObservationV1 {
  observationKey: string;
  legacyCandidateId: string;
  accountId: string;
  amount: number;
  currency: string;
  date: string;
  sourceIdentity: string;
  source: string;
}
export interface EsbTbcResultV1 {
  version: 1;
  status: 'complete' | 'incomplete';
  unresolved: EsbTbcObservationV1[];
  affectedCoverage: Array<{ accountId: string; fromDate: string; toDate: string }>;
}
export interface ValidatedTbcResult {
  result: EsbTbcResultV1;
  protectedIds: Set<string>;
}

function invalid(): never {
  throw new Error('Invalid private TBC incomplete-result envelope');
}
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid();
  return value as Record<string, unknown>;
}
function text(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) return invalid();
  return value;
}
function iso(value: unknown): string {
  const result = text(value);
  const date = new Date(result);
  if (!Number.isFinite(date.getTime()) || date.toISOString() !== result) return invalid();
  return result;
}
function canonicalSource(value: string): Record<string, unknown> {
  let parsed: Record<string, unknown>;
  try {
    parsed = object(JSON.parse(value));
  } catch {
    return invalid();
  }
  for (const item of Object.values(parsed)) {
    if (
      item !== null &&
      typeof item !== 'string' &&
      typeof item !== 'boolean' &&
      (typeof item !== 'number' || !Number.isFinite(item))
    )
      return invalid();
  }
  const canonical = JSON.stringify(
    Object.fromEntries(
      Object.keys(parsed)
        .sort()
        .map((key) => [key, parsed[key]]),
    ),
  );
  if (value !== canonical || parsed['entryType'] !== 'BlockedTransaction') return invalid();
  return parsed;
}
// Version 1 is bound to the provider's existing public IDs, including its fallible title branch.
function observedLegacyId(raw: Record<string, unknown>): string {
  const location =
    typeof raw['title'] === 'string' ? raw['title'].split('>')[1]?.split(' ') : undefined;
  if (location?.[1] !== undefined) {
    return Buffer.from(
      String(raw['blockedMovementDate'] ?? 'null') +
        String(raw['title']) +
        String(raw['amount']) +
        String(raw['blockedMovementCardId'] ?? 'null') +
        String(raw['blockedMovementIban'] ?? 'null'),
    ).toString('base64');
  }
  return Buffer.from(
    `${raw['title']}${raw['subTitle']}${raw['amount']}${raw['categoryCode'] ?? 'null'}${raw['subCategoryCode']}`,
  ).toString('base64');
}

function observation(value: unknown): EsbTbcObservationV1 {
  const row = object(value);
  const item: EsbTbcObservationV1 = {
    observationKey: text(row['observationKey']),
    legacyCandidateId: text(row['legacyCandidateId']),
    accountId: text(row['accountId']),
    amount: Number(row['amount']),
    currency: text(row['currency']),
    date: iso(row['date']),
    sourceIdentity: text(row['sourceIdentity']),
    source: text(row['source']),
  };
  if (typeof row['amount'] !== 'number' || !Number.isFinite(row['amount'])) return invalid();
  const raw = canonicalSource(item.source);
  if (
    raw['amount'] !== item.amount ||
    raw['currency'] !== item.currency ||
    observedLegacyId(raw) !== item.legacyCandidateId
  )
    return invalid();
  const expectedIdentity = Buffer.from(
    JSON.stringify([
      'tbc-ge:blocked-fallback:v1',
      raw['blockedMovementDate'] ?? null,
      raw['title'],
      raw['amount'],
      raw['currency'],
      raw['blockedMovementCardId'] ?? null,
      raw['blockedMovementIban'] ?? null,
    ]),
  ).toString('base64');
  const expectedKey = Buffer.from(
    JSON.stringify([
      'esb:tbc:unresolved:v1',
      item.legacyCandidateId,
      item.accountId,
      item.date,
      item.sourceIdentity,
      item.source,
    ]),
  ).toString('base64');
  if (item.sourceIdentity !== expectedIdentity || item.observationKey !== expectedKey)
    return invalid();
  return item;
}

function checkInitialCollisions(items: EsbTbcObservationV1[], openIds: readonly string[]): void {
  const groups = new Map<string, EsbTbcObservationV1[]>();
  for (const item of items) {
    const group = groups.get(item.legacyCandidateId) ?? [];
    group.push(item);
    groups.set(item.legacyCandidateId, group);
  }
  for (const [id, group] of groups) {
    if (
      !openIds.includes(id) &&
      new Set(
        group.map((item) =>
          JSON.stringify([item.sourceIdentity, canonicalSource(item.source)['movementId'] ?? null]),
        ),
      ).size < 2
    )
      invalid();
    checkKnownIdentityGroup(group);
  }
}

function checkKnownIdentityGroup(group: EsbTbcObservationV1[]): void {
  const known = new Map<string, string>();
  for (const item of group) {
    const raw = canonicalSource(item.source);
    if (raw['movementId'] === null || raw['movementId'] === undefined) continue;
    const identity = String(raw['movementId']);
    const financialIdentity = JSON.stringify([
      item.accountId,
      item.date,
      item.amount,
      item.currency,
      item.sourceIdentity,
    ]);
    const previous = known.get(identity);
    if (previous !== undefined && previous !== financialIdentity) invalid();
    known.set(identity, financialIdentity);
  }
}

function checkCoverage(result: EsbTbcResultV1): void {
  const expected = new Map<string, { fromDate: string; toDate: string }>();
  for (const item of result.unresolved) {
    const prior = expected.get(item.accountId);
    expected.set(item.accountId, {
      fromDate: prior && prior.fromDate < item.date ? prior.fromDate : item.date,
      toDate: prior && prior.toDate > item.date ? prior.toDate : item.date,
    });
  }
  if (result.affectedCoverage.length !== expected.size) invalid();
  for (const coverage of result.affectedCoverage) {
    const dates = expected.get(coverage.accountId);
    if (!dates || dates.fromDate !== coverage.fromDate || dates.toDate !== coverage.toDate)
      invalid();
    expected.delete(coverage.accountId);
  }
}

function parseEnvelope(value: unknown): EsbTbcResultV1 {
  const raw = object(value);
  if (
    raw['version'] !== 1 ||
    !Array.isArray(raw['unresolved']) ||
    !Array.isArray(raw['affectedCoverage'])
  )
    invalid();
  const result: EsbTbcResultV1 = {
    version: 1,
    status:
      raw['status'] === 'complete'
        ? 'complete'
        : raw['status'] === 'incomplete'
          ? 'incomplete'
          : invalid(),
    unresolved: raw['unresolved'].map(observation),
    affectedCoverage: raw['affectedCoverage'].map((value) => {
      const row = object(value);
      return {
        accountId: text(row['accountId']),
        fromDate: iso(row['fromDate']),
        toDate: iso(row['toDate']),
      };
    }),
  };
  return result;
}

function checkEmittedIds(scraped: ScrapeResult, protectedIds: ReadonlySet<string>): void {
  for (const transaction of scraped.transactions) {
    const tx = object(transaction);
    if (typeof tx['id'] === 'string' && protectedIds.has(tx['id'])) invalid();
    if (Array.isArray(tx['movements'])) {
      for (const movement of tx['movements']) {
        const id = object(movement)['id'];
        if (typeof id === 'string' && protectedIds.has(id)) invalid();
      }
    }
  }
}

export function validateTbcResult(
  value: unknown,
  negotiated: boolean,
  openIds: readonly string[],
  scraped: ScrapeResult,
): ValidatedTbcResult | null {
  if (!negotiated) {
    if (value !== undefined || openIds.length !== 0) invalid();
    return null;
  }
  const result = parseEnvelope(value);
  if ((result.status === 'incomplete') !== (result.unresolved.length > 0 || openIds.length > 0))
    invalid();
  const accountCurrencies = new Map(
    scraped.accounts.map((account) => [account.id, account.instrument ?? account.currency]),
  );
  if (
    new Set(result.unresolved.map((item) => item.observationKey)).size !== result.unresolved.length
  )
    invalid();
  for (const item of result.unresolved) {
    if (accountCurrencies.get(item.accountId) !== item.currency) invalid();
  }
  checkInitialCollisions(result.unresolved, openIds);
  checkCoverage(result);
  const protectedIds = new Set([
    ...openIds,
    ...result.unresolved.map((item) => item.legacyCandidateId),
  ]);
  checkEmittedIds(scraped, protectedIds);
  return { result, protectedIds };
}

export function validateNormalizedTbcIds(
  validated: ValidatedTbcResult,
  activity: { transactions: ZenTransaction[]; transfers: OwnAccountTransfer[] },
): void {
  const ids = [
    ...activity.transactions.map((item) => item.id),
    ...activity.transfers.flatMap((item) => [item.from.externalId, item.to.externalId]),
  ];
  if (ids.some((id) => validated.protectedIds.has(id))) invalid();
}
