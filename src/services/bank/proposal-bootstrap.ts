// Validates a private, reviewed bootstrap without ever enabling notifications or writing expenses.
import type { Database } from 'bun:sqlite';
import { z } from 'zod';
import { SUPPORTED_CURRENCIES } from '../../config/constants';
import {
  BankTransactionsRepository,
  mergeBankEvidenceRaw,
} from '../../database/repositories/bank-transactions.repository';
import type { BankTransaction } from '../../database/types';
import { bankMerchantIdentity, bankOriginalAmount, validDate } from './subscription-data';

const identifier = z.number().int().positive();
const date = z.string().refine(validDate);
const timestamp = z.string().refine((value) => Number.isFinite(Date.parse(value)));
const currency = z.enum(SUPPORTED_CURRENCIES);
const transaction = z.object({
  connection_id: identifier,
  external_id: z.string().min(1),
  account_id: z.string().min(1),
  date,
  time: z.string().nullable().default(null),
  amount: z.number().positive(),
  currency,
  sign_type: z.enum(['debit', 'credit', 'reversal']),
  merchant: z.string().nullable().default(null),
  merchant_normalized: z.string().nullable().default(null),
  mcc: z.number().int().nullable().default(null),
  invoice_amount: z.number().nonnegative().nullable().default(null),
  // Bank invoice metadata can name a currency that valuation does not support.
  invoice_currency: z.string().min(1).nullable().default(null),
  raw_data: z.string().refine((value) => {
    try {
      JSON.parse(value);
      return true;
    } catch {
      return false;
    }
  }),
});
const series = z.object({
  key: z.string().min(1),
  connectionId: identifier,
  accountId: z.string().min(1),
  merchantKey: z.string().min(1),
  currency,
  expectedAmount: z.number().positive(),
  anchorDay: z.number().int().min(1).max(31),
  intervalMonths: z.union([z.literal(1), z.literal(3), z.literal(6), z.literal(12)]),
  confirmedAt: timestamp,
  lastTransactionDate: date,
  sourceExternalId: z.string().min(1).optional(),
  provenance: z.object({ source: z.string().min(1), reviewedAt: timestamp }),
});
const hint = z.object({
  connectionId: identifier,
  externalId: z.string().min(1),
  possibleExpenseIds: z.array(identifier),
  evidenceAt: timestamp,
  source: z.string().min(1),
  resolution: z.literal('new').optional(),
});
const paymentFeedback = z.object({
  connectionId: identifier,
  accountId: z.string().min(1),
  merchantKey: z.string().min(1),
  currency,
  externalId: z.string().min(1),
  sourceDate: date,
  observedAt: timestamp,
  purpose: z.enum(['subscription', 'manual', 'one_off', 'unknown']),
});
const schema = z.object({
  version: z.literal(1),
  groupId: identifier,
  telegramGroupId: z.number().int(),
  sourceConnectionId: identifier,
  observedAt: timestamp,
  historyFrom: date,
  transactions: z.array(transaction),
  confirmedSeries: z.array(series).default([]),
  paymentFeedback: z.array(paymentFeedback).default([]),
  reconciliationHints: z.array(hint).default([]),
  rates: z
    .array(
      z.object({ date, currency, usdPerUnit: z.number().positive(), source: z.string().min(1) }),
    )
    .default([]),
});

type BootstrapInput = z.infer<typeof schema>;
type BootstrapTransaction = z.infer<typeof transaction>;

type ExistingBootstrapTransaction = Pick<
  BankTransaction,
  | 'id'
  | 'amount'
  | 'currency'
  | 'date'
  | 'account_id'
  | 'sign_type'
  | 'invoice_amount'
  | 'invoice_currency'
  | 'matched_expense_id'
  | 'matched_receipt_id'
  | 'raw_data'
>;

const transferNoticeMetadata = z.object({
  own_transfer: z.object({}).passthrough(),
  notify: z.unknown().optional(),
  notice_eligible: z.unknown().optional(),
});

