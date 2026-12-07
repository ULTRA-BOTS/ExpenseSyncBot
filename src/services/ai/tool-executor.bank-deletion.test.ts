// Exercises the actual AI delete caller, recorder routing and durable bank deletion transaction.
import { afterAll, afterEach, beforeEach, expect, mock, test } from 'bun:test';
import type { Expense } from '../../database/types';
import { clearTestDb, createTestDb } from '../../test-utils/db';
import { createMockLogger } from '../../test-utils/mocks/logger';
import type { ExpenseRecorder, SheetWriter } from '../expense-recorder';
import type { AgentContext } from './types';

const logger = createMockLogger();
mock.module('../../utils/logger.ts', () => ({ createLogger: () => logger, logger }));
mock.module('../../bot/commands/sync', () => ({
  ensureFreshExpenses: async () => {},
}));
mock.module('../budget-manager', () => ({ getBudgetManager: () => ({}) }));
mock.module('../google/sheets', () => ({
  readExpensesFromSheet: async () => {
    throw new Error('Unexpected sheet read');
  },
  googleConn: () => ({ refreshToken: 'synthetic', oauthClient: 'current' }),
}));
const db = createTestDb();
const { DatabaseService } = await import('../../database');
const service = new DatabaseService(db);
mock.module('../../database', () => ({ database: service, _budgetWriter: () => service.budgets }));
let rows = new Map<string, Expense[]>();
let failDelete = false;
let failAfterDelete = false;
// Keep the real row matcher, write queue and row-index deletion; only Google I/O is synthetic.
const googleDelete = mock(
  async (request: {
    spreadsheetId: string;
    requestBody: {
      requests: { deleteDimension: { range: { startIndex: number; endIndex: number } } }[];
    };
  }) => {
    for (const {
      deleteDimension: { range },
    } of request.requestBody.requests) {
      const sheetRows = rows.get(request.spreadsheetId) ?? [];
      rows.set(
        request.spreadsheetId,
        sheetRows.filter((_, index) => index + 1 < range.startIndex || index + 1 >= range.endIndex),
      );
    }
    return { data: {} };
  },
);
mock.module('googleapis', () => ({
  google: {
    sheets: () => ({
      spreadsheets: {
        values: {
          get: async ({ spreadsheetId }: { spreadsheetId: string }) => ({
            data: {
              values: [
                ['Дата', 'Категория', 'Комментарий', 'EUR (calc)', 'USD ($)', 'OMR (﷼)', 'EUR (€)'],
                ...(rows.get(spreadsheetId) ?? []).map((row) => [
                  row.date,
                  row.category,
                  row.comment,
                  row.eur_amount,
                  ...['USD', 'OMR', 'EUR'].map((currency) =>
                    row.currency === currency ? row.amount : '',
                  ),
                ]),
              ],
            },
          }),
        },
        get: async () => ({
          data: { sheets: [{ properties: { title: 'Expenses', sheetId: 0 } }] },
        }),
        batchUpdate: googleDelete,
      },
    }),
  },
}));
mock.module('../google/oauth', () => ({ getAuthenticatedClient: () => ({}) }));
const { findAndDeleteExpenseRow } = await import('../google/sheets-rows');
const sheetDelete = mock<SheetWriter['findAndDeleteExpenseRow']>(async (conn, sheetId, wanted) => {
  if (failDelete) throw new Error('Synthetic uncertain Google response');
  const result = await findAndDeleteExpenseRow(conn, sheetId, wanted);
  if (failAfterDelete && result.deletedRowIndex !== null) {
    throw new Error('Synthetic lost response after committed delete');
  }
  return result;
});
let recorder: ExpenseRecorder;
const recorderModule = await import('../expense-recorder');
mock.module('../expense-recorder', () => ({
  ...recorderModule,
  getExpenseRecorder: () => recorder,
}));
const { executeTool } = await import('./tool-executor');

