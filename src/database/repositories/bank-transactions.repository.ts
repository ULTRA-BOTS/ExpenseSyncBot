// Bank transaction storage — all read queries require group_id for isolation.
import type { Database } from 'bun:sqlite';
import { bankOriginalAmount } from '../../services/bank/subscription-data';
import { resolvePeriodDates } from '../../utils/period';
import type {
  BankTransaction,
  BankTransactionFilters,
  CreateBankTransactionData,
  OwnAccountTransfer,
} from '../types';

const pendingOwnTransferNotice = `
  status = 'skipped' AND telegram_message_id IS NULL
  AND CASE WHEN json_valid(raw_data) THEN
    json_type(raw_data, '$.own_transfer') = 'object' AND json_extract(raw_data, '$.notify') = 1
  ELSE 0 END
`;

const promoteUnconfirmedTransfer = `
  DO UPDATE SET
    account_id = excluded.account_id, date = excluded.date, time = excluded.time,
    amount = excluded.amount, currency = excluded.currency, sign_type = excluded.sign_type,
    merchant = NULL, merchant_normalized = NULL, mcc = NULL,
    invoice_amount = NULL, invoice_currency = NULL,
    prefill_category = NULL, prefill_comment = NULL, telegram_message_id = NULL,
    raw_data = excluded.raw_data, status = excluded.status
  WHERE bank_transactions.status IN ('pending', 'skipped_reversal')
    AND bank_transactions.matched_expense_id IS NULL
    AND bank_transactions.matched_receipt_id IS NULL
    AND bank_transactions.edit_in_progress = 0 AND bank_transactions.awaiting_comment = 0
`;

interface OwnTransferNotice {
  own_transfer: OwnAccountTransfer;
  notify: boolean;
  notice_eligible?: boolean;
}

function hasContraryTransferEvidence(transfer: OwnAccountTransfer): boolean {
  return (
    transfer.classificationReason === 'external_reference' ||
    transfer.classificationReason === 'ambiguous'
  );
}

function applyTransferEvidence(
  previous: OwnAccountTransfer,
  evidence: Pick<OwnAccountTransfer, 'kind' | 'purchaseMovementId' | 'classificationReason'>,
): OwnAccountTransfer {
  const facts = { ...previous };
  delete facts.kind;
  delete facts.purchaseMovementId;
  delete facts.classificationReason;
  delete facts.settlement;
  return {
    ...facts,
    ...(evidence.kind ? { kind: evidence.kind } : {}),
    ...(evidence.purchaseMovementId ? { purchaseMovementId: evidence.purchaseMovementId } : {}),
    ...(evidence.classificationReason
      ? { classificationReason: evidence.classificationReason }
      : {}),
  };
}

/** A narrower later history must not erase previously observed contrary evidence. */
function refreshTransferEvidence(
  previous: OwnAccountTransfer,
  incoming: OwnAccountTransfer,
): OwnAccountTransfer {
  if (
    previous.kind === incoming.kind &&
    previous.purchaseMovementId === incoming.purchaseMovementId &&
    previous.classificationReason === incoming.classificationReason
  )
    return previous;
  // The plugin cannot see our link; only an explicit user order contradicts it.
  if (previous.settlement && incoming.classificationReason !== 'external_reference')
    return previous;
  if (hasContraryTransferEvidence(previous)) return previous;
  if (previous.kind === 'card_conversion') {
    if (
      incoming.kind === 'card_conversion' &&
      incoming.purchaseMovementId !== previous.purchaseMovementId
    ) {
      return applyTransferEvidence(previous, {
        kind: 'currency_exchange',
        classificationReason: 'ambiguous',
      });
    }
    if (!hasContraryTransferEvidence(incoming)) return previous;
  }
  if (previous.kind === 'currency_exchange' && incoming.kind === 'transfer') return previous;
  return applyTransferEvidence(previous, incoming);
}

type RefreshableEvidence = Pick<
  BankTransaction,
  | 'account_id'
  | 'date'
  | 'time'
  | 'amount'
  | 'currency'
  | 'sign_type'
  | 'status'
  | 'edit_in_progress'
  | 'awaiting_comment'
  | 'invoice_amount'
  | 'invoice_currency'
  | 'merchant'
  | 'merchant_normalized'
  | 'mcc'
  | 'raw_data'
