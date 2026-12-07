// Delivers committed bank proposals once and reconciles uncertain appends from their pinned sheet.

import { z } from 'zod';
import { database } from '../../database';
import type { BankProposalItem } from '../../database/bank-proposals.types';
import type { Expense, ExpenseSnapshot, Group } from '../../database/types';
import { createLogger } from '../../utils/logger';
import { getExpenseRecorder } from '../expense-recorder';
import { googleConn, readExpensesFromSheet, type SheetRow } from '../google/sheets';

const logger = createLogger('bank-proposal-sheet-delivery');
const inFlight = new Map<number, Promise<void>>();
type SheetState = NonNullable<BankProposalItem['sheet_state']>;
interface Delivery {
  id: number;
  expense_id: number;
  sheet_state: SheetState;
  sheet_spreadsheet_id: string | null;
}
type SheetRead = Awaited<ReturnType<typeof readExpensesFromSheet>>;

function expenseIds(groupId: number, unresolved: boolean): Set<number> {
  const rows = database.queryAll<{ expense_id: number }>(
    `
    SELECT p.expense_id FROM bank_proposal_items p JOIN expenses e ON e.id = p.expense_id
    WHERE p.group_id = ? AND e.group_id = ? AND p.status = 'recorded'
    ${unresolved ? "AND p.sheet_state IN ('pending', 'sending', 'unknown', 'delete_unknown')" : ''}
  `,
    groupId,
    groupId,
  );
  return new Set(rows.map((row) => row.expense_id));
}

/** Legacy push paths must leave bank proposal delivery to this durable outbox. */
export function bankProposalExpenseIds(groupId: number): Set<number> {
  return expenseIds(groupId, false);
}

/** A missing or edited sheet row must not erase an unresolved local commit and its bank links. */
export function protectedBankProposalExpenseIds(groupId: number): Set<number> {
  return expenseIds(groupId, true);
}

function targetSheet(group: Group, expense: Expense): string | null {
  return (
    database.groupSpreadsheets.getByYear(group.id, Number(expense.date.slice(0, 4))) ??
    group.spreadsheet_id
  );
}

function sameExpense(left: Expense, right: Expense | null): boolean {
  return (
    right?.group_id === left.group_id &&
    right.date === left.date &&
    right.category === left.category &&
    right.comment === left.comment &&
    right.amount === left.amount &&
    right.currency === left.currency &&
    right.eur_amount === left.eur_amount
  );
}

function exactRow(row: SheetRow, expense: Expense): boolean {
  return (
    row.date === expense.date &&
    row.category === expense.category &&
    row.comment === expense.comment &&
    Object.keys(row.amounts).length === 1 &&
    Math.abs((row.amounts[expense.currency] ?? Number.NaN) - expense.amount) < 1e-8
  );
}

/** Count same-sheet owners and their operation states; partial rows cannot resolve uncertain ownership. */
function sheetMatchStatus(
  rows: SheetRow[],
  expense: Expense,
  sheetId: string,
): 'reconciled' | 'ambiguous' | 'missing' {
  const group = database.groups.findById(expense.group_id);
  if (!group) return 'missing';
  const candidates = database.queryAll<
    Expense & { sheet_spreadsheet_id: string | null; sheet_state: SheetState | null }
  >(
    `SELECT e.*, p.sheet_spreadsheet_id, p.sheet_state FROM expenses e
    LEFT JOIN bank_proposal_items p ON p.expense_id = e.id AND p.group_id = e.group_id
      AND p.status = 'recorded'
    WHERE e.group_id = ? AND e.date = ? AND e.category = ?
      AND e.amount = ? AND e.currency = ? AND e.comment = ?`,
    expense.group_id,
    expense.date,
    expense.category,
    expense.amount,
    expense.currency,
    expense.comment,
  );
  const owners = new Map(
    candidates
      .filter(
        (candidate) =>
          (candidate.sheet_spreadsheet_id ?? targetSheet(group, candidate)) === sheetId,
      )
      .map((candidate) => [candidate.id, candidate]),
  );
  const found = rows.filter((row) => exactRow(row, expense)).length;
  if (found >= Math.max(1, owners.size)) return 'reconciled';
  const uncertainOwner = [...owners.values()].some(
    (owner) =>
      owner.sheet_spreadsheet_id !== null &&
      (owner.sheet_state === 'sending' ||
        owner.sheet_state === 'unknown' ||
        owner.sheet_state === 'delete_unknown'),
  );
  if (
    found > 0 &&
    (uncertainOwner || new Set([...owners.values()].map((owner) => owner.eur_amount)).size > 1)
  )
    return 'ambiguous';
  return 'missing';
}

