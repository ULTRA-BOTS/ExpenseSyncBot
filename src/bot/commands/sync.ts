/** /sync command handler — imports expenses from Google Sheets into the local database */
import { SQLiteError } from 'bun:sqlite';
import type { CurrencyCode } from '../../config/constants';
import { database } from '../../database';
import type { Expense, ExpenseSnapshot } from '../../database/types';
import {
  bankProposalExpenseIds,
  deleteSyncedBankProposalExpense,
  prepareBankProposalRollback,
  protectedBankProposalExpenseIds,
  restoreBankProposalRollback,
} from '../../services/bank/proposal-sheet-delivery';
import { sendMessage, withChatContext } from '../../services/bank/telegram-sender';
import { getBudgetManager } from '../../services/budget-manager';
import {
  type EurMismatchWarning,
  type GoogleConn,
  googleConn,
  type MultiCurrencyRowError,
  readExpensesFromSheet,
  type SheetRow,
} from '../../services/google/sheets';
import { createLogger } from '../../utils/logger.ts';
import { pluralize } from '../../utils/pluralize';
import { formatErrorForUser } from '../bot-error-formatter';
import type { GoogleConnectedGroup } from '../guards';
import type { Ctx } from '../types';

const logger = createLogger('sync');

/** Key for matching sheet rows to DB expenses */
function makeKey(date: string, category: string, amount: number, currency: string): string {
  return `${date}|${category}|${amount}|${currency}`;
}

function sheetRowToKey(row: SheetRow): ParsedSheetRow | null {
  for (const [curr, amt] of Object.entries(row.amounts) as [string, number][]) {
    return {
      key: makeKey(row.date, row.category, amt, curr),
      amount: amt,
      currency: curr as CurrencyCode,
    };
  }
  return null;
}

function dbExpenseToKey(e: Expense): string {
  return makeKey(e.date, e.category, e.amount, e.currency);
}

function fmtExpense(
  date: string,
  amount: number,
  currency: string,
  category: string,
  comment: string,
): string {
  const cmnt = comment ? ` ${comment}` : '';
  return `${date} ${amount} ${currency} ${category}${cmnt}`;
}

interface SyncedExpense {
  date: string;
  amount: number;
  currency: string;
  category: string;
  comment: string;
}

export interface SyncResult {
  unchanged: number;
  added: SyncedExpense[];
  deleted: SyncedExpense[];
  updated: Array<SyncedExpense & { field: string }>;
  /** Sheet rows left unwritten because their owner is missing or their bank identity is ambiguous. */
  skipped: SkippedExpense[];
  /** Local bank commits retained because this sheet snapshot cannot resolve their delivery. */
  retainedBank: SyncedExpense[];
  createdCategories: string[];
  errors: MultiCurrencyRowError[];
  eurMismatches: EurMismatchWarning[];
}

interface SkippedExpense extends SyncedExpense {
  reason?: 'ambiguous_bank_identity';
}

interface ParsedSheetRow {
  key: string;
  amount: number;
  currency: CurrencyCode;
}

interface UnmatchedSheetRow {
  row: SheetRow;
  parsed: ParsedSheetRow;
}

/** Shared state for applying one sync run's writes. */
interface SyncRun {
  groupId: number;
  defaultUserId: number | undefined;
  dbPool: Map<string, Expense[]>;
  result: SyncResult;
  protectedIds: Set<number>;
  deletionProtectedIds: Set<number>;
  ambiguousIds: Set<number>;
  attemptedIds: Set<number>;
  proposalIds: Set<number>;
}

/** Create categories referenced by the sheet that the group does not have yet. */
function createMissingCategories(
  groupId: number,
  sheetExpenses: SheetRow[],
  createdCategories: string[],
): void {
  for (const expense of sheetExpenses) {
    if (expense.category && expense.category !== 'Без категории') {
      if (!database.categories.exists(groupId, expense.category)) {
        database.categories.create({ group_id: groupId, name: expense.category });
        createdCategories.push(expense.category);
      }
    }
  }
}

/** Multimap from DB: shortKey → [Expense]. */
function buildDbPool(dbExpenses: Expense[]): Map<string, Expense[]> {
  const dbPool = new Map<string, Expense[]>();
  for (const e of dbExpenses) {
    const key = dbExpenseToKey(e);
    const arr = dbPool.get(key);
    if (arr) {
      arr.push(e);
    } else {
      dbPool.set(key, [e]);
    }
  }
  return dbPool;
}

