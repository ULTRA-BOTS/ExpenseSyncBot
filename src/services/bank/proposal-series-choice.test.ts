// Real detector, callback and repository integration; all financial rows are synthetic and transports offline.
import { afterAll, afterEach, beforeEach, expect, mock, setSystemTime, test } from 'bun:test';
import assert from 'node:assert/strict';
import type { BankProposalItem } from '../../database/bank-proposals.types';
import { createTestDb } from '../../test-utils/db';
import { createMockLogger } from '../../test-utils/mocks/logger';

const log = createMockLogger();
mock.module('../../utils/logger', () => ({ createLogger: () => log }));
const edit = mock(async (_id: number, _text: string, _options: unknown) => undefined);
mock.module('./telegram-sender', () => ({
  sendMessage: mock(async () => ({ message_id: 900 })),
  editMessageText: edit,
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
const { processBankProposals, readBankProposalAnalysis, refreshBankProposal } = await import(
  './proposal-service'
);
const { handleBankProposalCallback } = await import('../../bot/commands/bank/proposal-callbacks');

beforeEach(() => {
  setSystemTime(new Date('2026-03-25T12:00:00Z'));
  raw.exec(`DELETE FROM groups;
    INSERT INTO groups(id,telegram_group_id,active_topic_id,default_currency)
      VALUES(1,-1001,7,'USD'),(2,-1002,8,'USD');
    INSERT OR REPLACE INTO users(id,telegram_id,group_id) VALUES(1,11,1),(2,22,2);
    INSERT INTO categories(id,group_id,name) VALUES(1,1,'Tools');
    INSERT INTO bank_connections(id,group_id,bank_name,display_name,status)
      VALUES(1,1,'synthetic','Synthetic','active');
    INSERT INTO bank_accounts(connection_id,account_id,title,balance,currency,is_excluded)
      VALUES(1,'card-a','Synthetic card',0,'USD',0);
    INSERT OR REPLACE INTO bank_fx_rates(rate_date,currency,usd_per_unit,source)
      VALUES('2026-03-03','EUR',1.1,'synthetic'),('2026-03-24','EUR',1.1,'synthetic'),
      ('2026-03-17','EUR',1.1,'synthetic'),('2026-04-04','EUR',1.1,'synthetic');`);
  edit.mockClear();
});
afterEach(() => setSystemTime());
afterAll(() => raw.close());

function charge(id: number, date: string, amount: number) {
  raw
    .query(`INSERT INTO bank_transactions
    (id,connection_id,external_id,account_id,date,amount,currency,merchant,mcc,raw_data)
    VALUES(?,1,?,'card-a',?,?,'USD','Example Software',5734,'{"hold":false}')`)
    .run(id, `synthetic-${id}`, date, amount);
}
function knownSeries(count: number) {
  for (let index = 1; index <= count; index++) {
    const key = `known-${index}`;
    raw
      .query('INSERT INTO bank_subscription_series(group_id,series_key,payload_json) VALUES(1,?,?)')
      .run(
        key,
        JSON.stringify({
          key,
          connectionId: 1,
          accountId: 'card-a',
          merchantKey: 'example software',
          currency: 'USD',
          expectedAmount: index * 20,
          anchorDay: 3,
          intervalMonths: 1,
          confirmedAt: '2026-01-03',
          lastTransactionDate: '2026-02-03',
        }),
      );
  }
  charge(1, '2026-03-03', 32);
}
function prepare(sourceId = 1): BankProposalItem {
  const group = database.groups.findById(1);
  assert(group);
  const candidate = readBankProposalAnalysis(group, '2026-03').subscriptions.find((value) =>
    value.transactionIds.includes(sourceId),
  );
  assert(candidate);
  const batch = database.bankProposals.ensureBatch(1, `live:${candidate.key}`, 7);
  database.bankProposals.bindMessage(batch.id, 1, 900);
  const inserted = database.bankProposals.upsert(1, batch.id, candidate);
  assert(inserted);
  database.bankProposals.setCategories(inserted.id, 1, [1]);
  const item = database.bankProposals.find(inserted.id, 1);
  assert(item);
  return item;
}
function request(action: string, item: BankProposalItem, ...extras: number[]) {
  return {
    params: [action, String(item.id), String(item.revision), ...extras.map(String)],
    chatId: -1001,
    telegramId: 11,
    messageId: 900,
    threadId: 7,
    answer: mock(async (_text?: string) => undefined),
  };
}
async function recorded(sourceId = 1): Promise<BankProposalItem> {
  const item = prepare(sourceId);
  await handleBankProposalCallback(request('record', item));
  const saved = database.bankProposals.find(item.id, 1);
  assert(saved);
  expect(saved.status).toBe('recorded');
  expect(saved.relation_state).toBe('pending');
  return saved;
}
function seriesSnapshot() {
  return raw
    .query<{ series_key: string; payload_json: string }, []>(
      'SELECT series_key,payload_json FROM bank_subscription_series ORDER BY series_key',
    )
    .all();
}
test('a live proposal keeps its payload through automatic cycles and records on the first click', async () => {
  setSystemTime(new Date('2026-12-04T10:10:00Z'));
  charge(1, '2026-11-03', 20);
  charge(2, '2026-12-03', 20);
  raw.exec(`INSERT INTO expenses(id,group_id,user_id,date,category,comment,amount,currency,eur_amount)
    VALUES(101,1,1,'2026-11-03','Tools','Example Software',20,'USD',18);
    UPDATE bank_transactions SET matched_expense_id=101,status='confirmed' WHERE id=1;
    UPDATE bank_transactions SET booking_origin='live',booked_at='2026-12-04T10:05:00Z' WHERE id=2;
    INSERT INTO bank_proposal_settings(group_id,enabled,enabled_at,timezone)
      VALUES(1,1,'2026-12-04T10:00:00Z','Europe/Belgrade');
    INSERT OR REPLACE INTO bank_fx_rates(rate_date,currency,usd_per_unit,source)
      VALUES('2026-12-03','EUR',1.1,'synthetic');`);
  raw
    .query('INSERT INTO bank_subscription_series(group_id,series_key,payload_json) VALUES(1,?,?)')
    .run(
      'known-live',
      JSON.stringify({
        key: 'known-live',
        connectionId: 1,
        accountId: 'card-a',
        merchantKey: 'example software',
        currency: 'USD',
        expectedAmount: 20,
        anchorDay: 3,
        intervalMonths: 1,
        confirmedAt: '2026-11-03T12:00:00Z',
        lastTransactionDate: '2026-11-03',
      }),
    );
  const group = database.groups.findById(1);
  assert(group);
  await processBankProposals(1);
  const row = raw
    .query<{ id: number }, []>(
      "SELECT id FROM bank_proposal_items WHERE json_extract(payload_json,'$.transactionIds[0]')=2",
    )
    .get();
  assert(row);
  database.bankProposals.setCategories(row.id, 1, [1]);
  const item = database.bankProposals.find(row.id, 1);
  assert(item);
  expect(item.payload.transactionIds).toEqual([2]);
  expect(refreshBankProposal(item, group)).toEqual(item.payload);
  await processBankProposals(1);
  expect(database.bankProposals.find(item.id, 1)?.revision).toBe(item.revision);
  await handleBankProposalCallback(request('record', item));
  expect(database.bankProposals.find(item.id, 1)?.status).toBe('recorded');
  expect(database.expenses.findByGroupId(1)).toHaveLength(2);
  expect(database.bankProposals.sources(1, [1])[0]?.matched_expense_id).toBe(101);
});
for (const count of [2, 4])
  test(`chooses existing series ${count} after Record without changing its expense or sibling series`, async () => {
    knownSeries(count);
    const saved = await recorded();
    const beforeExpenses = database.expenses.findByGroupId(1);
    const beforeSeries = seriesSnapshot();
    if (count === 4) {
      await handleBankProposalCallback(request('series_page', saved, 1));
      expect(edit.mock.calls.at(-1)?.[1]).toContain('Подписки 4–4 из 4');
    }
    await handleBankProposalCallback(request('series_choose', saved, count));
    expect(database.expenses.findByGroupId(1)).toEqual(beforeExpenses);
    expect(database.bankProposals.find(saved.id, 1)).toMatchObject({
      relation_state: 'same',
      payload: { seriesKey: `known-${count}`, purposeQuestion: false },
    });
    const selected = database.bankProposals
      .confirmedSeries(1)
      .find((value) => value.key === `known-${count}`);
    expect(selected).toMatchObject({ expectedAmount: 32, anchorDay: 3, intervalMonths: 1 });
    expect(seriesSnapshot().filter((value) => value.series_key !== `known-${count}`)).toEqual(
      beforeSeries.filter((value) => value.series_key !== `known-${count}`),
    );
    expect(database.bankProposals.paymentFeedback(1)).toHaveLength(1);
  });
test('an existing learned series is confirmed with its real key and calendar', async () => {
  for (const [id, date, amount] of [
    [1, '2026-01-03', 24],
    [2, '2026-01-17', 49],
    [3, '2026-02-03', 24],
    [4, '2026-02-17', 49],
    [5, '2026-03-03', 24],
    [6, '2026-03-17', 49],
    [7, '2026-03-24', 35],
  ] as const)
    charge(id, date, amount);
  const saved = await recorded(7);
  const option = saved.payload.relatedSeriesOptions?.[1];
  assert(option);
  expect(seriesSnapshot()).toHaveLength(0);
  await handleBankProposalCallback(request('series_choose', saved, 2));
  expect(database.bankProposals.confirmedSeries(1)).toEqual([
    expect.objectContaining({
      key: option.key,
      anchorDay: 17,
      intervalMonths: 1,
      expectedAmount: 49,
      lastTransactionDate: '2026-03-17',
    }),
  ]);
  expect(database.expenses.findByGroupId(1)).toHaveLength(1);
});
test('a forged pre-Record relationship callback never records or teaches a series', async () => {
  knownSeries(2);
  const pending = prepare();
  const before = seriesSnapshot();
  await handleBankProposalCallback(request('series_choose', pending, 2));
  expect(database.expenses.findByGroupId(1)).toHaveLength(0);
  expect(database.bankProposals.paymentFeedback(1)).toEqual([]);
  expect(seriesSnapshot()).toEqual(before);
});
for (const kind of [
  'index',
  'revision',
  'message',
  'topic',
  'group',
  'source',
  'foreign_link',
  'editing',
  'series',
] as const)
  test(`rejects forged or stale series choice without partial writes: ${kind}`, async () => {
    knownSeries(2);
    const saved = await recorded();
    const callback = request('series_choose', saved, 2);
    if (kind === 'index') callback.params[3] = '99';
    if (kind === 'revision') callback.params[2] = String(saved.revision - 1);
    if (kind === 'message') callback.messageId = 901;
    if (kind === 'topic') callback.threadId = 8;
    if (kind === 'group') callback.chatId = -1002;
    if (kind === 'source') raw.exec('UPDATE bank_transactions SET amount=33 WHERE id=1');
    if (kind === 'foreign_link')
      raw.exec(`INSERT INTO expenses(id,group_id,user_id,date,category,comment,amount,currency,eur_amount)
      VALUES(999,2,2,'2026-03-03','Other','synthetic',32,'USD',30);
      UPDATE bank_transactions SET matched_expense_id=999 WHERE id=1;`);
    if (kind === 'editing') raw.exec('UPDATE bank_transactions SET edit_in_progress=1 WHERE id=1');
    if (kind === 'series')
      raw.exec(`UPDATE bank_subscription_series
      SET payload_json=json_set(payload_json,'$.expectedAmount',44) WHERE series_key='known-2'`);
    const before = seriesSnapshot();
    const expenses = database.expenses.findByGroupId(1);
    await handleBankProposalCallback(callback);
    expect(seriesSnapshot()).toEqual(before);
    expect(database.bankProposals.paymentFeedback(1)).toEqual([]);
    expect(database.expenses.findByGroupId(1)).toEqual(expenses);
    expect(database.bankProposals.find(saved.id, 1)?.relation_state).toBe('pending');
  });
test('a feedback failure rolls back the chosen series and relationship together', async () => {
  knownSeries(2);
  const saved = await recorded();
  const before = seriesSnapshot();
  const expenses = database.expenses.findByGroupId(1);
  raw.exec(`CREATE TRIGGER fail_series_feedback BEFORE INSERT ON bank_payment_feedback
    BEGIN SELECT RAISE(ABORT,'Synthetic feedback failure'); END;`);
  try {
    await expect(handleBankProposalCallback(request('series_choose', saved, 2))).rejects.toThrow(
      'Synthetic feedback failure',
    );
  } finally {
    raw.exec('DROP TRIGGER fail_series_feedback');
  }
  expect(seriesSnapshot()).toEqual(before);
  expect(database.bankProposals.paymentFeedback(1)).toEqual([]);
  expect(database.expenses.findByGroupId(1)).toEqual(expenses);
  expect(database.bankProposals.find(saved.id, 1)?.relation_state).toBe('pending');
});

test('confirming purpose before Record still leaves an ambiguous existing-series choice pending', async () => {
  knownSeries(2);
  raw.exec(
    "UPDATE bank_subscription_series SET payload_json=json_set(payload_json,'$.expectedAmount',32)",
  );
  const pending = prepare();
  await handleBankProposalCallback(request('purpose_sub', pending));
  const answered = database.bankProposals.find(pending.id, 1);
  assert(answered);
  expect(answered.payload.purposeQuestion).toBe(false);
  expect(answered.payload.kind).toBe('subscription');
  await handleBankProposalCallback(request('record', answered));
  const saved = database.bankProposals.find(pending.id, 1);
  assert(saved);
  expect(saved.relation_state).toBe('pending');
  await handleBankProposalCallback(request('series_choose', saved, 2));
  expect(database.bankProposals.find(saved.id, 1)?.relation_state).toBe('same');
  expect(database.expenses.findByGroupId(1)).toHaveLength(1);
});

function subscriptionAt(sourceId: number, month: string) {
  const group = database.groups.findById(1);
  assert(group);
  return readBankProposalAnalysis(group, month).subscriptions.find((value) =>
    value.transactionIds.includes(sourceId),
  );
}

test('Same for a unique off-cycle charge preserves its regular price and next scheduled renewal', async () => {
  knownSeries(1);
  raw.exec(`UPDATE bank_transactions SET date='2026-03-17',amount=15 WHERE id=1;
    UPDATE bank_subscription_series
    SET payload_json=json_set(payload_json,'$.lastTransactionDate','2026-03-03');`);
  const saved = await recorded();
  expect(saved.payload.kind).toBe('off_cycle');
  const expenses = database.expenses.findByGroupId(1);
  await handleBankProposalCallback(request('rel_same', saved));
  expect(database.bankProposals.confirmedSeries(1)[0]).toMatchObject({
    expectedAmount: 20,
    lastTransactionDate: '2026-03-03',
    anchorDay: 3,
  });
  expect(database.expenses.findByGroupId(1)).toEqual(expenses);
  charge(2, '2026-04-03', 20);
  setSystemTime(new Date('2026-04-04T12:00:00Z'));
  expect(subscriptionAt(2, '2026-04')).toMatchObject({ kind: 'subscription', expectedAmount: 20 });
});

test('Same for a planned price change explicitly updates the regular gross price', async () => {
  knownSeries(1);
  raw.exec('UPDATE bank_transactions SET amount=15 WHERE id=1');
  const saved = await recorded();
  expect(saved.payload.kind).toBe('amount_change');
  const expenses = database.expenses.findByGroupId(1);
  await handleBankProposalCallback(request('rel_same', saved));
  expect(database.bankProposals.confirmedSeries(1)[0]).toMatchObject({
    expectedAmount: 15,
    lastTransactionDate: '2026-03-03',
  });
  expect(database.expenses.findByGroupId(1)).toEqual(expenses);
});

function learnedCalendars() {
  let id = 0;
  for (const month of ['01', '02', '03']) {
    for (const [day, amount] of [
      ['03', 24],
      ['05', 49],
      ['17', 79],
    ] as const) {
      charge(++id, `2026-${month}-${day}`, amount);
    }
  }
  charge(10, '2026-04-04', 35);
  setSystemTime(new Date('2026-04-05T12:00:00Z'));
}
for (const optionNumber of [2, 3]) {
  test(`the selected learned calendar determines whether Same updates its price: option ${optionNumber}`, async () => {
    learnedCalendars();
    const saved = await recorded(10);
    expect(saved.payload.kind).toBe('off_cycle');
    const option = saved.payload.relatedSeriesOptions?.[optionNumber - 1];
    assert(option);
    expect(option.anchorDay).toBe(optionNumber === 2 ? 5 : 17);
    const expenses = database.expenses.findByGroupId(1);
    await handleBankProposalCallback(request('series_choose', saved, optionNumber));
    expect(database.bankProposals.confirmedSeries(1)).toMatchObject([
      {
        key: option.key,
        expectedAmount: optionNumber === 2 ? 35 : 79,
        lastTransactionDate: optionNumber === 2 ? '2026-04-04' : '2026-03-17',
      },
    ]);
    expect(database.expenses.findByGroupId(1)).toEqual(expenses);
    if (optionNumber === 3) {
      charge(11, '2026-04-17', 79);
      setSystemTime(new Date('2026-04-18T12:00:00Z'));
      expect(subscriptionAt(11, '2026-04')).toMatchObject({
        kind: 'subscription',
        expectedAmount: 79,
        seriesKey: option.key,
      });
    }
  });
}

test('the picker preserves the selected persisted series price for an off-cycle charge', async () => {
  knownSeries(2);
  raw.exec(`UPDATE bank_transactions SET date='2026-03-24',amount=15 WHERE id=1;
    UPDATE bank_subscription_series SET payload_json=json_set(payload_json,
      '$.lastTransactionDate','2026-03-03') WHERE series_key='known-1';
    UPDATE bank_subscription_series SET payload_json=json_set(payload_json,
      '$.anchorDay',17,'$.lastTransactionDate','2026-03-17',
      '$.sourceExternalId','verified-periodic-source') WHERE series_key='known-2';`);
  const saved = await recorded();
  expect(saved.payload.kind).toBe('off_cycle');
  const expenses = database.expenses.findByGroupId(1);
  await handleBankProposalCallback(request('series_choose', saved, 2));
  expect(
    database.bankProposals.confirmedSeries(1).find((value) => value.key === 'known-2'),
  ).toMatchObject({
    expectedAmount: 40,
    lastTransactionDate: '2026-03-17',
    anchorDay: 17,
    sourceExternalId: 'verified-periodic-source',
  });
  expect(database.expenses.findByGroupId(1)).toEqual(expenses);
  charge(2, '2026-04-17', 40);
  setSystemTime(new Date('2026-04-18T12:00:00Z'));
  expect(subscriptionAt(2, '2026-04')).toMatchObject({
    kind: 'subscription',
    expectedAmount: 40,
    seriesKey: 'known-2',
  });
});

for (const count of [1, 2]) {
  test(`planned Same uses intervening periodic bank observations with ${count} existing series`, async () => {
    knownSeries(count);
    raw.exec(`UPDATE bank_subscription_series
      SET payload_json=json_set(payload_json,'$.lastTransactionDate','2026-01-03');
      UPDATE bank_transactions SET amount=15 WHERE id=1;`);
    for (let seriesNumber = 1; seriesNumber <= count; seriesNumber++) {
      const id = seriesNumber + 1;
      const expenseId = 100 + id;
      charge(id, '2026-02-03', seriesNumber * 20);
      raw
        .query(`INSERT INTO expenses(id,group_id,user_id,date,category,comment,amount,currency,eur_amount)
        VALUES(?,1,1,'2026-02-03','Tools','Synthetic prior renewal',?,'USD',?)`)
        .run(expenseId, seriesNumber * 20, seriesNumber * 18);
      raw
        .query("UPDATE bank_transactions SET status='confirmed',matched_expense_id=? WHERE id=?")
        .run(expenseId, id);
    }
    const saved = await recorded();
    expect(saved.payload.kind).toBe('amount_change');
    const expenses = database.expenses.findByGroupId(1);
    await handleBankProposalCallback(
      count === 1 ? request('rel_same', saved) : request('series_choose', saved, 2),
    );
    expect(
      database.bankProposals.confirmedSeries(1).find((value) => value.key === `known-${count}`),
    ).toMatchObject({
      expectedAmount: 15,
      lastTransactionDate: '2026-03-03',
    });
    expect(database.expenses.findByGroupId(1)).toEqual(expenses);
  });
}

test('a unique Same rejects changed calendar evidence after the displayed card', async () => {
  knownSeries(1);
  const saved = await recorded();
  const expenses = database.expenses.findByGroupId(1);
  raw.exec(
    "UPDATE bank_subscription_series SET payload_json=json_set(payload_json,'$.expectedAmount',44)",
  );
  const before = seriesSnapshot();
  await handleBankProposalCallback(request('rel_same', saved));
  expect(seriesSnapshot()).toEqual(before);
  expect(database.bankProposals.find(saved.id, 1)?.relation_state).toBe('pending');
  expect(database.bankProposals.paymentFeedback(1)).toEqual([]);
  expect(database.expenses.findByGroupId(1)).toEqual(expenses);
});

test('runtime feedback uses the same local day as the group analysis cutoff', () => {
  setSystemTime(new Date('2026-03-04T02:00:00Z'));
  charge(1, '2026-03-03', 20);
  raw.exec("INSERT INTO bank_proposal_settings(group_id,timezone) VALUES(1,'America/Los_Angeles')");
  raw
    .query(
      'INSERT INTO bank_payment_feedback(group_id,connection_id,external_id,payload_json) VALUES(1,1,?,?)',
    )
    .run(
      'synthetic-1',
      JSON.stringify({
        connectionId: 1,
        accountId: 'card-a',
        merchantKey: 'example software',
        currency: 'USD',
        externalId: 'synthetic-1',
        sourceDate: '2026-03-03',
        observedAt: '2026-03-04T02:00:00Z',
        purpose: 'manual',
      }),
    );
  const group = database.groups.findById(1);
  assert(group);
  expect(readBankProposalAnalysis(group, '2026-03').subscriptions).toMatchObject([
    { kind: 'manual_payment', transactionIds: [1] },
  ]);
});