> & { booked_at: string | null; booking_origin: 'live' | 'historical' };

function canRefreshEvidence(current: BankTransaction, data: CreateBankTransactionData): boolean {
  const refreshableStatus =
    current.status === 'pending' ||
    (current.status === 'skipped_reversal' &&
      current.sign_type !== 'debit' &&
      data.sign_type !== 'debit');
  const lockedDebit =
    (current.edit_in_progress || current.awaiting_comment) && data.sign_type === 'debit';
  return (
    refreshableStatus &&
    current.matched_expense_id === null &&
    current.matched_receipt_id === null &&
    !lockedDebit
  );
}

function evidenceFields(current: BankTransaction): RefreshableEvidence {
  return {
    account_id: current.account_id,
    date: current.date,
    time: current.time,
    amount: current.amount,
    currency: current.currency,
    sign_type: current.sign_type,
    status: current.status,
    edit_in_progress: current.edit_in_progress,
    awaiting_comment: current.awaiting_comment,
    invoice_amount: current.invoice_amount,
    invoice_currency: current.invoice_currency,
    merchant: current.merchant,
    merchant_normalized: current.merchant_normalized,
    mcc: current.mcc,
    raw_data: current.raw_data,
    booked_at: current.booked_at ?? null,
    booking_origin: current.booking_origin ?? 'historical',
  };
}

function incomingEvidenceFields(current: BankTransaction, data: CreateBankTransactionData) {
  const retired = data.sign_type !== 'debit';
  return {
    account_id: data.account_id ?? null,
    date: data.date,
    time: data.time ?? null,
    amount: data.amount,
    currency: data.currency,
    sign_type: data.sign_type,
    status: retired ? ('skipped_reversal' as const) : current.status,
    edit_in_progress: retired ? 0 : current.edit_in_progress,
    awaiting_comment: retired ? 0 : current.awaiting_comment,
    invoice_amount: data.invoice_amount ?? null,
    invoice_currency: data.invoice_currency ?? null,
    merchant: data.merchant ?? null,
    merchant_normalized:
      data.merchant_normalized ??
      ((data.merchant ?? null) === current.merchant ? current.merchant_normalized : null),
    mcc: data.mcc ?? null,
  };
}

function economicFacts(row: RefreshableEvidence): string {
  return JSON.stringify([
    row.account_id,
    row.date,
    row.time,
    row.amount,
    row.currency,
    row.sign_type,
    row.merchant,
    row.merchant_normalized,
    row.mcc,
    bankOriginalAmount(row),
    row.booked_at !== null,
  ]);
}

/** Invoice fields belong to one snapshot; a partial update must not borrow its old counterpart. */
export function mergeBankEvidenceRaw(
  db: Database,
  previous: string,
  incoming: string,
  preserveOmittedInvoice = false,
): string {
  return (
    db
      .query<{ raw: string }, [string, string, number]>(
        `SELECT CASE WHEN ?1 = ?2 THEN ?1
      WHEN json_valid(?1) AND json_valid(?2) THEN
        json_patch(
          CASE WHEN ?3 = 1
            AND json_type(?1, '$.invoice_sum') IS NULL
            AND json_type(?1, '$.invoice_currency') IS NULL
          THEN ?2 ELSE json_remove(?2, '$.invoice_sum', '$.invoice_currency') END,
          ?1)
      ELSE ?1 END AS raw`,
      )
      .get(incoming, previous, preserveOmittedInvoice ? 1 : 0)?.raw ?? incoming
  );
}

export class BankTransactionsRepository {
  constructor(private db: Database) {}

  /**
   * Insert a new transaction. Returns null if external_id already exists (ON CONFLICT DO NOTHING).
   */
  insertIgnore(data: CreateBankTransactionData): BankTransaction | null {
    return this.insert(data, 'DO NOTHING');
  }