function countNativeSheetRows(rows: SheetRow[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const row of rows) {
    const parsed = sheetRowToKey(row);
    if (!parsed) continue;
    const key = JSON.stringify([parsed.key, row.comment]);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

function groupExpensesByComment(candidates: Expense[]): Map<string, Expense[]> {
  const groups = new Map<string, Expense[]>();
  for (const candidate of candidates) {
    const same = groups.get(candidate.comment) ?? [];
    same.push(candidate);
    groups.set(candidate.comment, same);
  }
  return groups;
}

function isPartialBankGroup(
  owners: Expense[],
  found: number,
  proposalIds: Set<number>,
  attemptedIds: Set<number>,
): boolean {
  return (
    found > 0 &&
    found < owners.length &&
    owners.some((owner) => proposalIds.has(owner.id)) &&
    (new Set(owners.map((owner) => owner.eur_amount)).size > 1 ||
      owners.some((owner) => attemptedIds.has(owner.id)))
  );
}

/** A partial native fingerprint cannot identify an uncertain or differently valued surviving bank owner. */
function partialBankAmbiguities(
  sheetExpenses: SheetRow[],
  dbPool: Map<string, Expense[]>,
  proposalIds: Set<number>,
  attemptedIds: Set<number>,
): Set<number> {
  if (proposalIds.size === 0) return new Set();
  const counts = countNativeSheetRows(sheetExpenses);
  const ambiguous = new Set<number>();
  for (const [key, candidates] of dbPool) {
    for (const [comment, owners] of groupExpensesByComment(candidates)) {
      const found = counts.get(JSON.stringify([key, comment])) ?? 0;
      if (isPartialBankGroup(owners, found, proposalIds, attemptedIds)) {
        for (const owner of owners) ambiguous.add(owner.id);
      }
    }
  }
  return ambiguous;
}

function sheetExpense({ row, parsed }: UnmatchedSheetRow): SyncedExpense {
  return {
    date: row.date,
    amount: parsed.amount,
    currency: parsed.currency,
    category: row.category,
    comment: row.comment,
  };
}

function consumeExactMatch(
  candidates: Expense[],
  index: number,
  exactMatched: Set<number>,
  result: SyncResult,
): boolean {
  if (index === -1) return false;
  const matched = candidates.splice(index, 1)[0];
  if (matched) exactMatched.add(matched.id);
  result.unchanged++;
  return true;
}

/** Bank native fallback runs only after every exact valuation has reserved its row. */
function matchBankNativeRows(
  rows: UnmatchedSheetRow[],
  dbPool: Map<string, Expense[]>,
  proposalIds: Set<number>,
  exactMatched: Set<number>,
  result: SyncResult,
): UnmatchedSheetRow[] {
  return rows.filter((unmatched) => {
    const candidates = dbPool.get(unmatched.parsed.key) ?? [];
    const index = candidates.findIndex(
      (expense) => proposalIds.has(expense.id) && expense.comment === unmatched.row.comment,
    );
    return !consumeExactMatch(candidates, index, exactMatched, result);
  });
}

/** Pass 1: consume exact matches (key + comment + eurAmount) from the pool. */
function matchExactRows(
  sheetExpenses: SheetRow[],
  dbPool: Map<string, Expense[]>,
  result: SyncResult,
  proposalIds: Set<number>,
  ambiguousIds: Set<number>,
  allowBankNativeFallback: boolean,
): { unmatchedSheetRows: UnmatchedSheetRow[]; exactMatched: Set<number> } {
  const exactMatched = new Set<number>();
  const unmatchedSheetRows: UnmatchedSheetRow[] = [];
  for (const row of sheetExpenses) {
    const parsed = sheetRowToKey(row);
    if (!parsed) continue;
    const candidates = dbPool.get(parsed.key) ?? [];
    if (
      candidates.some(
        (candidate) => candidate.comment === row.comment && ambiguousIds.has(candidate.id),
      )
    ) {
      result.skipped.push({ ...sheetExpense({ row, parsed }), reason: 'ambiguous_bank_identity' });
      continue;
    }
    const index = candidates.findIndex(
      (expense) =>
        expense.comment === row.comment && Math.abs(expense.eur_amount - row.eurAmount) <= 0.01,
    );
    if (!consumeExactMatch(candidates, index, exactMatched, result))
      unmatchedSheetRows.push({ row, parsed });
  }
  return {
    unmatchedSheetRows: allowBankNativeFallback
      ? matchBankNativeRows(unmatchedSheetRows, dbPool, proposalIds, exactMatched, result)
      : unmatchedSheetRows,
    exactMatched,
  };
}

/**
 * Applies one sheet row's writes atomically. A row that violates a foreign key (e.g. its
 * expense belongs to a user row that no longer exists) is skipped and logged, so one bad row
 * cannot abort the sync of every other row; the rollback keeps the DB row it would replace.
 */
function writeRow(run: SyncRun, expense: SyncedExpense, write: () => void): boolean {
  try {
    database.transaction(write);
    return true;
  } catch (error) {
    // SQLite's error for a write referencing a missing parent row (user, group, receipt).
    if (!(error instanceof SQLiteError && error.code === 'SQLITE_CONSTRAINT_FOREIGNKEY')) {
      throw error;
    }
    logger.warn(
      { err: error, groupId: run.groupId, expense },
      '[SYNC] Sheet row skipped: foreign key violation (missing user or group)',
    );
    run.result.skipped.push(expense);
    return false;
  }
}

/** Updating a bank-owned expense must preserve its FK identity and receipt metadata. */
function updatePreservedExpense(
  groupId: number,
  id: number,
  data: Pick<
    Expense,
    'user_id' | 'date' | 'category' | 'comment' | 'amount' | 'currency' | 'eur_amount'
  >,
): void {
  database.exec(
    `UPDATE expenses SET user_id = ?, date = ?, category = ?, comment = ?, amount = ?, currency = ?, eur_amount = ?
    WHERE id = ? AND group_id = ?`,
    data.user_id,
    data.date,
    data.category,
    data.comment,
    data.amount,
    data.currency,
    data.eur_amount,
    id,
    groupId,
  );
}

/** Partial match — apply the sheet version while retaining bank-owned row identity. */
function applyPartialMatch(
  run: SyncRun,
  existing: Expense,
  { row, parsed }: UnmatchedSheetRow,
  expense: SyncedExpense,
): void {
  const changes: string[] = [];
  const bankOwned = run.proposalIds.has(existing.id);
  const nativeChanged = existing.amount !== parsed.amount || existing.currency !== parsed.currency;
  const eurAmount = bankOwned && !nativeChanged ? existing.eur_amount : row.eurAmount;
  if (nativeChanged) changes.push(`Сумма: ${existing.amount}→${parsed.amount}`);
  if (existing.date !== row.date) changes.push(`Дата: ${existing.date}→${row.date}`);
  if (existing.category !== row.category)
    changes.push(`Категория: ${existing.category}→${row.category}`);
  if (Math.abs(existing.eur_amount - eurAmount) > 0.01) {
    changes.push(`EUR: ${existing.eur_amount}→${eurAmount}`);
  }
  if (existing.comment !== row.comment) {
    changes.push(`"${existing.comment || ''}"→"${row.comment || ''}"`);
  }

  const written = writeRow(run, expense, () => {
    const data = {
      group_id: run.groupId,
      user_id: existing.user_id,
      date: row.date,
      category: row.category,
      comment: row.comment,
      amount: parsed.amount,
      currency: parsed.currency,
      eur_amount: eurAmount,
    };
    if (bankOwned) updatePreservedExpense(run.groupId, existing.id, data);
    else {
      database.expenses.delete(existing.id);
      database.expenses.create(data);
    }
  });
  if (written) run.result.updated.push({ ...expense, field: changes.join(', ') });
}

/** No match at all — new expense owned by the group's default user. */
function applyNewRow(
  run: SyncRun,
  { row, parsed }: UnmatchedSheetRow,
  expense: SyncedExpense,
): void {
  const { defaultUserId } = run;
  if (defaultUserId === undefined) {
    logger.warn(
      { groupId: run.groupId, expense },
      '[SYNC] Sheet row skipped: the group has no user to own it',
    );
    run.result.skipped.push(expense);
    return;
  }
  const written = writeRow(run, expense, () => {
    database.expenses.create({
      group_id: run.groupId,
      user_id: defaultUserId,
      date: row.date,
      category: row.category,
      comment: row.comment,
      amount: parsed.amount,
      currency: parsed.currency,
      eur_amount: row.eurAmount,
    });
  });
  if (written) run.result.added.push(expense);
}

/** At most one editable native field differs; saved EUR is never evidence of row ownership. */
function possibleNativeEdit(candidate: Expense, row: SheetRow, parsed: ParsedSheetRow): boolean {
  const sameFields =
    Number(candidate.date === row.date) +
    Number(candidate.category === row.category) +
    Number(candidate.amount === parsed.amount) +
    Number(candidate.currency === parsed.currency) +
    Number(candidate.comment === row.comment);
  return sameFields >= 4;
}

function hasNativeEdit(
  candidates: Iterable<Expense>,
  row: SheetRow,
  parsed: ParsedSheetRow,
): boolean {
  for (const candidate of candidates) if (possibleNativeEdit(candidate, row, parsed)) return true;
  return false;
}

interface MatchCandidates {
  remaining: Map<number, Expense>;
  bank: Map<number, Expense>;
  attempted: Map<number, Expense>;
  ambiguous: Map<number, Expense>;
}

function indexUnmatchedCandidate(run: SyncRun, index: MatchCandidates, candidate: Expense): void {
  index.remaining.set(candidate.id, candidate);
  if (run.attemptedIds.has(candidate.id)) index.attempted.set(candidate.id, candidate);
  if (run.ambiguousIds.has(candidate.id)) index.ambiguous.set(candidate.id, candidate);
  if (
    run.proposalIds.has(candidate.id) &&
    (!run.protectedIds.has(candidate.id) || run.attemptedIds.has(candidate.id))
  ) {
    index.bank.set(candidate.id, candidate);
  }
}

function indexUnmatchedCandidates(run: SyncRun): MatchCandidates {
  const index: MatchCandidates = {
    remaining: new Map(),
    bank: new Map(),
    attempted: new Map(),
    ambiguous: new Map(),
  };
  for (const candidates of run.dbPool.values()) {
    for (const candidate of candidates) indexUnmatchedCandidate(run, index, candidate);
  }
  return index;
}

/** Resolve all connected ownership ambiguities before any row consumes or rewrites an expense. */
class BankRowAmbiguities {
  private readonly rows = new Set<UnmatchedSheetRow>();
  private readonly relationships = new Map<UnmatchedSheetRow, Expense[]>();
  private readonly queue: Expense[];

  constructor(
    private run: SyncRun,
    private candidates: MatchCandidates,
  ) {
    this.queue = [...candidates.ambiguous.values()];
  }

  find(unmatchedRows: UnmatchedSheetRow[]): Set<UnmatchedSheetRow> {
    this.holdUnattemptedCopies(unmatchedRows);
    if (
      !this.candidates.bank.size &&
      !this.candidates.attempted.size &&
      !this.candidates.ambiguous.size
    )
      return this.rows;
    const rowsByOwner = this.seedRows(unmatchedRows);
    for (const rows of rowsByOwner.values()) this.holdContestedOwner(rows);
    this.propagate(unmatchedRows);
    return this.rows;
  }

  /** Preserve every eligible alternative owner of an unresolved native-identical bank copy. */
  private holdUnattemptedCopies(unmatchedRows: UnmatchedSheetRow[]): void {
    for (const unmatched of unmatchedRows) {
      const owners = this.run.dbPool.get(unmatched.parsed.key) ?? [];
      const unresolved = owners.some(
        (owner) =>
          this.run.proposalIds.has(owner.id) &&
          this.run.protectedIds.has(owner.id) &&
          !this.run.attemptedIds.has(owner.id) &&
          owner.comment === unmatched.row.comment,
      );
      if (unresolved) this.hold(unmatched);
    }
  }

  private alternativesFor(unmatched: UnmatchedSheetRow): Expense[] {
    const cached = this.relationships.get(unmatched);
    if (cached) return cached;
    const alternatives = [...this.candidates.remaining.values()].filter(
      (candidate) =>
        (!this.run.protectedIds.has(candidate.id) || this.run.attemptedIds.has(candidate.id)) &&
        possibleNativeEdit(candidate, unmatched.row, unmatched.parsed),
    );
    this.relationships.set(unmatched, alternatives);
    return alternatives;
  }

  private hold(unmatched: UnmatchedSheetRow): void {
    if (this.rows.has(unmatched)) return;
    this.rows.add(unmatched);
    for (const candidate of this.alternativesFor(unmatched)) {
      this.run.deletionProtectedIds.add(candidate.id);
      if (!this.candidates.ambiguous.has(candidate.id)) {
        this.candidates.ambiguous.set(candidate.id, candidate);
        this.queue.push(candidate);
      }
    }
  }

  private indexOwners(
    rowsByOwner: Map<number, UnmatchedSheetRow[]>,
    alternatives: Expense[],
    unmatched: UnmatchedSheetRow,
  ): void {
    for (const owner of alternatives) {
      if (!this.candidates.bank.has(owner.id)) continue;
      const rows = rowsByOwner.get(owner.id) ?? [];
      rows.push(unmatched);
      rowsByOwner.set(owner.id, rows);
    }
  }

  private seedRows(unmatchedRows: UnmatchedSheetRow[]): Map<number, UnmatchedSheetRow[]> {
    const rowsByOwner = new Map<number, UnmatchedSheetRow[]>();
    for (const unmatched of unmatchedRows) {
      const attempted = hasNativeEdit(
        this.candidates.attempted.values(),
        unmatched.row,
        unmatched.parsed,
      );
      if (
        !attempted &&
        !hasNativeEdit(this.candidates.bank.values(), unmatched.row, unmatched.parsed)
      )
        continue;
      const alternatives = this.alternativesFor(unmatched);
      if (attempted || alternatives.length > 1) this.hold(unmatched);
      this.indexOwners(rowsByOwner, alternatives, unmatched);
    }
    return rowsByOwner;
  }

  private holdContestedOwner(rows: UnmatchedSheetRow[]): void {
    if (rows.length <= 1) return;
    for (const row of rows) this.hold(row);
  }

  private propagate(unmatchedRows: UnmatchedSheetRow[]): void {
    // Array iteration visits owners added by hold(), including links to earlier ordinary rows.
    for (const owner of this.queue) {
      for (const unmatched of unmatchedRows) {
        if (!this.rows.has(unmatched) && possibleNativeEdit(owner, unmatched.row, unmatched.parsed))
          this.hold(unmatched);
      }
    }
  }
}

function consumeUnmatchedExpense(
  run: SyncRun,
  candidates: MatchCandidates,
  expense: Expense,
): void {
  const pool = run.dbPool.get(dbExpenseToKey(expense));
  const index = pool?.findIndex((candidate) => candidate.id === expense.id) ?? -1;
  if (pool && index !== -1) pool.splice(index, 1);
  candidates.bank.delete(expense.id);
}

function editedBankCandidates(
  run: SyncRun,
  candidates: MatchCandidates,
  { row, parsed }: UnmatchedSheetRow,
): Expense[] {
  return [...candidates.bank.values()].filter(
    (candidate) =>
      run.proposalIds.has(candidate.id) &&
      !run.protectedIds.has(candidate.id) &&
      possibleNativeEdit(candidate, row, parsed),
  );
}

function applyUnmatchedRow(
  run: SyncRun,
  index: MatchCandidates,
  ambiguousRows: Set<UnmatchedSheetRow>,
  unmatched: UnmatchedSheetRow,
): void {
  const candidates = run.dbPool.get(unmatched.parsed.key);
  const expense = sheetExpense(unmatched);
  if (
    ambiguousRows.has(unmatched) ||
    candidates?.some((candidate) => run.ambiguousIds.has(candidate.id))
  ) {
    run.result.skipped.push({ ...expense, reason: 'ambiguous_bank_identity' });
    return;
  }
  // An unresolved bank commit is not a fuzzy match for an unrelated sheet comment.
  const partial = candidates?.find((candidate) => !run.protectedIds.has(candidate.id));
  if (partial) {
    consumeUnmatchedExpense(run, index, partial);
    applyPartialMatch(run, partial, unmatched, expense);
    return;
  }
  const edited = editedBankCandidates(run, index, unmatched);
  if (edited.some((candidate) => run.ambiguousIds.has(candidate.id))) {
    run.result.skipped.push({ ...expense, reason: 'ambiguous_bank_identity' });
    return;
  }
  const [unique] = edited;
  if (edited.length === 1 && unique) {
    consumeUnmatchedExpense(run, index, unique);
    applyPartialMatch(run, unique, unmatched, expense);
    return;
  }
  applyNewRow(run, unmatched, expense);
}

/** Pass 2: index eligibility once, discover ambiguity, then consume owners or import new rows. */
function applyUnmatchedRows(run: SyncRun, unmatchedSheetRows: UnmatchedSheetRow[]): void {
  const candidates = indexUnmatchedCandidates(run);
  const ambiguousRows = new BankRowAmbiguities(run, candidates).find(unmatchedSheetRows);
  for (const unmatched of unmatchedSheetRows)
    applyUnmatchedRow(run, candidates, ambiguousRows, unmatched);
}

function deleteOrphanedExpense(
  expense: Expense,
  result: SyncResult,
  protectedIds: Set<number>,
  proposalIds: Set<number>,
  groupId: number,
): void {
  if (protectedIds.has(expense.id)) {
    if (proposalIds.has(expense.id)) result.retainedBank.push(expense);
    return;
  }
  if (proposalIds.has(expense.id)) {
    if (!deleteSyncedBankProposalExpense(groupId, expense.id)) return;
  } else database.expenses.delete(expense.id);
  result.deleted.push({
    date: expense.date,
    amount: expense.amount,
    currency: expense.currency,
    category: expense.category,
    comment: expense.comment,
  });
}

/** Pass 3: remaining unmatched DB expenses — deleted from sheet. */
function deleteOrphanedExpenses(
  dbPool: Map<string, Expense[]>,
  exactMatched: Set<number>,
  result: SyncResult,
  protectedIds: Set<number>,
  proposalIds: Set<number>,
  groupId: number,
): void {
  for (const candidates of dbPool.values()) {
    for (const expense of candidates) {
      if (!exactMatched.has(expense.id))
        deleteOrphanedExpense(expense, result, protectedIds, proposalIds, groupId);
    }
  }
}

/** Capture durable delivery revisions; a recovery may return to synced during the sheet read. */
function bankDeliveryVersions(groupId: number): Map<number, string> {
  const rows = database.queryAll<{
    id: number;
    expense_id: number;
    revision: number;
    sheet_state: string;
    sheet_spreadsheet_id: string | null;
  }>(
    `SELECT id, expense_id, revision, sheet_state, sheet_spreadsheet_id FROM bank_proposal_items
      WHERE group_id = ? AND status = 'recorded' AND expense_id IS NOT NULL ORDER BY id`,
    groupId,
  );
  const grouped = new Map<number, string[]>();
  for (const row of rows) {
    const signatures = grouped.get(row.expense_id) ?? [];
    signatures.push(JSON.stringify(row));
    grouped.set(row.expense_id, signatures);
  }
  return new Map([...grouped].map(([id, signatures]) => [id, JSON.stringify(signatures)]));
}

/**
 * Core sync logic — compare sheet with DB and apply diff.
 * Uses greedy matching: first exact match (including comment+EUR),
 * then partial match (key only) to detect updates.
 */
export async function syncExpenses(groupId: number): Promise<SyncResult> {
  const group = database.groups.findById(groupId);
  if (!group?.spreadsheet_id || !group?.google_refresh_token) {
    throw new Error('Group not configured for Google Sheets');
  }

  // A send can finish while this read is in flight; its older snapshot must not erase that commit.
  const deliveriesBeforeRead = bankDeliveryVersions(groupId);
  const protectedBeforeRead = protectedBankProposalExpenseIds(groupId);
  const {
    expenses: sheetExpenses,
    errors,
    eurMismatches,
  } = await readExpensesFromSheet(googleConn(group), group.spreadsheet_id);

  logger.info(`[SYNC] Sheet: ${sheetExpenses.length} expenses, ${errors.length} errors`);

  // Snapshot current state before destructive sync (deletes + updates)
  const allExpenses = database.expenses.findByGroupId(groupId, 100000);
  const allBudgets = database.budgets.findByGroupId(groupId);
  database.syncSnapshots.saveSnapshot(groupId, allExpenses, allBudgets);

  // Determine the year this spreadsheet covers so we only compare DB expenses
  // from that year. Without this, syncing a 2026-only sheet would delete all
  // prior-year DB expenses that don't appear in it.
  const spreadsheetYear =
    database.groupSpreadsheets
      .listAll(groupId)
      .find((s) => s.spreadsheetId === group.spreadsheet_id)?.year ?? null;

  const allDbExpenses = database.expenses.findByGroupId(groupId, 100000);
  // A bank row stays in its confirmed sheet when the user edits its date across a year boundary.
  // Conversely, another sheet's pinned row is outside both this sync's matching and deletion scope.
  const proposalPins = new Map(
    database
      .queryAll<{ expense_id: number; sheet_spreadsheet_id: string }>(
        `SELECT p.expense_id, p.sheet_spreadsheet_id FROM bank_proposal_items p
      JOIN expenses e ON e.id = p.expense_id AND e.group_id = p.group_id
      WHERE p.group_id = ? AND p.status = 'recorded' AND p.sheet_spreadsheet_id IS NOT NULL`,
        groupId,
      )
      .map((item) => [item.expense_id, item.sheet_spreadsheet_id]),
  );
  const dbExpenses = allDbExpenses.filter((expense) => {
    const pin = proposalPins.get(expense.id);
    if (pin) return pin === group.spreadsheet_id;
    return !spreadsheetYear || expense.date.startsWith(`${spreadsheetYear}-`);
  });
  const users = database.users.findByGroupId ? database.users.findByGroupId(groupId) : [];
  // No fallback id: users.id is global, so any constant would hand rows to another group's user.
  const defaultUserId = users[0]?.id;

  const result: SyncResult = {
    unchanged: 0,
    added: [],
    deleted: [],
    updated: [],
    skipped: [],
    retainedBank: [],
    createdCategories: [],
    errors,
    eurMismatches,
  };

  createMissingCategories(groupId, sheetExpenses, result.createdCategories);

  const protectedIds = protectedBankProposalExpenseIds(groupId);
  const proposalIds = bankProposalExpenseIds(groupId);
  for (const id of protectedBeforeRead) protectedIds.add(id);
  for (const [id, version] of bankDeliveryVersions(groupId))
    if (deliveriesBeforeRead.get(id) !== version) protectedIds.add(id);
  const attemptedIds = new Set(
    [...protectedIds].filter((id) => proposalPins.get(id) === group.spreadsheet_id),
  );
  const dbPool = buildDbPool(dbExpenses);
  const ambiguousIds = partialBankAmbiguities(sheetExpenses, dbPool, proposalIds, attemptedIds);
  const { unmatchedSheetRows, exactMatched } = matchExactRows(
    sheetExpenses,
    dbPool,
    result,
    proposalIds,
    ambiguousIds,
    errors.length === 0,
  );

  // Strong exact matches already reserved their rows. A pinned bank owner may be an unparsed row.
  // Hold its alternatives; an unattempted local expense cannot own a row and stays deletion-protected.
  if (errors.length > 0) for (const id of proposalPins.keys()) ambiguousIds.add(id);
  const deletionProtectedIds = new Set([...protectedIds, ...ambiguousIds]);
  applyUnmatchedRows(
    {
      groupId,
      defaultUserId,
      dbPool,
      result,
      protectedIds,
      deletionProtectedIds,
      ambiguousIds,
      attemptedIds,
      proposalIds,
    },
    unmatchedSheetRows,
  );
  deleteOrphanedExpenses(dbPool, exactMatched, result, deletionProtectedIds, proposalIds, groupId);

  logger.info(
    `[SYNC] Done: +${result.added.length} -${result.deleted.length} ~${result.updated.length} =${result.unchanged} skipped:${result.skipped.length}`,
  );

  return result;
}

/** Format sync result as Telegram message */
function formatSyncResult(result: SyncResult): string {
  const unresolved =
    result.retainedBank.length > 0 ||
    result.skipped.some((row) => row.reason === 'ambiguous_bank_identity');
  const lines: string[] = [
    unresolved
      ? '⚠️ Синхронизация завершена с нерешёнными строками.\n'
      : '✅ Синхронизация завершена!\n',
  ];

  const total = result.unchanged + result.added.length + result.updated.length;
  lines.push(`💾 Сверено записей: ${total}`);
  lines.push(`✓ Без изменений: ${result.unchanged}`);

  appendResultSection(lines, `➕ Добавлено`, result.added, fmtResultItem);
  appendResultSection(lines, `🗑 Удалено`, result.deleted, fmtResultItem);
  appendResultSection(
    lines,
    `✏️ Обновлено`,
    result.updated,
    (e) => `${fmtResultItem(e)} (${e.field})`,
  );

  lines.push(...formatSkippedRows(result.skipped));
  if (result.retainedBank.length)
    lines.push(`
⏳ Ожидают сверки с таблицей: ${result.retainedBank.length}`);

  if (result.createdCategories.length > 0) {
    lines.push(`\n📁 Новые категории: ${result.createdCategories.join(', ')}`);
  }

  return lines.join('\n');
}

function fmtResultItem(e: SyncedExpense): string {
  return `  ${fmtExpense(e.date, e.amount, e.currency, e.category, e.comment)}`;
}

/** Heading with count, first 10 items, and a "...и ещё N" tail; nothing when empty. */
function appendResultSection<T>(
  lines: string[],
  heading: string,
  items: T[],
  fmt: (item: T) => string,
): void {
  if (items.length === 0) return;
  lines.push(`\n${heading}: ${items.length}`);
  for (const e of items.slice(0, 10)) lines.push(fmt(e));
  if (items.length > 10) lines.push(`  ...и ещё ${items.length - 10}`);
}

export interface SheetImportResult {
  /** Rows added to the DB. */
  inserted: number;
  /** Rows skipped because the group has no user to own them — never a global fallback id (#184). */
  skippedNoOwner: number;
  /** Sheet rows that could be an edit of an already committed bank expense. */
  skippedBankAmbiguous: number;
}

/**
 * One-directional import: read expenses from an arbitrary spreadsheet and add any
 * that are missing from the DB. Never deletes. Rows are skipped (and counted) when
 * the group has no user to own them, so callers can report it (#184).
 * Safe to call repeatedly — deduplicates by date|category|amount|currency key.
 */
export async function importExpensesFromSheet(
  groupId: number,
  conn: GoogleConn,
  spreadsheetId: string,
): Promise<SheetImportResult> {
  const { expenses: sheetExpenses } = await readExpensesFromSheet(conn, spreadsheetId);
  if (sheetExpenses.length === 0)
    return { inserted: 0, skippedNoOwner: 0, skippedBankAmbiguous: 0 };

  const dbExpenses = database.expenses.findByGroupId(groupId, 100000);
  const existingKeys = new Set(dbExpenses.map((e) => dbExpenseToKey(e)));
  const pinnedBankIds = new Set(
    database
      .queryAll<{ expense_id: number }>(
        `SELECT expense_id FROM bank_proposal_items
        WHERE group_id = ? AND status = 'recorded' AND sheet_spreadsheet_id = ?`,
        groupId,
        spreadsheetId,
      )
      .map((item) => item.expense_id),
  );
  const pinnedBankExpenses = dbExpenses.filter((expense) => pinnedBankIds.has(expense.id));

  const users = database.users.findByGroupId ? database.users.findByGroupId(groupId) : [];
  // No fallback id: users.id is global, so any constant would hand rows to another group's user.
  const defaultUserId = users[0]?.id;
  if (defaultUserId === undefined) {
    logger.warn(
      { groupId, rows: sheetExpenses.length },
      '[SYNC] Sheet import skipped: the group has no user to own the rows',
    );
    return { inserted: 0, skippedNoOwner: sheetExpenses.length, skippedBankAmbiguous: 0 };
  }

  let inserted = 0;
  let skippedBankAmbiguous = 0;
  for (const row of sheetExpenses) {
    const parsed = sheetRowToKey(row);
    if (!parsed) continue;
    if (existingKeys.has(parsed.key)) continue;
    if (hasNativeEdit(pinnedBankExpenses, row, parsed)) {
      skippedBankAmbiguous++;
      continue;
    }

    database.expenses.create({
      group_id: groupId,
      user_id: defaultUserId,
      date: row.date,
      category: row.category,
      comment: row.comment,
      amount: parsed.amount,
      currency: parsed.currency,
      eur_amount: row.eurAmount,
    });
    existingKeys.add(parsed.key); // guard against within-loop duplicates
    inserted++;
  }
  return { inserted, skippedNoOwner: 0, skippedBankAmbiguous };
}

// ── Auto-sync with cooldown ──

const lastExpenseSyncByGroup = new Map<number, number>();
const SYNC_COOLDOWN_MS = 10 * 60 * 1000; // 10 minutes

// ── Notify cache for pagination buttons ──

const NOTIFY_CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const syncNotifyCache = new Map<string, { result: SyncResult; expires: number }>();
const SYNC_PAGE_SIZE = 10;

function cleanSyncCache(): void {
  const now = Date.now();
  for (const [k, v] of syncNotifyCache) {
    if (v.expires < now) syncNotifyCache.delete(k);
  }
}

export function getSyncCachedResult(key: string): SyncResult | null {
  const entry = syncNotifyCache.get(key);
  if (!entry || entry.expires < Date.now()) return null;
  return entry.result;
}

function fmtSyncItem(e: {
  date: string;
  amount: number;
  currency: string;
  category: string;
  comment: string;
}): string {
  return `${e.date} ${e.amount} ${e.currency} ${e.category}${e.comment ? ` ${e.comment}` : ''}`;
}

type SyncNotifyMessage = {
  text: string;
  reply_markup?: { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> };
};

/** Report skipped rows using their actual reason, without claiming ambiguous bank rows were reconciled. */
function formatSkippedRows(skipped: SkippedExpense[]): string[] {
  const groups = [
    { heading: '⚠️ Пропущено (нет автора в базе)', items: skipped.filter((row) => !row.reason) },
    {
      heading: '⚠️ Неоднозначные банковские строки — оставлены без изменений',
      items: skipped.filter((row) => row.reason === 'ambiguous_bank_identity'),
    },
  ];
  const lines: string[] = [];
  for (const { heading, items } of groups) {
    if (items.length === 0) continue;
    lines.push(`\n${heading}: ${items.length}`);
    // N+2 rule: show all if ≤12, otherwise 10 + "ещё N" (N≥3)
    const maxVisible = items.length <= 12 ? items.length : 10;
    for (const e of items.slice(0, maxVisible)) {
      lines.push(`  ${fmtExpense(e.date, e.amount, e.currency, e.category, e.comment)}`);
    }
    if (items.length > maxVisible) lines.push(`  ...и ещё ${items.length - maxVisible}`);
  }
  return lines;
}

interface SyncSection {
  items: Array<SyncedExpense & { field?: string }>;
  heading: string;
  moreLabel: (n: number) => string;
  suffix: string;
  withField: boolean;
}

function renderSyncSection(
  section: SyncSection,
  cacheKey: string,
  lines: string[],
  buttons: Array<{ text: string; callback_data: string }>,
): void {
  const { items } = section;
  if (items.length === 0) return;
  lines.push(`\n${section.heading}: ${items.length}`);
  for (const e of items.slice(0, SYNC_PAGE_SIZE)) {
    const field = section.withField && e.field ? ` (${e.field})` : '';
    lines.push(`  ${fmtSyncItem(e)}${field}`);
  }
  if (items.length > SYNC_PAGE_SIZE) {
    buttons.push({
      text: section.moreLabel(items.length - SYNC_PAGE_SIZE),
      callback_data: `sync_more:${cacheKey}:${section.suffix}`,
    });
  }
}

function buildAutoSyncExpensesMessage(result: SyncResult, cacheKey: string): SyncNotifyMessage {
  const counts: string[] = [];
  if (result.added.length > 0) counts.push(`+${result.added.length}`);
  if (result.deleted.length > 0) counts.push(`-${result.deleted.length}`);
  if (result.updated.length > 0) counts.push(`~${result.updated.length}`);

  const lines: string[] = [`🔄 Авто-синк расходов: ${counts.join(', ')}`];
  const buttons: Array<{ text: string; callback_data: string }> = [];

  const sections: SyncSection[] = [
    {
      items: result.added,
      heading: '➕ Добавлено',
      moreLabel: (n) => `➕ ещё ${n} добавлено`,
      suffix: 'a',
      withField: false,
    },
    {
      items: result.deleted,
      heading: '🗑 Удалено',
      moreLabel: (n) => `🗑 ещё ${n} удалено`,
      suffix: 'd',
      withField: false,
    },
    {
      items: result.updated,
      heading: '✏️ Обновлено',
      moreLabel: (n) => `✏️ ещё ${n} обновлено`,
      suffix: 'u',
      withField: true,
    },
  ];
  for (const section of sections) renderSyncSection(section, cacheKey, lines, buttons);

  // Unresolved rows alone never trigger a notice (ensureFreshExpenses): they recur on every sync.
  lines.push(...formatSkippedRows(result.skipped));
  if (result.retainedBank.length)
    lines.push(`
⏳ Ожидают сверки с таблицей: ${result.retainedBank.length}`);

  const text = lines.join('\n');
  if (buttons.length > 0) {
    return { text, reply_markup: { inline_keyboard: buttons.map((b) => [b]) } };
  }
  return { text };
}

/**
 * Sync expenses if stale. Blocking — caller awaits fresh data.
 * Sends notification to chat only if there were changes.
 */
export async function ensureFreshExpenses(
  groupId: number,
  telegramGroupId?: number,
): Promise<void> {
  const last = lastExpenseSyncByGroup.get(groupId) || 0;
  if (Date.now() - last < SYNC_COOLDOWN_MS) return;

  try {
    lastExpenseSyncByGroup.set(groupId, Date.now());
    const result = await syncExpenses(groupId);
    const hasChanges =
      result.added.length > 0 || result.deleted.length > 0 || result.updated.length > 0;

    if (hasChanges && telegramGroupId) {
      cleanSyncCache();
      const cacheKey = Math.random().toString(36).slice(2, 10);
      syncNotifyCache.set(cacheKey, { result, expires: Date.now() + NOTIFY_CACHE_TTL_MS });
      const msgData = buildAutoSyncExpensesMessage(result, cacheKey);
      const group = database.groups.findById(groupId);
      const threadId = group?.active_topic_id ?? null;
      await withChatContext(telegramGroupId, threadId, () =>
        sendMessage(
          msgData.text,
          msgData.reply_markup ? { reply_markup: msgData.reply_markup } : {},
        ),
      );
    }
  } catch (err) {
    logger.error({ err }, `[AUTO-SYNC] Expenses failed for group ${groupId}`);
  }
}

/**
 * /sync command handler - sync expenses from Google Sheet to database.
 * Usage: /sync — pull from sheet, /sync rollback — restore last snapshot.
 */
export async function handleSyncCommand(
  ctx: Ctx['Command'],
  group: GoogleConnectedGroup,
): Promise<void> {
  // Check for "rollback" argument
  const commandText = ctx.text || '';
  const args = commandText.split(/\s+/).slice(1).join(' ').trim();

  if (args.toLowerCase() === 'rollback') {
    await handleSyncRollback(group.id);
    return;
  }

  await sendMessage('🔄 Синхронизирую...');

  try {
    // Save snapshot of current expenses + budgets BEFORE sync (enables rollback)
    const currentExpenses = database.expenses.findByGroupId(group.id);
    const currentBudgets = database.budgets.findByGroupId(group.id);
    let snapshotId: string | null = null;
    if (currentExpenses.length > 0 || currentBudgets.length > 0) {
      snapshotId = database.syncSnapshots.saveSnapshot(group.id, currentExpenses, currentBudgets);
      logger.info(
        `[SYNC] Saved snapshot ${snapshotId}: ${currentExpenses.length} expenses, ${currentBudgets.length} budgets`,
      );
    }

    const result = await syncExpenses(group.id);
    lastExpenseSyncByGroup.set(group.id, Date.now());

    if (result.errors.length > 0) {
      const errorLines = result.errors.map(
        (e) => `• Строка ${e.row}: ${e.date} ${e.category} — валюты: ${e.currencies.join(', ')}`,
      );
      await sendMessage(
        `⚠️ Строки с суммами в нескольких валютах (пропущены):\n${errorLines.join('\n')}`,
      );
    }

    if (result.eurMismatches.length > 0) {
      // N+2 rule: show all if ≤7, otherwise show 5 + "ещё N" (N≥3)
      const maxVisible = result.eurMismatches.length <= 7 ? result.eurMismatches.length : 5;
      const lines = result.eurMismatches
        .slice(0, maxVisible)
        .map(
          (m) =>
            `• Строка ${m.row}: ${m.date} ${m.category} — таблица: ${m.sheetEur}€, пересчёт: ${m.recalcEur}€`,
        );
      const extra =
        result.eurMismatches.length > maxVisible
          ? `\n...и ещё ${result.eurMismatches.length - maxVisible}`
          : '';
      await sendMessage(
        `⚠️ EUR формулы в таблице расходились с Rate (в БД используются пересчитанные значения):\n${lines.join('\n')}${extra}`,
      );
    }

    const msg = formatSyncResult(result);
    const suffix =
      currentExpenses.length > 0 ? '\n\n<i>Если что-то пошло не так — /sync rollback</i>' : '';
    await sendMessage(msg + suffix);
  } catch (error) {
    logger.error({ err: error }, '[SYNC] Sync failed');
    await sendMessage(formatErrorForUser(error));
  }
}

interface ExpenseRollback {
  groupId: number;
  plan: ReturnType<typeof prepareBankProposalRollback>;
  protectedIds: Set<number>;
  proposalIds: Set<number>;
}

function clearOrdinaryRollbackExpenses(groupId: number, proposalIds: Set<number>): void {
  if (proposalIds.size === 0) {
    database.expenses.deleteAllByGroupId(groupId);
    return;
  }
  for (const current of database.expenses.findByGroupId(groupId, 100000)) {
    if (!proposalIds.has(current.id)) database.expenses.delete(current.id);
  }
}

function restoreExpenseSnapshot(context: ExpenseRollback, expense: ExpenseSnapshot): boolean {
  const { groupId, plan, protectedIds, proposalIds } = context;
  if (expense.group_id !== groupId) throw new Error('Snapshot belongs to another group');
  const archivedCurrent = plan
    .get(expense.expense_id)
    ?.find((entry) => entry.currentExpenseId !== null)?.currentExpenseId;
  const currentId =
    archivedCurrent ?? (proposalIds.has(expense.expense_id) ? expense.expense_id : null);
  if (currentId !== null && protectedIds.has(currentId)) return false;
  const data = {
    group_id: expense.group_id,
    user_id: expense.user_id,
    date: expense.date,
    category: expense.category,
    comment: expense.comment || '',
    amount: expense.amount,
    currency: expense.currency,
    eur_amount: expense.eur_amount,
  };
  let restoredId: number;
  if (currentId !== null && database.expenses.findById(currentId)) {
    // A confirmed sheet row keeps its identity when older fields are restored.
    updatePreservedExpense(groupId, currentId, data);
    restoredId = currentId;
  } else restoredId = database.expenses.create(data).id;
  restoreBankProposalRollback(plan, expense.expense_id, groupId, restoredId);
  return true;
}

function formatRollbackResult(restored: number, retained: number, budgetCount: number): string {
  const result = `Восстановлено ${restored} ${pluralize(restored, 'расход', 'расхода', 'расходов')} и ${budgetCount} ${pluralize(budgetCount, 'бюджет', 'бюджета', 'бюджетов')}.`;
  if (retained === 0) return `✅ Откат завершён! ${result}`;
  return `⚠️ Откат выполнен частично.
${result}
⏳ Ожидают сверки с таблицей: ${retained} ${pluralize(retained, 'расход', 'расхода', 'расходов')}.`;
}

/**
 * Handle /sync rollback — restore expenses from the latest snapshot
 */
async function handleSyncRollback(groupId: number): Promise<void> {
  const snapshots = database.syncSnapshots.listSnapshots(groupId);

  if (snapshots.length === 0) {
    await sendMessage('❌ Нет сохранённых снимков для отката. Откат доступен после /sync.');
    return;
  }

  // Safe: length > 0 checked above
  const latest = snapshots[0];
  if (!latest) return;
  const snapshotDate = new Date(latest.createdAt).toLocaleString('ru-RU');

  await sendMessage(
    `🔄 Восстанавливаю ${latest.expenseCount} ${pluralize(latest.expenseCount, 'расход', 'расхода', 'расходов')} и ${latest.budgetCount} ${pluralize(latest.budgetCount, 'бюджет', 'бюджета', 'бюджетов')} из снимка от ${snapshotDate}...`,
  );

  try {
    const expenses = database.syncSnapshots.getExpenseSnapshots(latest.snapshotId);
    const budgets = database.syncSnapshots.getBudgetSnapshots(latest.snapshotId);

    const restored = database.transaction(() => {
      const plan = prepareBankProposalRollback(groupId, expenses);
      const protectedIds = protectedBankProposalExpenseIds(groupId);
      const proposalIds = bankProposalExpenseIds(groupId);
      clearOrdinaryRollbackExpenses(groupId, proposalIds);
      const rollback = { groupId, plan, protectedIds, proposalIds };
      let restoredCount = 0;
      for (const expense of expenses) {
        if (restoreExpenseSnapshot(rollback, expense)) restoredCount++;
      }

      const mgr = getBudgetManager();
      for (const budget of budgets) {
        mgr.importFromSheet({
          groupId: budget.group_id,
          category: budget.category,
          month: budget.month,
          amount: budget.limit_amount,
          currency: budget.currency as CurrencyCode,
        });
      }
      return restoredCount;
    });

    const retained = expenses.length - restored;
    await sendMessage(formatRollbackResult(restored, retained, budgets.length));

    logger.info(
      `[SYNC] Rollback finished for group ${groupId}: ${restored} expenses, ${budgets.length} budgets restored; ${retained} expenses retained for reconciliation`,
    );
  } catch (error) {
    logger.error({ err: error }, '[SYNC] Rollback failed');
    await sendMessage('❌ Ошибка при откате. Попробуй ещё раз.');
  }
}