beforeEach(() => {
  clearTestDb(db);
  rows = new Map();
  failDelete = false;
  failAfterDelete = false;
  sheetDelete.mockClear();
  googleDelete.mockClear();
  logger.error.mockClear();
  logger.warn.mockClear();
  recorder = new recorderModule.ExpenseRecorder({
    groups: service.groups,
    expenses: service.expenses,
    expenseItems: service.expenseItems,
    groupSpreadsheets: service.groupSpreadsheets,
    sheetWriter: {
      appendExpenseRow: async () => {},
      appendExpenseRows: async () => {},
      findAndDeleteExpenseRow: sheetDelete,
    },
    eurConverter: { getExchangeRate: () => 1, convertToEUR: (amount) => amount },
    runInTransaction: (fn) => service.transaction(fn),
  });
});
afterEach(() => {
  expect(logger.error).not.toHaveBeenCalled();
  expect(logger.warn).not.toHaveBeenCalled();
});
afterAll(() => db.close());

function seed(state = 'synced', pin: string | null = 'SHEET-2026') {
  const group = service.groups.create({ telegram_group_id: -100777 });
  service.groups.update(group.telegram_group_id, {
    google_refresh_token: 'synthetic',
    spreadsheet_id: 'SHEET-2026',
  });
  service.groupSpreadsheets.setYear(group.id, 2025, 'SHEET-2025');
  service.groupSpreadsheets.setYear(group.id, 2026, 'SHEET-2026');
  const user = service.users.create({ telegram_id: 777, group_id: group.id });
  const expense = service.expenses.create({
    group_id: group.id,
    user_id: user.id,
    date: '2025-12-31',
    category: 'Tools',
    comment: 'Synthetic subscription',
    amount: 20,
    currency: 'USD',
    eur_amount: 18,
  });
  const connection = service.bankConnections.create({
    group_id: group.id,
    bank_name: 'synthetic',
    display_name: 'Test',
  });
  service.exec(
    `INSERT INTO bank_transactions
      (connection_id, external_id, date, amount, currency, merchant, raw_data, matched_expense_id, status)
     VALUES (?, 'synthetic-source', '2026-01-01', 20, 'USD', 'Example', '{}', ?, 'confirmed')`,
    connection.id,
    expense.id,
  );
  const batch = service.queryOne<{ id: number }>(
    "INSERT INTO bank_proposal_batches (group_id, period_key) VALUES (?, 'monthly:synthetic') RETURNING id",
    group.id,
  );
  if (!batch) throw new Error('Expected batch');
  service.exec(
    `INSERT INTO bank_proposal_items
      (group_id, batch_id, candidate_key, merchant_key, payload_json, source_hash, status,
       expense_id, sheet_state, sheet_spreadsheet_id)
     VALUES (?, ?, 'synthetic', 'example', '{}', 'synthetic', 'recorded', ?, ?, ?)`,
    group.id,
    batch.id,
    expense.id,
    state,
    pin,
  );
  rows.set('SHEET-2026', [expense]);
  rows.set('SHEET-2025', [{ ...expense, id: expense.id + 100 }]);
  const ctx: AgentContext = {
    groupId: group.id,
    userId: user.id,
    telegramUserId: 777,
    chatId: -100777,
    userName: 'Test',
    userFullName: 'Test',
    customPrompt: null,
    telegramGroupId: -100777,
  };
  return { groupId: group.id, expense, ctx };
}
function sourceState() {
  return service.queryOne<{
    status: string;
    matched_expense_id: number | null;
    evidence_revision: number;
  }>('SELECT status, matched_expense_id, evidence_revision FROM bank_transactions');
}
function proposalState() {
  return service.queryOne<{
    status: string;
    expense_id: number | null;
    sheet_spreadsheet_id: string | null;
  }>('SELECT status, expense_id, sheet_spreadsheet_id FROM bank_proposal_items');
}

test('bank-owned deletion uses its confirmed pin after a cross-year date edit and preserves the other sheet', async () => {
  const { expense, ctx } = seed();
  const result = await executeTool('delete_expense', { expense_id: expense.id }, ctx);
  expect(result).toMatchObject({ success: true });
  expect(sheetDelete.mock.calls.map((call) => call[1])).toEqual(['SHEET-2026']);
  expect(rows.get('SHEET-2026')).toEqual([]);
  expect(rows.get('SHEET-2025')).toHaveLength(1);
  expect(service.expenses.findById(expense.id)).toBeNull();
  expect(sourceState()).toEqual({
    status: 'skipped',
    matched_expense_id: null,
    evidence_revision: 1,
  });
  expect(proposalState()).toEqual({
    status: 'skipped',
    expense_id: null,
    sheet_spreadsheet_id: 'SHEET-2026',
  });
  expect(
    service.queryOne<{ expense_id: number }>(
      'SELECT expense_id FROM bank_proposal_sheet_deletions',
    ),
  ).toEqual({ expense_id: expense.id });
});