function markSynced(item: Delivery, groupId: number, sheetId: string): void {
  database.exec(
    `UPDATE bank_proposal_items SET sheet_state = 'synced',
    sheet_spreadsheet_id = ?, updated_at = datetime('now')
    WHERE id = ? AND group_id = ? AND expense_id = ? AND status = 'recorded'
      AND sheet_state IN ('pending', 'sending', 'unknown')
      AND (sheet_spreadsheet_id = ? OR (sheet_state = 'pending' AND sheet_spreadsheet_id IS NULL))`,
    sheetId,
    item.id,
    groupId,
    item.expense_id,
    sheetId,
  );
}

function markUnknown(item: Delivery, groupId: number): void {
  database.exec(
    `UPDATE bank_proposal_items SET sheet_state = 'unknown', updated_at = datetime('now')
    WHERE id = ? AND group_id = ? AND expense_id = ? AND sheet_state = 'sending'
      AND sheet_spreadsheet_id = ?`,
    item.id,
    groupId,
    item.expense_id,
    item.sheet_spreadsheet_id,
  );
}

function readSheetOnce(
  group: Group,
  sheetId: string,
  reads: Map<string, Promise<SheetRead>>,
): Promise<SheetRead> {
  let read = reads.get(sheetId);
  if (!read) {
    read = readExpensesFromSheet(googleConn(group), sheetId);
    reads.set(sheetId, read);
  }
  return read;
}

function deliveryTarget(item: Delivery, groupId: number) {
  const group = database.groups.findById(groupId);
  const expense = database.expenses.findById(item.expense_id);
  if (!group?.google_refresh_token || !expense || expense.group_id !== groupId) return null;
  const pending = item.sheet_state === 'pending';
  const sheetId = pending
    ? (item.sheet_spreadsheet_id ?? targetSheet(group, expense))
    : item.sheet_spreadsheet_id;
  if (!sheetId || (pending && !group.spreadsheet_id)) return null;
  return { group, expense, pending, sheetId };
}

function mayAppendMissingRow(
  item: Delivery,
  sheet: SheetRead,
  expense: Expense,
  sheetId: string,
  matchStatus: ReturnType<typeof sheetMatchStatus>,
): boolean {
  if (item.sheet_state !== 'pending' || sheet.errors.length > 0) return false;
  // A first commit owns no sheet row. A saved pin may refer to an edited row.
  return (
    item.sheet_spreadsheet_id === null ||
    (matchStatus !== 'ambiguous' && !hasPossibleEditedRow(sheet.expenses, expense, sheetId))
  );
}

function claimPendingDelivery(
  item: Delivery,
  groupId: number,
  expense: Expense,
  sheetId: string,
): boolean {
  // A saved pin survives date edits; only a first delivery follows the year mapping.
  const group = database.groups.findById(groupId);
  if (
    !group?.google_refresh_token ||
    (item.sheet_spreadsheet_id === null && targetSheet(group, expense) !== sheetId)
  )
    return false;
  return (
    database.queryOne<{ id: number }>(
      `UPDATE bank_proposal_items
    SET sheet_state = 'sending', sheet_spreadsheet_id = ?, updated_at = datetime('now')
    WHERE id = ? AND group_id = ? AND expense_id = ? AND status = 'recorded'
      AND sheet_state = 'pending' AND sheet_spreadsheet_id IS ? RETURNING id`,
      sheetId,
      item.id,
      groupId,
      expense.id,
      item.sheet_spreadsheet_id,
    ) !== null
  );
}