  /** Refresh unlinked bank evidence while preserving booking time and accounting decisions. */
  storeEvidence(
    data: CreateBankTransactionData,
    observedAt: string,
    mode: 'live' | 'historical' = 'live',
  ): BankTransaction | null {
    return this.db.transaction(() => {
      const inserted = this.insertIgnore(data);
      const isBooked = this.hasExplicitHold(data.raw_data, false);
      if (inserted) {
        this.db
          .query('UPDATE bank_transactions SET booked_at = ?, booking_origin = ? WHERE id = ?')
          .run(isBooked ? observedAt : null, mode, inserted.id);
        return this.storedEvidence(inserted.id);
      }
      const current = this.db
        .query<BankTransaction, [number, string]>(
          'SELECT * FROM bank_transactions WHERE connection_id = ? AND external_id = ?',
        )
        .get(data.connection_id, data.external_id);
      if (!current || !canRefreshEvidence(current, data)) return null;
      if (current.booked_at && !isBooked) return null;
      const next = this.refreshedEvidence(current, data, observedAt, mode, isBooked);
      const previous = evidenceFields(current);
      if (JSON.stringify(next) === JSON.stringify(previous)) return null;
      const revision =
        (current.evidence_revision ?? 0) +
        (economicFacts(next) === economicFacts(previous) ? 0 : 1);
      this.updateEvidence(current.id, next, revision);
      return this.storedEvidence(current.id);
    })();
  }

  private storedEvidence(id: number): BankTransaction | null {
    return this.db
      .query<BankTransaction, [number]>('SELECT * FROM bank_transactions WHERE id = ?')
      .get(id);
  }

  private hasExplicitHold(raw: string, held: boolean): boolean {
    return (
      this.db
        .query<{ value: number }, [string, string, string]>(
          "SELECT CASE WHEN json_valid(?) THEN json_type(?, '$.hold') = ? ELSE 0 END AS value",
        )
        .get(raw, raw, held ? 'true' : 'false')?.value === 1
    );
  }

  private refreshedEvidence(
    current: BankTransaction,
    data: CreateBankTransactionData,
    observedAt: string,
    mode: 'live' | 'historical',
    isBooked: boolean,
  ): RefreshableEvidence {
    const merged = mergeBankEvidenceRaw(this.db, current.raw_data, data.raw_data);
    const next = incomingEvidenceFields(current, data);
    return {
      ...next,
      raw_data: merged,
      booked_at: current.booked_at ?? (isBooked ? observedAt : null),
      booking_origin:
        mode === 'live' && this.hasExplicitHold(current.raw_data, true) && isBooked
          ? 'live'
          : (current.booking_origin ?? 'historical'),
    };
  }

  private updateEvidence(id: number, next: RefreshableEvidence, revision: number): void {
    this.db
      .query(`UPDATE bank_transactions SET account_id = ?, date = ?, time = ?, amount = ?,
      currency = ?, sign_type = ?, invoice_amount = ?, invoice_currency = ?, merchant = ?,
      merchant_normalized = ?, mcc = ?, raw_data = ?, booked_at = ?, booking_origin = ?,
      evidence_revision = ?, status = ?, edit_in_progress = ?, awaiting_comment = ? WHERE id = ?`)
      .run(
        next.account_id,
        next.date,
        next.time,
        next.amount,
        next.currency,
        next.sign_type,
        next.invoice_amount,
        next.invoice_currency,
        next.merchant,
        next.merchant_normalized,
        next.mcc,
        next.raw_data,
        next.booked_at,
        next.booking_origin,
        revision,
        next.status,
        next.edit_in_progress,
        next.awaiting_comment,
        id,
      );
  }

  /** Reconcile transfer legs that an older sync may have stored as ordinary transactions. */
  storeOwnTransfer(
    data: Omit<CreateBankTransactionData, 'status'>,
    credit: { externalId: string; accountId: string },
  ): void {
    this.db.transaction(() => {
      const transfer = this.insert({ ...data, status: 'skipped' }, promoteUnconfirmedTransfer);
      if (!transfer) {
        this.refreshOwnTransfer(data, credit);
        return;
      }
      this.db
        .query<void, [number, string, string]>(`
          DELETE FROM bank_transactions
          WHERE connection_id = ? AND external_id = ? AND account_id = ?
            AND status = 'skipped_reversal' AND sign_type = 'credit'
            AND matched_expense_id IS NULL AND matched_receipt_id IS NULL
            AND telegram_message_id IS NULL AND edit_in_progress = 0 AND awaiting_comment = 0
        `)
        .run(data.connection_id, credit.externalId, credit.accountId);
    })();
  }