function validateSilentTransferMetadata(rawData: string): void {
  const metadata = transferNoticeMetadata.safeParse(JSON.parse(rawData));
  if (metadata.success && (metadata.data.notify || metadata.data.notice_eligible)) {
    throw new Error('Historical bootstrap cannot enable own-transfer notices');
  }
}

const transferLeg = z.object({
  accountId: z.string().min(1),
  externalId: z.string().min(1),
  title: z.string(),
  amount: z.number().positive(),
  currency,
});
const historicalTransferMetadata = z.object({
  own_transfer: z.object({
    date: timestamp,
    kind: z.enum(['transfer', 'card_conversion', 'currency_exchange']).optional(),
    purchaseMovementId: z.string().min(1).optional(),
    classificationReason: z.enum(['external_reference', 'ambiguous', 'unmatched']).optional(),
    from: transferLeg,
    to: transferLeg,
  }),
  notify: z.literal(false),
  notice_eligible: z.literal(false),
});
const transferProbe = z.object({ own_transfer: z.unknown().optional() });

function historicalTransfer(rawData: string) {
  const raw: unknown = JSON.parse(rawData);
  const probe = transferProbe.safeParse(raw);
  if (!probe.success || probe.data.own_transfer === undefined) return null;
  const parsed = historicalTransferMetadata.safeParse(raw);
  if (!parsed.success) throw new Error('Canonical historical transfer metadata is invalid');
  return parsed.data.own_transfer;
}

function validateTransferSource(tx: BootstrapTransaction, accounts: Set<string>): void {
  const transfer = historicalTransfer(tx.raw_data);
  if (!transfer) return;
  if (
    transfer.from.accountId === transfer.to.accountId ||
    transfer.from.externalId === transfer.to.externalId ||
    !accounts.has(transfer.to.accountId) ||
    transfer.from.externalId !== tx.external_id ||
    transfer.from.accountId !== tx.account_id ||
    transfer.from.amount !== tx.amount ||
    transfer.from.currency !== tx.currency ||
    tx.sign_type !== 'debit'
  ) {
    throw new Error('Canonical historical transfer source or account scope is invalid');
  }
}

type HistoricalTransfer = z.infer<typeof historicalTransferMetadata>['own_transfer'];

function transferCalendarProjection(transfer: HistoricalTransfer, bankName: string) {
  if (!transfer.date.includes('T')) return { date: transfer.date, time: null };
  const timestamp = new Date(transfer.date);
  if (bankName === 'tbc-ge') {
    const bankDay = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Tbilisi',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(timestamp);
    return { date: bankDay, time: null };
  }
  const utc = timestamp.toISOString();
  return { date: utc.slice(0, 10), time: utc.slice(11, 16) };
}

function validateStoredTransferCredit(
  db: Database,
  tx: BootstrapTransaction,
  transfer: HistoricalTransfer,
): void {
  const existing = db
    .query<
      Pick<BankTransaction, 'account_id' | 'amount' | 'currency' | 'date' | 'sign_type'>,
      [number, string]
    >(
      'SELECT account_id,amount,currency,date,sign_type FROM bank_transactions WHERE connection_id=? AND external_id=?',
    )
    .get(tx.connection_id, transfer.to.externalId);
  if (!existing) return;
  // Legacy ordinary rows kept the source string's date; canonical transfers use the bank-day projection.
  const allowedDates = new Set([tx.date, transfer.date.split('T')[0]]);
  if (
    existing.account_id !== transfer.to.accountId ||
    existing.amount !== transfer.to.amount ||
    existing.currency !== transfer.to.currency ||
    existing.sign_type !== 'credit' ||
    !allowedDates.has(existing.date)
  )
    throw new Error('Reviewed bank evidence conflicts with an existing transfer credit');
}

function validateTransferCounterparts(input: BootstrapInput): void {
  const sources = new Set(input.transactions.map((tx) => tx.external_id));
  const claimedCredits = new Set<string>();
  for (const tx of input.transactions) {
    const transfer = historicalTransfer(tx.raw_data);
    if (!transfer) continue;
    const creditId = transfer.to.externalId;
    if (sources.has(creditId) || claimedCredits.has(creditId))
      throw new Error('Canonical transfer counterpart identity conflicts within the batch');
    claimedCredits.add(creditId);
  }
}