async function appendClaimedDelivery(
  item: Delivery,
  groupId: number,
  expense: Expense,
  sheetId: string,
  sheet: SheetRead,
): Promise<void> {
  try {
    await getExpenseRecorder().pushToSheet(groupId, [expense], { spreadsheetId: sheetId });
    if (!sameExpense(expense, database.expenses.findById(expense.id))) {
      markUnknown({ ...item, sheet_spreadsheet_id: sheetId }, groupId);
      return;
    }
    markSynced(item, groupId, sheetId);
    sheet.expenses.push({
      date: expense.date,
      category: expense.category,
      comment: expense.comment,
      amounts: { [expense.currency]: expense.amount },
      eurAmount: expense.eur_amount,
      rate: null,
    });
  } catch {
    markUnknown({ ...item, sheet_spreadsheet_id: sheetId }, groupId);
    logger.warn(
      { groupId, proposalId: item.id, reason: 'append_uncertain' },
      'Bank proposal remains committed locally; sheet delivery requires reconciliation',
    );
  }
}

async function deliver(
  item: Delivery,
  groupId: number,
  reads: Map<string, Promise<SheetRead>>,
): Promise<void> {
  const target = deliveryTarget(item, groupId);
  if (!target) return;
  const { group, expense, pending, sheetId } = target;
  if (!pending) markUnknown(item, groupId); // A persisted claim may only reconcile.
  const sheet = await readSheetOnce(group, sheetId, reads);
  if (!sameExpense(expense, database.expenses.findById(expense.id))) return;
  const matchStatus = sheetMatchStatus(sheet.expenses, expense, sheetId);
  if (matchStatus === 'reconciled') {
    markSynced(item, groupId, sheetId);
    return;
  }
  if (!mayAppendMissingRow(item, sheet, expense, sheetId, matchStatus)) return;
  if (!claimPendingDelivery(item, groupId, expense, sheetId)) return;
  await appendClaimedDelivery(item, groupId, expense, sheetId, sheet);
}

async function flush(groupId: number): Promise<void> {
  const items = database.queryAll<Delivery>(
    `SELECT p.id, p.expense_id, p.sheet_state, p.sheet_spreadsheet_id
    FROM bank_proposal_items p JOIN expenses e ON e.id = p.expense_id
    WHERE p.group_id = ? AND e.group_id = ? AND p.status = 'recorded'
      AND p.sheet_state IN ('pending', 'sending', 'unknown') ORDER BY p.id`,
    groupId,
    groupId,
  );
  const reads = new Map<string, Promise<SheetRead>>();
  for (const item of items) {
    try {
      await deliver(item, groupId, reads);
    } catch {
      logger.warn(
        { groupId, proposalId: item.id, reason: 'reconciliation_unavailable' },
        'Bank proposal sheet delivery will be checked again',
      );
    }
  }
}

/** Pending work may append once. Sending/unknown work only reads its original target, across restarts. */
export async function flushBankProposalSheetDelivery(groupId: number): Promise<void> {
  const existing = inFlight.get(groupId);
  if (existing) return existing;
  const run = flush(groupId);
  inFlight.set(groupId, run);
  try {
    await run;
  } finally {
    if (inFlight.get(groupId) === run) inFlight.delete(groupId);
  }
}

/** Consider only unclaimed rows; exact rows owned by other confirmed expenses cannot be this expense's edit. */
function hasPossibleEditedRow(rows: SheetRow[], expense: Expense, sheetId: string): boolean {
  const otherOwners = database.queryAll<Expense>(
    `SELECT DISTINCT e.* FROM expenses e
    JOIN bank_proposal_items p ON p.expense_id = e.id AND p.group_id = e.group_id
    WHERE e.group_id = ? AND e.id <> ? AND p.status = 'recorded'
      AND p.sheet_state = 'synced' AND p.sheet_spreadsheet_id = ?`,
    expense.group_id,
    expense.id,
    sheetId,
  );
  return rows.some((row) => {
    const owner = otherOwners.findIndex((other) => exactRow(row, other));
    if (owner !== -1) {
      otherOwners.splice(owner, 1);
      return false;
    }
    if (exactRow(row, expense)) return false;
    const sameNative =
      Object.keys(row.amounts).length === 1 &&
      Math.abs((row.amounts[expense.currency] ?? Number.NaN) - expense.amount) < 1e-8;
    const sameDescription = row.category === expense.category && row.comment === expense.comment;
    // A date-only edit requires all other identity fields, never just a similar date or amount.
    return (
      (row.date === expense.date && (sameNative || sameDescription)) ||
      (sameNative && sameDescription)
    );
  });
}