  /** Preserve delivery, financial history and original eligibility while refreshing evidence. */
  private refreshOwnTransfer(
    data: Omit<CreateBankTransactionData, 'status'>,
    credit: { externalId: string; accountId: string },
  ): void {
    const previous = this.db
      .query<
        { id: number; raw_data: string },
        [
          string,
          number,
          string,
          string | null,
          string,
          string,
          number,
          string,
          string,
          string | null,
        ]
      >(`
        SELECT id, raw_data FROM bank_transactions
        WHERE connection_id = ?2 AND external_id = ?3 AND account_id = ?4
          AND amount = ?7 AND currency = ?8 AND date = ?9 AND time IS ?10
          AND status = 'skipped' AND sign_type = 'debit'
          AND matched_expense_id IS NULL AND matched_receipt_id IS NULL
          AND edit_in_progress = 0 AND awaiting_comment = 0
          AND CASE WHEN json_valid(raw_data) THEN
            json_type(raw_data, '$.own_transfer') = 'object'
            AND json_extract(raw_data, '$.own_transfer.from.externalId') = ?3
            AND json_extract(raw_data, '$.own_transfer.from.accountId') = ?4
            AND json_extract(raw_data, '$.own_transfer.to.externalId') = ?5
            AND json_extract(raw_data, '$.own_transfer.to.accountId') = ?6
            AND json_extract(raw_data, '$.own_transfer.date') = json_extract(?1, '$.own_transfer.date')
            AND json_extract(raw_data, '$.own_transfer.from.amount') = json_extract(?1, '$.own_transfer.from.amount')
            AND json_extract(raw_data, '$.own_transfer.from.currency') = json_extract(?1, '$.own_transfer.from.currency')
            AND json_extract(raw_data, '$.own_transfer.to.amount') = json_extract(?1, '$.own_transfer.to.amount')
            AND json_extract(raw_data, '$.own_transfer.to.currency') = json_extract(?1, '$.own_transfer.to.currency')
          ELSE 0 END
      `)
      .get(
        data.raw_data,
        data.connection_id,
        data.external_id,
        data.account_id ?? null,
        credit.externalId,
        credit.accountId,
        data.amount,
        data.currency,
        data.date,
        data.time ?? null,
      );
    if (!previous) return;
    const stored = JSON.parse(previous.raw_data) as OwnTransferNotice;
    const incoming = JSON.parse(data.raw_data) as OwnTransferNotice;
    const transfer = refreshTransferEvidence(stored.own_transfer, incoming.own_transfer);
    if (transfer === stored.own_transfer) return;
    const eligible = stored.notice_eligible ?? stored.notify;
    const refreshed: OwnTransferNotice = {
      ...stored,
      own_transfer: transfer,
      notice_eligible: eligible,
      notify: eligible && transfer.kind !== 'card_conversion',
    };
    this.db
      .query<void, [string, number]>('UPDATE bank_transactions SET raw_data = ? WHERE id = ?')
      .run(JSON.stringify(refreshed), previous.id);
  }

  private insert(
    data: CreateBankTransactionData,
    onConflict: 'DO NOTHING' | typeof promoteUnconfirmedTransfer,
  ): BankTransaction | null {
    const result = this.db
      .query<
        { id: number },
        [
          number,
          string,
          string | null,
          string,
          string | null,
          number,
          string,
          string,
          number | null,
          string | null,
          string | null,
          string | null,
          number | null,
          string,
          string,
        ]
      >(`
        INSERT INTO bank_transactions
          (connection_id, external_id, account_id, date, time, amount, sign_type, currency,
           invoice_amount, invoice_currency, merchant, merchant_normalized, mcc, raw_data, status)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(connection_id, external_id) ${onConflict}
        RETURNING id
      `)
      .get(
        data.connection_id,
        data.external_id,
        data.account_id ?? null,
        data.date,
        data.time ?? null,
        data.amount,
        data.sign_type,
        data.currency,
        data.invoice_amount ?? null,
        data.invoice_currency ?? null,
        data.merchant ?? null,
        data.merchant_normalized ?? null,
        data.mcc ?? null,
        data.raw_data,
        data.status,
      );

    if (!result) return null;
    return (
      this.db
        .query<BankTransaction, [number]>('SELECT * FROM bank_transactions WHERE id = ?')
        .get(result.id) ?? null
    );
  }

