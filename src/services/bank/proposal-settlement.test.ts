// Real SQLite-to-runtime settlement regressions; all financial rows and transports are synthetic.
import { afterAll, afterEach, beforeEach, expect, mock, test } from 'bun:test';
import assert from 'node:assert/strict';
import { inspectBankProposalDatabase } from '../../../scripts/operator-finbot-348-preflight';
import { createTestDb } from '../../test-utils/db';
import { createMockLogger } from '../../test-utils/mocks/logger';

const log = createMockLogger();
mock.module('../../utils/logger', () => ({ createLogger: () => log }));
const send = mock(async () => ({ message_id: 900 }));
mock.module('./telegram-sender', () => ({
  sendMessage: send,
  editMessageText: mock(async () => undefined),
  withChatContext: async (_chat: number, _thread: number | null, run: () => Promise<unknown>) =>
    run(),
}));
mock.module('./proposal-sheet-delivery', () => ({
  flushBankProposalSheetDelivery: async () => undefined,
}));
mock.module('./proposal-fx', () => ({
  ensureBankProposalFxForMonth: async () => ({ status: 'ready', stored: 0, missingQuotes: 0 }),
}));
mock.module('./category-ranking', () => ({
  suggestMerchantCategories: async () => ({
    candidates: [],
    jevStatus: 'not_needed',
    lookupStatus: 'not_needed',
  }),
}));
const { DatabaseService } = await import('../../database');
const raw = createTestDb();
const database = new DatabaseService(raw);
mock.module('../../database', () => ({ database }));
const { readBankProposalAnalysis } = await import('./proposal-service');

function conversionRaw(purchaseMovementId = 'purchase') {
  return JSON.stringify({
    own_transfer: {
      kind: 'card_conversion',
      purchaseMovementId,
      date: '2026-11-30T20:00:00.000Z',
      from: {
        accountId: 'funding',
        externalId: 'conversion',
        title: 'Funding',
        amount: 18,
        currency: 'EUR',
      },
      to: { accountId: 'card', externalId: 'credit', title: 'Card', amount: 24, currency: 'USD' },
    },
    notice_eligible: false,
    notify: false,
  });
}

beforeEach(() => {
  raw.exec('PRAGMA query_only=OFF');
  raw.exec(`
    DELETE FROM groups;
    INSERT INTO groups(id,telegram_group_id,default_currency) VALUES(1,-1001,'USD');
    INSERT OR REPLACE INTO users(id,telegram_id,group_id) VALUES(1,11,1);
    INSERT INTO bank_connections(id,group_id,bank_name,display_name,status)
      VALUES(1,1,'tbc-ge','Synthetic','active');
    INSERT INTO bank_accounts(connection_id,account_id,title,balance,currency,is_excluded)
      VALUES(1,'card','Card',0,'USD',0),(1,'funding','Funding',0,'EUR',0);
    INSERT INTO bank_transactions(id,connection_id,external_id,account_id,date,amount,currency,merchant,mcc,raw_data)
      VALUES(1,1,'purchase','card','2026-11-30',24,'USD','Example Software',5734,'{"hold":false}');
    INSERT INTO expenses(id,group_id,user_id,date,category,comment,amount,currency,eur_amount,created_at)
      VALUES(7,1,1,'2026-11-30','Tools','Example Software renewal',18,'EUR',18,'2026-11-30T12:00:00Z');
    INSERT OR REPLACE INTO bank_fx_rates(rate_date,currency,usd_per_unit,source)
      VALUES('2026-11-30','EUR',1.2,'synthetic');
  `);
  raw
    .query(`INSERT INTO bank_transactions
    (id,connection_id,external_id,account_id,date,amount,currency,status,raw_data)
    VALUES(2,1,'conversion','funding','2026-12-01',18,'EUR','skipped',?)`)
    .run(conversionRaw());
  log.error.mockClear();
  log.warn.mockClear();
  send.mockClear();
});
afterEach(() => {
  expect(log.error).not.toHaveBeenCalled();
  expect(log.warn).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});
afterAll(() => raw.close());

function analysis(asOf: string) {
  const group = database.groups.findById(1);
  assert(group);
  return readBankProposalAnalysis(group, '2026-11', new Date(`${asOf}T12:00:00Z`));
}

test('runtime uses the stored Tbilisi settlement day and never applies next-day evidence early', () => {
  expect(analysis('2026-11-30').diagnostics).not.toContainEqual({
    code: 'possible_existing_expense',
    transactionIds: [1],
  });
  expect(analysis('2026-12-01').monthly[0]).toMatchObject({
    amount: 24,
    currency: 'USD',
    eurAmount: 18,
    reviewRequired: true,
    possibleExpenseIds: [7],
    transactionIds: [1],
    matchedTransactionIds: [],
  });
  expect(
    raw
      .query<{ date: string; raw_data: string }, []>(
        'SELECT date,raw_data FROM bank_transactions WHERE id=2',
      )
      .get(),
  ).toEqual({ date: '2026-12-01', raw_data: conversionRaw() });
});

test('runtime preserves the stored UTC day for a bank using that calendar', () => {
  raw.exec(
    "UPDATE bank_connections SET bank_name='synthetic'; UPDATE bank_transactions SET date='2026-11-30' WHERE id=2",
  );
  expect(analysis('2026-11-30').diagnostics).toContainEqual({
    code: 'possible_existing_expense',
    transactionIds: [1],
  });
  expect(analysis('2026-12-01').monthly[0]).toMatchObject({
    eurAmount: 18,
    reviewRequired: true,
    possibleExpenseIds: [7],
  });
});

test('an otherwise identical conversion cannot match a different purchase identity', () => {
  raw
    .query('UPDATE bank_transactions SET raw_data=? WHERE id=2')
    .run(conversionRaw('other-purchase'));
  expect(analysis('2026-12-01').monthly[0]).toMatchObject({
    eurAmount: 20,
    reviewRequired: false,
    possibleExpenseIds: [],
  });
});

test('an invalid stored settlement date remains ineligible', () => {
  raw.exec("UPDATE bank_transactions SET date='2026-12-01T00:00:00Z' WHERE id=2");
  expect(analysis('2026-12-01').monthly[0]).toMatchObject({
    eurAmount: 20,
    reviewRequired: false,
    possibleExpenseIds: [],
  });
});

test('readonly inspector follows runtime settlement chronology and flags the existing EUR expense', () => {
  const before = raw.serialize();
  const early = inspectBankProposalDatabase(raw, new Date('2026-11-30T12:00:00Z'));
  expect(early.groups[0]?.analysis.diagnostics['possible_existing_expense']).toBeUndefined();
  const settled = inspectBankProposalDatabase(raw, new Date('2026-12-01T12:00:00Z'));
  expect(settled.groups[0]?.analysis).toMatchObject({
    monthlyMerchants: 1,
    monthlyReviewRequired: 1,
    monthlyActionable: 0,
    matchedSourcesInMonthlyTotal: 0,
    diagnostics: { possible_existing_expense: 1 },
  });
  expect(settled.rolloutGate).toBe('not_evaluated');
  expect(raw.serialize()).toEqual(before);
});