function validateTransferStorage(db: Database, input: BootstrapInput, bankName: string): void {
  validateTransferCounterparts(input);
  for (const tx of input.transactions) {
    const transfer = historicalTransfer(tx.raw_data);
    if (!transfer) continue;
    const expected = transferCalendarProjection(transfer, bankName);
    if (tx.date !== expected.date || tx.time !== expected.time)
      throw new Error('Canonical historical transfer calendar projection is invalid');
    validateStoredTransferCredit(db, tx, transfer);
  }
}

function bootstrapTarget(db: Database, input: BootstrapInput) {
  const group = db
    .query<{ telegram_group_id: number }, [number]>(
      'SELECT telegram_group_id FROM groups WHERE id=?',
    )
    .get(input.groupId);
  if (!group || group.telegram_group_id !== input.telegramGroupId)
    throw new Error('Bootstrap target group does not match');
  const connection = db
    .query<{ group_id: number; bank_name: string }, [number]>(
      'SELECT group_id,bank_name FROM bank_connections WHERE id=?',
    )
    .get(input.sourceConnectionId);
  if (connection?.group_id !== input.groupId)
    throw new Error('Bootstrap connection is outside its group');
  const accounts = new Set(
    db
      .query<{ account_id: string }, [number]>(
        'SELECT account_id FROM bank_accounts WHERE connection_id=?',
      )
      .all(input.sourceConnectionId)
      .map((row) => row.account_id),
  );
  const knownExternal = new Set(
    db
      .query<{ external_id: string }, [number]>(
        'SELECT external_id FROM bank_transactions WHERE connection_id=?',
      )
      .all(input.sourceConnectionId)
      .map((row) => row.external_id),
  );
  return { accounts, knownExternal, bankName: connection.bank_name };
}

function validateTransactions(input: BootstrapInput, accounts: Set<string>): Set<string> {
  const importedExternal = new Set<string>();
  for (const tx of input.transactions) {
    if (
      tx.connection_id !== input.sourceConnectionId ||
      !accounts.has(tx.account_id) ||
      tx.date < input.historyFrom ||
      tx.date > input.observedAt.slice(0, 10) ||
      importedExternal.has(tx.external_id)
    ) {
      throw new Error('Bootstrap transaction scope, date or uniqueness is invalid');
    }
    validateSilentTransferMetadata(tx.raw_data);
    validateTransferSource(tx, accounts);
    importedExternal.add(tx.external_id);
  }
  return importedExternal;
}

function validateSeries(
  input: BootstrapInput,
  accounts: Set<string>,
  knownExternal: Set<string>,
  importedExternal: Set<string>,
  observed: number,
): void {
  for (const seed of input.confirmedSeries) {
    if (
      seed.connectionId !== input.sourceConnectionId ||
      !accounts.has(seed.accountId) ||
      Date.parse(seed.confirmedAt) > observed ||
      Date.parse(seed.provenance.reviewedAt) > observed ||
      seed.lastTransactionDate > input.observedAt.slice(0, 10) ||
      (seed.sourceExternalId !== undefined &&
        !knownExternal.has(seed.sourceExternalId) &&
        !importedExternal.has(seed.sourceExternalId))
    )
      throw new Error('Bootstrap series lacks valid reviewed provenance');
  }
}

function validateHints(
  db: Database,
  input: BootstrapInput,
  knownExternal: Set<string>,
  importedExternal: Set<string>,
  observed: number,
): void {
  for (const item of input.reconciliationHints) {
    if (
      item.connectionId !== input.sourceConnectionId ||
      Date.parse(item.evidenceAt) > observed ||
      (!knownExternal.has(item.externalId) && !importedExternal.has(item.externalId))
    )
      throw new Error('Bootstrap hint source is invalid');
    for (const expenseId of item.possibleExpenseIds) {
      if (
        !db
          .query<{ id: number }, [number, number]>(
            'SELECT id FROM expenses WHERE id=? AND group_id=?',
          )
          .get(expenseId, input.groupId)
      ) {
        throw new Error('Bootstrap hint references an expense outside its group');
      }
    }
  }
}