  findById(id: number, groupId: number): BankTransaction | null {
    return (
      this.db
        .query<BankTransaction, [number, number]>(`
          SELECT bt.* FROM bank_transactions bt
          JOIN bank_connections bc ON bt.connection_id = bc.id
          WHERE bt.id = ? AND bc.group_id = ?
        `)
        .get(id, groupId) ?? null
    );
  }

  findPendingByConnectionId(connectionId: number): BankTransaction[] {
    return this.db
      .query<BankTransaction, [number]>(`
        SELECT * FROM bank_transactions
        WHERE connection_id = ? AND status = 'pending'
        ORDER BY date DESC, created_at DESC
      `)
      .all(connectionId);
  }

  findByGroupId(groupId: number, filters: BankTransactionFilters): BankTransaction[] {
    const conditions: string[] = ['bc.group_id = ?'];
    const values: (string | number)[] = [groupId];

    if (filters.bank_name) {
      if (Array.isArray(filters.bank_name)) {
        const placeholders = filters.bank_name.map(() => '?').join(', ');
        conditions.push(`bc.bank_name IN (${placeholders})`);
        values.push(...filters.bank_name);
      } else {
        conditions.push('bc.bank_name = ?');
        values.push(filters.bank_name);
      }
    }

    if (filters.status) {
      if (Array.isArray(filters.status)) {
        const placeholders = filters.status.map(() => '?').join(', ');
        conditions.push(`bt.status IN (${placeholders})`);
        values.push(...filters.status);
      } else {
        conditions.push('bt.status = ?');
        values.push(filters.status);
      }
    }

    if (filters.period) {
      const periods = Array.isArray(filters.period) ? filters.period : [filters.period];
      const [firstPeriod] = periods;
      if (periods.length === 1 && firstPeriod) {
        const { startDate, endDate } = resolvePeriodDates(firstPeriod);
        conditions.push('bt.date >= ?', 'bt.date <= ?');
        values.push(startDate, endDate);
      } else {
        // Multiple periods: OR of date ranges
        const dateConditions = periods.map((p) => {
          const { startDate, endDate } = resolvePeriodDates(p);
          values.push(startDate, endDate);
          return '(bt.date >= ? AND bt.date <= ?)';
        });
        conditions.push(`(${dateConditions.join(' OR ')})`);
      }
    }

    return this.db
      .query<BankTransaction, typeof values>(`
        SELECT bt.* FROM bank_transactions bt
        JOIN bank_connections bc ON bt.connection_id = bc.id
        WHERE ${conditions.join(' AND ')}
        ORDER BY bt.date DESC, bt.created_at DESC
      `)
      .all(...values);
  }

  updateStatus(id: number, groupId: number, status: BankTransaction['status']): void {
    this.db
      .query<void, [string, number, number]>(`
        UPDATE bank_transactions SET status = ?
        WHERE id = ? AND connection_id IN (
          SELECT id FROM bank_connections WHERE group_id = ?
        )
      `)
      .run(status, id, groupId);
  }

  setMatchedExpense(id: number, groupId: number, expenseId: number): void {
    this.db
      .query<void, [number, number, number]>(`
        UPDATE bank_transactions SET matched_expense_id = ?
        WHERE id = ? AND connection_id IN (
          SELECT id FROM bank_connections WHERE group_id = ?
        )
      `)
      .run(expenseId, id, groupId);
  }

  setMatchedReceipt(id: number, groupId: number, receiptId: number): void {
    this.db
      .query<void, [number, number, number]>(`
        UPDATE bank_transactions SET matched_receipt_id = ?
        WHERE id = ? AND connection_id IN (
          SELECT id FROM bank_connections WHERE group_id = ?
        )
      `)
      .run(receiptId, id, groupId);
  }