interface RecoveryResult {
  requeued: number;
  unresolved: number;
}
const recovering = new Map<number, Promise<RecoveryResult>>();

interface RecoveryScan {
  reads: Map<string, Promise<SheetRead>>;
  blocked: Set<number>;
  requeuedIds: Set<number>;
}

function requeueMissingDelivery(
  item: Delivery,
  groupId: number,
  expense: Expense,
  sheetId: string,
  sheet: SheetRead,
  scan: RecoveryScan,
): void {
  if (!sameExpense(expense, database.expenses.findById(expense.id))) return;
  const matchStatus = sheetMatchStatus(sheet.expenses, expense, sheetId);
  if (matchStatus === 'reconciled') return;
  if (
    matchStatus === 'ambiguous' ||
    sheet.errors.length ||
    hasPossibleEditedRow(sheet.expenses, expense, sheetId)
  ) {
    scan.blocked.add(expense.id);
    return;
  }
  const changed = database.queryOne<{ id: number }>(
    `UPDATE bank_proposal_items SET sheet_state = 'pending', revision = revision + 1,
      updated_at = datetime('now') WHERE id = ? AND group_id = ? AND status = 'recorded'
      AND expense_id = ? AND sheet_state = 'synced' AND sheet_spreadsheet_id = ? RETURNING id`,
    item.id,
    groupId,
    expense.id,
    sheetId,
  );
  if (changed) scan.requeuedIds.add(item.id);
}

async function recoverSyncedDelivery(
  item: Delivery,
  groupId: number,
  scan: RecoveryScan,
): Promise<void> {
  const group = database.groups.findById(groupId);
  const expense = database.expenses.findById(item.expense_id);
  if (!group?.google_refresh_token || !expense || expense.group_id !== groupId) return;
  const sheetId = item.sheet_spreadsheet_id;
  if (!sheetId) {
    scan.blocked.add(expense.id);
    return;
  }
  try {
    const sheet = await readSheetOnce(group, sheetId, scan.reads);
    requeueMissingDelivery(item, groupId, expense, sheetId, sheet, scan);
  } catch {
    scan.blocked.add(expense.id);
  }
}

async function verifyRecoveredDelivery(
  proposalId: number,
  groupId: number,
  reads: Map<string, Promise<SheetRead>>,
  blocked: Set<number>,
): Promise<void> {
  const current = database.queryOne<Delivery>(
    `SELECT id, expense_id, sheet_state, sheet_spreadsheet_id FROM bank_proposal_items
    WHERE id = ? AND group_id = ? AND status = 'recorded' AND expense_id IS NOT NULL AND sheet_state = 'synced'`,
    proposalId,
    groupId,
  );
  if (!current) return;
  const expense = database.expenses.findById(current.expense_id);
  if (!expense || expense.group_id !== groupId) return;
  const group = database.groups.findById(groupId);
  const sheetId = current.sheet_spreadsheet_id;
  if (!group?.google_refresh_token || !sheetId) {
    blocked.add(expense.id);
    return;
  }
  try {
    const sheet = await readSheetOnce(group, sheetId, reads);
    if (
      !sameExpense(expense, database.expenses.findById(expense.id)) ||
      sheetMatchStatus(sheet.expenses, expense, sheetId) !== 'reconciled'
    )
      blocked.add(expense.id);
  } catch {
    blocked.add(expense.id);
  }
}

async function recover(groupId: number): Promise<RecoveryResult> {
  await flushBankProposalSheetDelivery(groupId);
  const items = database.queryAll<Delivery>(
    `SELECT id, expense_id, sheet_state, sheet_spreadsheet_id FROM bank_proposal_items
      WHERE group_id = ? AND status = 'recorded' AND expense_id IS NOT NULL AND sheet_state = 'synced'`,
    groupId,
  );
  const scan: RecoveryScan = { reads: new Map(), blocked: new Set(), requeuedIds: new Set() };
  for (const item of items) await recoverSyncedDelivery(item, groupId, scan);
  await flushBankProposalSheetDelivery(groupId);
  // Verify changed sheets again: one append may still leave an incomplete native group.
  const verifiedReads = new Map<string, Promise<SheetRead>>();
  for (const proposalId of scan.requeuedIds) {
    await verifyRecoveredDelivery(proposalId, groupId, verifiedReads, scan.blocked);
  }
  for (const id of protectedBankProposalExpenseIds(groupId)) scan.blocked.add(id);
  return { requeued: scan.requeuedIds.size, unresolved: scan.blocked.size };
}