function validateFeedback(
  db: Database,
  input: BootstrapInput,
  accounts: Set<string>,
  observed: number,
): void {
  const feedbackSources = new Set<string>();
  for (const answer of input.paymentFeedback) {
    const source =
      input.transactions.find((tx) => tx.external_id === answer.externalId) ??
      db
        .query<(typeof input.transactions)[number], [number, string]>(
          'SELECT * FROM bank_transactions WHERE connection_id=? AND external_id=?',
        )
        .get(answer.connectionId, answer.externalId);
    const original = source ? bankOriginalAmount(source) : null;
    if (
      answer.connectionId !== input.sourceConnectionId ||
      !source ||
      !accounts.has(answer.accountId) ||
      source.account_id !== answer.accountId ||
      source.connection_id !== answer.connectionId ||
      source.date !== answer.sourceDate ||
      source.sign_type !== 'debit' ||
      original?.currency !== answer.currency ||
      bankMerchantIdentity(source.merchant || source.merchant_normalized || '', source.mcc) !==
        answer.merchantKey ||
      Date.parse(answer.observedAt) > observed ||
      answer.sourceDate > answer.observedAt.slice(0, 10) ||
      feedbackSources.has(answer.externalId)
    )
      throw new Error('Bootstrap payment feedback source is invalid');
    feedbackSources.add(answer.externalId);
  }
}

function baselineMigrationReady(db: Database, input: BootstrapInput): boolean {
  if (
    db
      .query<{ bank_cards_enabled: number }, [number]>(
        'SELECT bank_cards_enabled FROM groups WHERE id=?',
      )
      .get(input.groupId)?.bank_cards_enabled
  ) {
    throw new Error('Disable legacy bank cards before importing a reviewed baseline');
  }
  if (input.rates.some((rate) => rate.date > input.observedAt.slice(0, 10)))
    throw new Error('Bootstrap contains future FX quotes');
  const migrated = !!db
    .query("SELECT name FROM sqlite_master WHERE type='table' AND name='bank_subscription_series'")
    .get();
  if (
    migrated &&
    db
      .query<{ enabled: number }, [number]>(
        'SELECT enabled FROM bank_proposal_settings WHERE group_id=?',
      )
      .get(input.groupId)?.enabled
  ) {
    throw new Error('Disable bank proposals before importing a reviewed baseline');
  }
  return migrated;
}

type InvoicePair = Pick<BankTransaction, 'invoice_amount' | 'invoice_currency'>;
type InvoiceSource = InvoicePair & Pick<BankTransaction, 'raw_data' | 'amount' | 'currency'>;
const rawInvoice = z.object({
  invoice_sum: z.number(),
  invoice_currency: z.string().min(1),
});

function coherentInvoice(source: InvoiceSource): InvoicePair | null {
  if (hasCompleteInvoice(source))
    return { invoice_amount: source.invoice_amount, invoice_currency: source.invoice_currency };
  try {
    const parsed = rawInvoice.safeParse(JSON.parse(source.raw_data));
    return parsed.success
      ? {
          invoice_amount: Math.abs(parsed.data.invoice_sum),
          invoice_currency: parsed.data.invoice_currency,
        }
      : null;
  } catch {
    return null;
  }
}

function hasCompleteInvoice(source: InvoicePair): boolean {
  return source.invoice_amount !== null && source.invoice_currency !== null;
}

function hasAccountingLink(existing: ExistingBootstrapTransaction): boolean {
  return existing.matched_expense_id !== null || existing.matched_receipt_id !== null;
}