  findUnsentOwnTransfers(connectionId: number): BankTransaction[] {
    return this.db
      .query<BankTransaction, [number]>(`
        SELECT * FROM bank_transactions
        WHERE connection_id = ? AND ${pendingOwnTransferNotice}
        ORDER BY date, time, id
      `)
      .all(connectionId);
  }

  /** Unexplained conversions and the booked purchases no conversion has claimed yet. */
  findCardSettlementCandidates(connectionId: number): {
    conversions: BankTransaction[];
    purchases: BankTransaction[];
  } {
    const conversions = this.db
      .query<BankTransaction, [number]>(`
        SELECT * FROM bank_transactions
        WHERE connection_id = ? AND status = 'skipped' AND sign_type = 'debit'
          AND CASE WHEN json_valid(raw_data) THEN
            json_extract(raw_data, '$.own_transfer.kind') = 'currency_exchange'
            AND json_extract(raw_data, '$.own_transfer.classificationReason') IN ('unmatched', 'ambiguous')
          ELSE 0 END
        ORDER BY id
      `)
      .all(connectionId);
    if (conversions.length === 0) return { conversions, purchases: [] };
    const purchases = this.db
      .query<BankTransaction, [number]>(`
        WITH claimed AS (
          SELECT CASE WHEN json_valid(raw_data) THEN COALESCE(
            json_extract(raw_data, '$.own_transfer.settlement.purchaseMovementId'),
            json_extract(raw_data, '$.own_transfer.purchaseMovementId')
          ) END AS movement_id
          FROM bank_transactions
          WHERE connection_id = ?1
        )
        SELECT * FROM bank_transactions
        WHERE connection_id = ?1 AND sign_type = 'debit' AND external_id GLOB 'd_[0-9]*'
          AND CASE WHEN json_valid(raw_data) THEN
            json_type(raw_data, '$.own_transfer') IS NULL
          ELSE 0 END
          AND external_id NOT IN (SELECT movement_id FROM claimed WHERE movement_id IS NOT NULL)
        ORDER BY id
      `)
      .all(connectionId);
    return { conversions, purchases };
  }

  /** Record the purchase behind a conversion and cancel its notice if it is still queued. */
  linkCardSettlement(
    conversionId: number,
    settlement: { purchaseMovementId: string; partial: boolean },
  ): void {
    this.db.transaction(() => {
      const row = this.db
        .query<{ raw_data: string }, [number]>(
          "SELECT raw_data FROM bank_transactions WHERE id = ? AND status = 'skipped'",
        )
        .get(conversionId);
      if (!row) return;
      const stored = JSON.parse(row.raw_data) as OwnTransferNotice;
      const linked: OwnTransferNotice = {
        ...stored,
        own_transfer: {
          ...applyTransferEvidence(stored.own_transfer, {
            kind: 'card_conversion',
            // A partial top-up is not the full price, so it must not serve as settlement evidence.
            ...(settlement.partial ? {} : { purchaseMovementId: settlement.purchaseMovementId }),
          }),
          settlement,
        },
        notice_eligible: stored.notice_eligible ?? stored.notify,
        notify: false,
      };
      this.db
        .query<void, [string, number]>('UPDATE bank_transactions SET raw_data = ? WHERE id = ?')
        .run(JSON.stringify(linked), conversionId);
    })();
  }

  /** Successful delivery is a fact even if another worker has since disabled the notice. */
  setOwnTransferMessageId(id: number, messageId: number): void {
    this.db
      .query<void, [number, number]>(`
        UPDATE bank_transactions SET telegram_message_id = ?
        WHERE id = ? AND status = 'skipped' AND telegram_message_id IS NULL
          AND CASE WHEN json_valid(raw_data) THEN
            json_type(raw_data, '$.own_transfer') = 'object'
          ELSE 0 END
      `)
      .run(messageId, id);
  }