test.each([
  'pending',
  'sending',
  'unknown',
  'delete_unknown',
])('bank-owned %s delivery cannot be deleted as a confirmed sheet row', async (state) => {
  const { expense, ctx } = seed(state);
  const result = await executeTool('delete_expense', { expense_id: expense.id }, ctx);
  expect(result.success).toBe(false);
  expect(sheetDelete).not.toHaveBeenCalled();
  expect(service.expenses.findById(expense.id)).not.toBeNull();
  expect(sourceState()?.matched_expense_id).toBe(expense.id);
  expect(proposalState()?.status).toBe('recorded');
});

test('a missing confirmed pin does not fall back to the date-based sheet', async () => {
  const { expense, ctx } = seed('synced', null);
  expect((await executeTool('delete_expense', { expense_id: expense.id }, ctx)).success).toBe(
    false,
  );
  expect(sheetDelete).not.toHaveBeenCalled();
  expect(service.expenses.findById(expense.id)).not.toBeNull();
});

test.each([
  'not found',
  'uncertain response',
])('a bank-owned %s result preserves expense and source claims', async (failure) => {
  const { expense, ctx } = seed();
  if (failure === 'not found') rows.set('SHEET-2026', []);
  else failDelete = true;
  const result = await executeTool('delete_expense', { expense_id: expense.id }, ctx);
  expect(result.success).toBe(false);
  expect(sheetDelete.mock.calls.map((call) => call[1])).toEqual(['SHEET-2026']);
  expect(rows.get('SHEET-2025')).toHaveLength(1);
  expect(service.expenses.findById(expense.id)).not.toBeNull();
  expect(sourceState()?.matched_expense_id).toBe(expense.id);
  expect(proposalState()?.status).toBe('recorded');
});

test.each([
  'bank',
  'ordinary',
])('an indistinguishable %s owner with another stored valuation blocks bank deletion', async (ownerKind) => {
  const { groupId, expense, ctx } = seed();
  // Both expenses belong to the confirmed sheet; their native identity is indistinguishable.
  service.groupSpreadsheets.setYear(groupId, 2025, 'SHEET-2026');
  const peer = service.expenses.create({ ...expense, eur_amount: 19 });
  if (ownerKind === 'bank') {
    service.exec(
      `INSERT INTO bank_proposal_items
       (group_id, batch_id, candidate_key, merchant_key, payload_json, source_hash, status,
        expense_id, sheet_state, sheet_spreadsheet_id)
       SELECT group_id, batch_id, 'peer', merchant_key, payload_json, source_hash, status,
         ?, 'synced', 'SHEET-2026' FROM bank_proposal_items LIMIT 1`,
      peer.id,
    );
  }
  rows.set('SHEET-2026', [peer]);
  expect((await executeTool('delete_expense', { expense_id: expense.id }, ctx)).success).toBe(
    false,
  );
  expect(sheetDelete).not.toHaveBeenCalled();
  expect(rows.get('SHEET-2026')).toEqual([peer]);
  expect(service.expenses.findById(expense.id)).not.toBeNull();
  expect(service.expenses.findById(peer.id)).not.toBeNull();
  expect(sourceState()?.matched_expense_id).toBe(expense.id);
  expect(proposalState()?.status).toBe('recorded');
});

test('concurrent deletes of the same bank expense consume only its one sheet row', async () => {
  const { expense, ctx } = seed();
  const peer = service.expenses.create({ ...expense });
  rows.set('SHEET-2026', [expense, peer]);
  const results = await Promise.all([
    executeTool('delete_expense', { expense_id: expense.id }, ctx),
    executeTool('delete_expense', { expense_id: expense.id }, ctx),
  ]);
  expect(results.every((result) => result.success)).toBe(true);
  expect(sheetDelete).toHaveBeenCalledTimes(1);
  expect(rows.get('SHEET-2026')).toEqual([peer]);
  expect(service.expenses.findById(expense.id)).toBeNull();
  expect(service.expenses.findById(peer.id)).not.toBeNull();
  expect(sourceState()?.status).toBe('skipped');
});