function conflictingInvoice(
  db: Database,
  existing: ExistingBootstrapTransaction,
  incoming: InvoiceSource,
): boolean {
  const prior = coherentInvoice(existing);
  const next = coherentInvoice(incoming);
  if (prior === null) return false;
  // Unsupported invoice metadata is retained, while valuation can still use a raw pair.
  const original = bankOriginalAmount(existing);
  const rawData = mergeBankEvidenceRaw(
    db,
    existing.raw_data,
    incoming.raw_data,
    hasAccountingLink(existing),
  );
  const retained = bankOriginalAmount({ ...incoming, ...prior, raw_data: rawData });
  return (
    (next !== null &&
      (prior.invoice_amount !== next.invoice_amount ||
        prior.invoice_currency !== next.invoice_currency)) ||
    original?.amount !== retained?.amount ||
    original?.currency !== retained?.currency
  );
}

function preserveExistingInvoice(
  tx: BootstrapTransaction,
  existing: InvoiceSource | null,
): BootstrapTransaction {
  const retained = (existing ? coherentInvoice(existing) : null) ?? coherentInvoice(tx);
  return retained ? { ...tx, ...retained } : tx;
}

function checkedExistingTransaction(
  db: Database,
  tx: BootstrapTransaction,
): ExistingBootstrapTransaction | null {
  const existing = db
    .query<ExistingBootstrapTransaction, [number, string]>(
      `SELECT id,amount,currency,date,account_id,sign_type,invoice_amount,invoice_currency,
        matched_expense_id,matched_receipt_id,raw_data
      FROM bank_transactions WHERE connection_id=? AND external_id=?`,
    )
    .get(tx.connection_id, tx.external_id);
  if (!existing) return null;
  if (
    existing.amount !== tx.amount ||
    existing.currency !== tx.currency ||
    existing.date !== tx.date ||
    existing.account_id !== tx.account_id ||
    existing.sign_type !== tx.sign_type ||
    conflictingInvoice(db, existing, tx)
  ) {
    throw new Error('Reviewed bank evidence conflicts with an existing transaction');
  }
  return existing;
}

function importTransaction(
  db: Database,
  repository: BankTransactionsRepository,
  tx: BootstrapTransaction,
  observedAt: string,
): void {
  const existing = checkedExistingTransaction(db, tx);
  const transfer = historicalTransfer(tx.raw_data);
  if (transfer) {
    validateStoredTransferCredit(db, tx, transfer);
    repository.storeOwnTransfer(tx, transfer.to);
    return;
  }
  if (existing && hasAccountingLink(existing)) {
    const rawData = mergeBankEvidenceRaw(db, existing.raw_data, tx.raw_data, true);
    db.query(`UPDATE bank_transactions SET raw_data=?,
      invoice_amount=CASE WHEN invoice_amount IS NOT NULL AND invoice_currency IS NOT NULL
        THEN invoice_amount ELSE ? END,
      invoice_currency=CASE WHEN invoice_amount IS NOT NULL AND invoice_currency IS NOT NULL
        THEN invoice_currency ELSE ? END,
      booked_at=CASE WHEN json_type(?,'$.hold')='false' THEN COALESCE(booked_at,?) ELSE booked_at END
      WHERE id=?`).run(
      rawData,
      tx.invoice_amount ?? null,
      tx.invoice_currency ?? null,
      tx.raw_data,
      observedAt,
      existing.id,
    );
  } else {
    repository.storeEvidence(
      {
        ...preserveExistingInvoice(tx, existing),
        status: tx.sign_type === 'debit' ? 'pending' : 'skipped_reversal',
      },
      observedAt,
      'historical',
    );
  }
}