/** /push can restore a definitively missing synced row; uncertain sends never become blind retries. */
export async function recoverBankProposalSheetDelivery(groupId: number): Promise<RecoveryResult> {
  const existing = recovering.get(groupId);
  if (existing) return existing;
  const run = recover(groupId);
  recovering.set(groupId, run);
  try {
    return await run;
  } finally {
    if (recovering.get(groupId) === run) recovering.delete(groupId);
  }
}

/** Called inside the pointer-swap transaction only after a replacement's native append was confirmed. */
export function bindBankProposalSheetReplacement(
  groupId: number,
  copied: readonly Expense[],
  sheetId: string,
  replacedSheetId: string,
): void {
  const group = database.groups.findById(groupId);
  if (!group) return;
  for (const expense of copied) {
    if (expense.group_id !== groupId) continue;
    const current = database.expenses.findById(expense.id);
    if (!current || current.group_id !== groupId) continue;
    database.exec(
      `UPDATE bank_proposal_items SET sheet_state = ?, sheet_spreadsheet_id = ?,
      updated_at = datetime('now') WHERE group_id = ? AND expense_id = ? AND status = 'recorded'
        AND (sheet_spreadsheet_id = ? OR
          (? = 1 AND sheet_spreadsheet_id IS NULL AND sheet_state = 'pending'))`,
      sameExpense(expense, current) ? 'synced' : 'unknown',
      sheetId,
      groupId,
      expense.id,
      replacedSheetId,
      targetSheet(group, expense) === sheetId ? 1 : 0,
    );
  }
}

const archivedLinksSchema = z.array(
  z.object({
    id: z.number().int().positive(),
    connectionId: z.number().int().positive(),
    externalId: z.string().min(1),
  }),
);
type ArchivedLink = z.infer<typeof archivedLinksSchema>[number];
interface DeletedProposal {
  proposal_id: number;
  expense_id: number;
  current_expense_id: number | null;
  transaction_ids_json: string;
  status: string;
}
interface BankRollbackEntry {
  proposalId: number;
  currentExpenseId: number | null;
  links: ArchivedLink[];
}
type BankProposalRollbackPlan = Map<number, BankRollbackEntry[]>;

/** A genuine sheet deletion is an explicit removal, with durable source identity for later rollback. */
export function deleteSyncedBankProposalExpense(groupId: number, expenseId: number): boolean {
  return database.transaction(() => {
    const proposals = database.queryAll<{ id: number }>(
      `SELECT id FROM bank_proposal_items WHERE group_id = ? AND expense_id = ?
        AND status = 'recorded' AND sheet_state = 'synced'`,
      groupId,
      expenseId,
    );
    if (!proposals.length) return false;
    const links = database.queryAll<ArchivedLink>(
      `SELECT t.id, t.connection_id AS connectionId, t.external_id AS externalId FROM bank_transactions t
       JOIN bank_connections c ON c.id = t.connection_id WHERE c.group_id = ? AND t.matched_expense_id = ?`,
      groupId,
      expenseId,
    );
    for (const proposal of proposals) {
      database.exec(
        `INSERT OR REPLACE INTO bank_proposal_sheet_deletions
        (proposal_id, group_id, expense_id, transaction_ids_json) VALUES (?, ?, ?, ?)`,
        proposal.id,
        groupId,
        expenseId,
        JSON.stringify(links),
      );
    }
    database.exec(
      `UPDATE bank_transactions SET status = 'skipped', matched_expense_id = NULL,
        evidence_revision = evidence_revision + 1
      WHERE matched_expense_id = ? AND connection_id IN (SELECT id FROM bank_connections WHERE group_id = ?)`,
      expenseId,
      groupId,
    );
    database.exec(
      `UPDATE bank_proposal_items SET status = 'skipped', expense_id = NULL,
      revision = revision + 1, updated_at = datetime('now') WHERE group_id = ? AND expense_id = ? AND status = 'recorded'`,
      groupId,
      expenseId,
    );
    return database.expenses.delete(expenseId);
  });
}