test('a lost delete response cannot blindly remove an identical peer on retry', async () => {
  const { expense, ctx } = seed();
  const peer = service.expenses.create({ ...expense });
  rows.set('SHEET-2026', [expense, peer]);
  failAfterDelete = true;
  expect((await executeTool('delete_expense', { expense_id: expense.id }, ctx)).success).toBe(
    false,
  );
  failAfterDelete = false;
  expect((await executeTool('delete_expense', { expense_id: expense.id }, ctx)).success).toBe(
    false,
  );
  expect(sheetDelete).toHaveBeenCalledTimes(1);
  expect(rows.get('SHEET-2026')).toEqual([peer]);
  expect(service.expenses.findById(expense.id)).not.toBeNull();
  expect(service.expenses.findById(peer.id)).not.toBeNull();
  expect(sourceState()?.matched_expense_id).toBe(expense.id);
  expect(
    service.queryOne<{ sheet_state: string; sheet_spreadsheet_id: string }>(
      'SELECT sheet_state, sheet_spreadsheet_id FROM bank_proposal_items',
    ),
  ).toEqual({ sheet_state: 'delete_unknown', sheet_spreadsheet_id: 'SHEET-2026' });
});

test.each([
  ['USD', 20.004, 20],
  ['OMR', 1.2344, 1.234],
] as const)('native %s tolerance cannot delete a peer with a different stored EUR value', async (currency, amount, peerAmount) => {
  const { groupId, expense, ctx } = seed();
  service.exec(
    'UPDATE expenses SET amount = ?, currency = ? WHERE id = ?',
    amount,
    currency,
    expense.id,
  );
  service.groupSpreadsheets.setYear(groupId, 2025, 'SHEET-2026');
  const peer = service.expenses.create({
    ...expense,
    amount: peerAmount,
    currency,
    eur_amount: 19,
  });
  rows.set('SHEET-2026', [peer]);

  const result = await executeTool('delete_expense', { expense_id: expense.id }, ctx);

  expect(result.success).toBe(false);
  expect(sheetDelete).not.toHaveBeenCalled();
  expect(googleDelete).not.toHaveBeenCalled();
  expect(rows.get('SHEET-2026')).toEqual([peer]);
  expect(service.expenses.findById(expense.id)).toMatchObject({ amount, currency, eur_amount: 18 });
  expect(service.expenses.findById(peer.id)).toMatchObject({ eur_amount: 19 });
  expect(sourceState()?.matched_expense_id).toBe(expense.id);
  expect(proposalState()?.status).toBe('recorded');
});

test.each([
  ['USD', 20.004, 20.01],
  ['OMR', 1.2344, 1.235],
] as const)('a distinct %s minor unit owner stays separate in the guard and actual matcher', async (currency, amount, peerAmount) => {
  const { groupId, expense, ctx } = seed();
  service.exec(
    'UPDATE expenses SET amount = ?, currency = ? WHERE id = ?',
    amount,
    currency,
    expense.id,
  );
  service.groupSpreadsheets.setYear(groupId, 2025, 'SHEET-2026');
  const target = { ...expense, amount, currency };
  const peer = service.expenses.create({
    ...expense,
    amount: peerAmount,
    currency,
    eur_amount: 19,
  });
  rows.set('SHEET-2026', [peer, target]);

  const result = await executeTool('delete_expense', { expense_id: expense.id }, ctx);

  expect(result.success).toBe(true);
  expect(googleDelete).toHaveBeenCalledTimes(1);
  expect(rows.get('SHEET-2026')).toEqual([peer]);
  expect(service.expenses.findById(expense.id)).toBeNull();
  expect(service.expenses.findById(peer.id)).toMatchObject({ amount: peerAmount, eur_amount: 19 });
  expect(sourceState()?.status).toBe('skipped');
});