  /** Claim the exact reviewed evidence before an automatic Telegram side effect. */
  claimAutomaticCards(
    connectionId: number,
    candidates: readonly BankTransaction[],
  ): BankTransaction[] {
    return this.db.transaction(() => {
      const claim = this.db.query<BankTransaction, [number, number, number]>(`
        UPDATE bank_transactions SET card_delivery_state = 'sending'
        WHERE id = ? AND connection_id = ? AND evidence_revision = ?
          AND status = 'pending' AND sign_type = 'debit' AND card_delivery_state = 'pending'
          AND telegram_message_id IS NULL AND matched_expense_id IS NULL AND matched_receipt_id IS NULL
          AND edit_in_progress = 0 AND awaiting_comment = 0
          AND CASE WHEN json_valid(raw_data)
            THEN COALESCE(json_type(raw_data, '$.hold'), 'null') != 'true' ELSE 0 END
          AND NOT EXISTS (SELECT 1 FROM bank_accounts a WHERE a.connection_id = bank_transactions.connection_id
            AND a.account_id = bank_transactions.account_id AND a.is_excluded = 1)
          AND EXISTS (SELECT 1 FROM bank_connections bc JOIN groups g ON g.id = bc.group_id
            WHERE bc.id = bank_transactions.connection_id AND bc.status = 'active' AND g.bank_cards_enabled = 1)
        RETURNING *
      `);
      return candidates.flatMap((candidate) => {
        const row = claim.get(candidate.id, connectionId, candidate.evidence_revision ?? 0);
        return row ? [row] : [];
      });
    })();
  }

  /** Preserve delivery as a fact; replays cannot replace a completed result. */
  finishAutomaticCards(
    connectionId: number,
    ids: readonly number[],
    messageId: number | null,
    summary: boolean,
  ): void {
    this.db.transaction(() => {
      const finish = this.db.query(`
        UPDATE bank_transactions SET card_delivery_state = ?,
          telegram_message_id = CASE WHEN ? = 0 AND ? IS NOT NULL THEN ? ELSE telegram_message_id END,
          card_summary_message_id = CASE WHEN ? = 1 THEN ? ELSE card_summary_message_id END
        WHERE id = ? AND connection_id = ? AND card_delivery_state = 'sending'
      `);
      for (const id of ids) {
        finish.run(
          messageId === null ? 'unknown' : 'sent',
          summary ? 1 : 0,
          messageId,
          messageId,
          summary ? 1 : 0,
          messageId,
          id,
          connectionId,
        );
      }
    })();
  }

  setTelegramMessageId(id: number, messageId: number): void {
    this.db
      .query<void, [number, number]>(
        "UPDATE bank_transactions SET telegram_message_id = ?, card_delivery_state = 'sent' WHERE id = ? AND status = 'pending'",
      )
      .run(messageId, id);
  }

  setEditInProgress(id: number, flag: boolean): void {
    this.db
      .query<void, [number, number]>(
        'UPDATE bank_transactions SET edit_in_progress = ? WHERE id = ?',
      )
      .run(flag ? 1 : 0, id);
  }

  setAwaitingComment(id: number, flag: boolean): void {
    this.db
      .query<void, [number, number]>(
        'UPDATE bank_transactions SET awaiting_comment = ? WHERE id = ?',
      )
      .run(flag ? 1 : 0, id);
  }

  setPrefill(id: number, category: string, comment: string): void {
    this.db
      .query<void, [string, string, number]>(
        "UPDATE bank_transactions SET prefill_category = ?, prefill_comment = ? WHERE id = ? AND status = 'pending'",
      )
      .run(category, comment, id);
  }

  updateMerchantNormalized(id: number, merchantNormalized: string): void {
    this.db
      .query<void, [string, number]>(
        'UPDATE bank_transactions SET merchant_normalized = ? WHERE id = ?',
      )
      .run(merchantNormalized, id);
  }

  /**
   * Find pending/confirmed debit transactions with no matched expense in a period.
   * Used by find_missing_expenses AI tool.
   */
  findUnmatched(groupId: number, startDate: string, endDate: string): BankTransaction[] {
    return this.db
      .query<BankTransaction, [number, string, string]>(`
        SELECT bt.* FROM bank_transactions bt
        JOIN bank_connections bc ON bt.connection_id = bc.id
        WHERE bc.group_id = ?
          AND bt.date >= ? AND bt.date <= ?
          AND bt.sign_type = 'debit'
          AND bt.matched_expense_id IS NULL
          AND bt.matched_receipt_id IS NULL
          AND bt.status IN ('pending', 'confirmed')
        ORDER BY bt.date DESC
      `)
      .all(groupId, startDate, endDate);
  }
}