function validateArchivedSource(link: ArchivedLink, row: DeletedProposal, groupId: number): void {
  const current = database.queryOne<{
    external_id: string;
    connection_id: number;
    matched_expense_id: number | null;
    matched_receipt_id: number | null;
  }>(
    `SELECT t.external_id, t.connection_id, t.matched_expense_id, t.matched_receipt_id FROM bank_transactions t
    JOIN bank_connections c ON c.id = t.connection_id WHERE t.id = ? AND c.group_id = ?`,
    link.id,
    groupId,
  );
  if (
    !current ||
    current.connection_id !== link.connectionId ||
    current.external_id !== link.externalId ||
    current.matched_receipt_id !== null ||
    (current.matched_expense_id !== null && current.matched_expense_id !== row.current_expense_id)
  ) {
    throw new Error('Bank source was claimed after the snapshot; rollback was not applied');
  }
}

function validateRollbackArchive(row: DeletedProposal, groupId: number): ArchivedLink[] {
  if (row.status !== 'skipped' && row.status !== 'recorded')
    throw new Error('Bank proposal changed after its sheet deletion');
  if (
    row.current_expense_id !== null &&
    database.expenses.findById(row.current_expense_id)?.group_id !== groupId
  )
    throw new Error('Bank rollback expense belongs to another group');
  const raw: unknown = JSON.parse(row.transaction_ids_json);
  const links = archivedLinksSchema.parse(raw);
  for (const link of links) validateArchivedSource(link, row, groupId);
  return links;
}

/** Validate every archived source before rollback changes any rows; a competing claim aborts the transaction. */
export function prepareBankProposalRollback(
  groupId: number,
  snapshots: readonly ExpenseSnapshot[],
): BankProposalRollbackPlan {
  const wanted = new Set(snapshots.map((row) => row.expense_id));
  const archived = database.queryAll<DeletedProposal>(
    `SELECT d.proposal_id, d.expense_id,
    d.transaction_ids_json, p.expense_id AS current_expense_id, p.status FROM bank_proposal_sheet_deletions d
    JOIN bank_proposal_items p ON p.id = d.proposal_id AND p.group_id = d.group_id
    WHERE d.group_id = ?`,
    groupId,
  );
  const plan: BankProposalRollbackPlan = new Map();
  for (const row of archived) {
    if (!wanted.has(row.expense_id)) continue;
    const links = validateRollbackArchive(row, groupId);
    const entries = plan.get(row.expense_id) ?? [];
    entries.push({ proposalId: row.proposal_id, currentExpenseId: row.current_expense_id, links });
    if (
      new Set(entries.map((entry) => entry.currentExpenseId).filter((id) => id !== null)).size > 1
    )
      throw new Error('Bank rollback source has multiple current expenses');
    plan.set(row.expense_id, entries);
  }
  return plan;
}

/** Complete the already validated exact relink within the caller's rollback transaction. */
export function restoreBankProposalRollback(
  plan: BankProposalRollbackPlan,
  oldExpenseId: number,
  groupId: number,
  restoredExpenseId: number,
): void {
  for (const entry of plan.get(oldExpenseId) ?? []) {
    for (const link of entry.links) {
      database.exec(
        `UPDATE bank_transactions SET matched_expense_id = ?, status = 'confirmed',
          evidence_revision = evidence_revision + 1
        WHERE id = ? AND connection_id = ? AND external_id = ?`,
        restoredExpenseId,
        link.id,
        link.connectionId,
        link.externalId,
      );
    }
    database.exec(
      `UPDATE bank_proposal_items SET status = 'recorded', expense_id = ?,
      sheet_state = CASE WHEN expense_id IS NULL THEN 'pending' ELSE sheet_state END,
      revision = revision + 1,
      updated_at = datetime('now') WHERE id = ? AND group_id = ?`,
      restoredExpenseId,
      entry.proposalId,
      groupId,
    );
  }
}