function applyBaseline(db: Database, input: BootstrapInput): void {
  const repository = new BankTransactionsRepository(db);
  for (const tx of input.transactions) importTransaction(db, repository, tx, input.observedAt);
  for (const seed of input.confirmedSeries) {
    db.query(`INSERT INTO bank_subscription_series(group_id,series_key,payload_json) VALUES(?,?,?)
      ON CONFLICT(group_id,series_key) DO UPDATE SET payload_json=excluded.payload_json
      WHERE julianday(json_extract(bank_subscription_series.payload_json,'$.confirmedAt'))<julianday(json_extract(excluded.payload_json,'$.confirmedAt'))`).run(
      input.groupId,
      seed.key,
      JSON.stringify({
        ...seed,
        confirmedAt: new Date(seed.confirmedAt).toISOString(),
        provenance: {
          ...seed.provenance,
          reviewedAt: new Date(seed.provenance.reviewedAt).toISOString(),
        },
      }),
    );
  }
  for (const answer of input.paymentFeedback) {
    db.query(`INSERT INTO bank_payment_feedback(group_id,connection_id,external_id,payload_json) VALUES(?,?,?,?)
      ON CONFLICT(group_id,connection_id,external_id) DO UPDATE SET payload_json=excluded.payload_json
      WHERE julianday(json_extract(bank_payment_feedback.payload_json,'$.observedAt'))<julianday(json_extract(excluded.payload_json,'$.observedAt'))`).run(
      input.groupId,
      answer.connectionId,
      answer.externalId,
      JSON.stringify({ ...answer, observedAt: new Date(answer.observedAt).toISOString() }),
    );
  }
  for (const item of input.reconciliationHints) {
    db.query(`INSERT INTO bank_reconciliation_hints(connection_id,external_id,possible_expense_ids_json,evidence_at,source,resolution)
      VALUES(?,?,?,?,?,?) ON CONFLICT(connection_id,external_id) DO UPDATE SET
      possible_expense_ids_json=excluded.possible_expense_ids_json,evidence_at=excluded.evidence_at,source=excluded.source,resolution=excluded.resolution
      WHERE julianday(bank_reconciliation_hints.evidence_at)<julianday(excluded.evidence_at)`).run(
      item.connectionId,
      item.externalId,
      JSON.stringify(item.possibleExpenseIds),
      new Date(item.evidenceAt).toISOString(),
      item.source,
      item.resolution ?? null,
    );
  }
  for (const rate of input.rates)
    db.query(`INSERT INTO bank_fx_rates(rate_date,currency,usd_per_unit,source)
    VALUES(?,?,?,?) ON CONFLICT(rate_date,currency) DO NOTHING`).run(
      rate.date,
      rate.currency,
      rate.usdPerUnit,
      rate.source,
    );
}

export function bootstrapBankProposals(db: Database, raw: unknown, apply = false) {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new Error('Bootstrap JSON does not match version 1 schema');
  const input = parsed.data;
  const observed = Date.parse(input.observedAt);
  if (observed > Date.now() || input.historyFrom > input.observedAt.slice(0, 10)) {
    throw new Error('Bootstrap observation dates are invalid');
  }
  const run = db.transaction(() => {
    const { accounts, knownExternal, bankName } = bootstrapTarget(db, input);
    const importedExternal = validateTransactions(input, accounts);
    validateTransferStorage(db, input, bankName);
    validateSeries(input, accounts, knownExternal, importedExternal, observed);
    validateHints(db, input, knownExternal, importedExternal, observed);
    const retained = {
      ...input,
      transactions: input.transactions.map((tx) =>
        preserveExistingInvoice(tx, checkedExistingTransaction(db, tx)),
      ),
    };
    validateFeedback(db, retained, accounts, observed);
    const migrated = baselineMigrationReady(db, input);
    const summary = {
      mode: apply ? 'apply' : 'dry-run',
      migrationReady: migrated,
      transactions: input.transactions.length,
      newTransactions: input.transactions.filter((tx) => !knownExternal.has(tx.external_id)).length,
      confirmedSeries: input.confirmedSeries.length,
      paymentFeedback: input.paymentFeedback.length,
      reconciliationHints: input.reconciliationHints.length,
      rates: input.rates.length,
      notificationsEnabled: false,
    };
    if (apply) {
      if (!migrated)
        throw new Error('Bank proposal migration must be installed before applying a baseline');
      applyBaseline(db, retained);
    }
    return summary;
  });
  // Preview reads one snapshot; apply locks before validating that fresh snapshot.
  return apply ? run.immediate() : run();
}
