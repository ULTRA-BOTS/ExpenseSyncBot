// Private baseline import has a read-only preview and preserves existing expense links.
import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { createHash } from 'node:crypto';
import type { BankTransaction, OwnAccountTransfer } from '../../database/types';
import { createTestDb } from '../../test-utils/db';
import { createMockLogger } from '../../test-utils/mocks/logger';
import { bootstrapBankProposals } from './proposal-bootstrap';
import { bankOriginalAmount } from './subscription-data';

const log = createMockLogger();
mock.module('../../utils/logger', () => ({ createLogger: () => log, logger: log }));

let db: Database;
beforeEach(() => {
  log.warn.mockClear();
  log.error.mockClear();
  log.fatal.mockClear();
  db = createTestDb();
  db.exec(`INSERT INTO groups(id,telegram_group_id)VALUES(1,-1001),(2,-1002);
    INSERT INTO users(id,telegram_id,group_id)VALUES(1,11,1);
    INSERT INTO bank_connections(id,group_id,bank_name,display_name)VALUES(1,1,'test','Test');
    INSERT INTO bank_accounts(connection_id,account_id,title,currency,balance)VALUES(1,'card','Card','USD',100);`);
});
afterEach(() => {
  db.close();
  expect(log.warn).not.toHaveBeenCalled();
  expect(log.error).not.toHaveBeenCalled();
  expect(log.fatal).not.toHaveBeenCalled();
});
function input() {
  return {
    version: 1,
    groupId: 1,
    telegramGroupId: -1001,
    sourceConnectionId: 1,
    observedAt: '2026-11-30T12:00:00Z',
    historyFrom: '2026-09-01',
    transactions: [
      {
        id: 999,
        connection_id: 1,
        external_id: 'synthetic',
        account_id: 'card',
        date: '2026-11-03',
        amount: 20,
        currency: 'USD',
        sign_type: 'debit',
        raw_data: '{"hold":false}',
        matched_expense_id: 999,
        status: 'confirmed',
      },
    ],
    confirmedSeries: [],
    reconciliationHints: [],
    rates: [],
  };
}
test('dry-run produces counts without creating history, settings or expenses', () => {
  expect(bootstrapBankProposals(db, input())).toMatchObject({
    mode: 'dry-run',
    newTransactions: 1,
    notificationsEnabled: false,
  });
  for (const table of ['bank_transactions', 'bank_proposal_settings', 'expenses']) {
    expect(db.query<{ n: number }, []>(`SELECT COUNT(*) AS n FROM ${table}`).get()?.n).toBe(0);
  }
});
test('apply imports only historical evidence and ignores supplied accounting claims and IDs', () => {
  bootstrapBankProposals(db, input(), true);
  expect(
    db.query('SELECT id,status,booking_origin,matched_expense_id FROM bank_transactions').get(),
  ).toEqual({ id: 1, status: 'pending', booking_origin: 'historical', matched_expense_id: null });
  expect(db.query('SELECT COUNT(*) AS n FROM expenses').get()).toEqual({ n: 0 });
});
test('scope mismatch and foreign expense references fail before any mutation', () => {
  expect(() => bootstrapBankProposals(db, { ...input(), telegramGroupId: -1002 }, true)).toThrow(
    'target group',
  );
  expect(() =>
    bootstrapBankProposals(
      db,
      {
        ...input(),
        reconciliationHints: [
          {
            connectionId: 1,
            externalId: 'synthetic',
            possibleExpenseIds: [999],
            evidenceAt: '2026-11-30',
            source: 'audit',
          },
        ],
      },
      true,
    ),
  ).toThrow('outside its group');
  expect(db.query('SELECT COUNT(*) AS n FROM bank_transactions').get()).toEqual({ n: 0 });
});
test('reviewed metadata preserves a recorded expense and bank identity', () => {
  db.exec(`INSERT INTO expenses(id,group_id,user_id,date,category,comment,amount,currency,eur_amount)
    VALUES(1,1,1,'2026-11-03','Tools','Existing',20,'USD',18);
    INSERT INTO bank_transactions(id,connection_id,external_id,account_id,date,amount,currency,raw_data,status,matched_expense_id)
    VALUES(8,1,'synthetic','card','2026-11-03',20,'USD','{}','confirmed',1);`);
  bootstrapBankProposals(db, input(), true);
  expect(
    db.query('SELECT id,status,matched_expense_id,raw_data FROM bank_transactions').get(),
  ).toEqual({ id: 8, status: 'confirmed', matched_expense_id: 1, raw_data: '{"hold":false}' });
});

test('owner-confirmed manual payment feedback is scoped, previewed and imported without changing expenses', () => {
  const base = input();
  const reviewed = {
    ...base,
    transactions: base.transactions.map((tx) => ({ ...tx, merchant: 'Mobile Topup' })),
    paymentFeedback: [
      {
        connectionId: 1,
        accountId: 'card',
        merchantKey: 'mobile topup',
        currency: 'USD',
        externalId: 'synthetic',
        sourceDate: '2026-11-03',
        observedAt: '2026-11-29T12:00:00Z',
        purpose: 'manual',
      },
    ],
  };
  expect(bootstrapBankProposals(db, reviewed)).toMatchObject({
    paymentFeedback: 1,
    notificationsEnabled: false,
  });
  expect(db.query('SELECT COUNT(*) AS n FROM bank_payment_feedback').get()).toEqual({ n: 0 });
  expect(() =>
    bootstrapBankProposals(
      db,
      {
        ...reviewed,
        paymentFeedback: reviewed.paymentFeedback.map((a) => ({ ...a, accountId: 'foreign' })),
      },
      true,
    ),
  ).toThrow('feedback source');
  bootstrapBankProposals(db, reviewed, true);
  expect(db.query('SELECT COUNT(*) AS n FROM bank_payment_feedback').get()).toEqual({ n: 1 });
  expect(db.query('SELECT COUNT(*) AS n FROM expenses').get()).toEqual({ n: 0 });
});

test('older feedback with a different timezone offset cannot replace a newer decision', () => {
  const base = input();
  const reviewed = {
    ...base,
    transactions: base.transactions.map((tx) => ({ ...tx, merchant: 'Mobile Topup' })),
  };
  const answer = {
    connectionId: 1,
    accountId: 'card',
    merchantKey: 'mobile topup',
    currency: 'USD',
    externalId: 'synthetic',
    sourceDate: '2026-11-03',
    observedAt: '2026-11-29T12:00:00Z',
    purpose: 'subscription',
  };
  bootstrapBankProposals(db, { ...reviewed, paymentFeedback: [answer] }, true);
  bootstrapBankProposals(
    db,
    {
      ...reviewed,
      paymentFeedback: [{ ...answer, observedAt: '2026-11-29T13:00:00+02:00', purpose: 'manual' }],
    },
    true,
  );
  expect(
    db
      .query("SELECT json_extract(payload_json,'$.purpose') AS purpose FROM bank_payment_feedback")
      .get(),
  ).toEqual({ purpose: 'subscription' });
});

test.each([
  { amount: null, currency: 'EUR' },
  { amount: 17, currency: null },
])('fills a linked transaction invoice as one coherent pair: %j', (partial) => {
  db.exec(`INSERT INTO expenses(id,group_id,user_id,date,category,comment,amount,currency,eur_amount)
    VALUES(1,1,1,'2026-11-03','Tools','Existing',20,'USD',18);`);
  db.query(`INSERT INTO bank_transactions(id,connection_id,external_id,account_id,date,amount,currency,
    raw_data,status,matched_expense_id,invoice_amount,invoice_currency)
    VALUES(8,1,'synthetic','card','2026-11-03',20,'USD',?,'confirmed',1,?,?)`).run(
    '{"invoice_sum":3000,"invoice_currency":"RSD"}',
    partial.amount,
    partial.currency,
  );
  const originalExpense = db.query('SELECT * FROM expenses').get();
  const reviewed = input();
  bootstrapBankProposals(
    db,
    {
      ...reviewed,
      transactions: reviewed.transactions.map((tx) => ({
        ...tx,
        invoice_amount: 3000,
        invoice_currency: 'RSD',
      })),
    },
    true,
  );
  expect(
    db
      .query('SELECT invoice_amount,invoice_currency,matched_expense_id FROM bank_transactions')
      .get(),
  ).toEqual({ invoice_amount: 3000, invoice_currency: 'RSD', matched_expense_id: 1 });
  expect(db.query('SELECT * FROM expenses').get()).toEqual(originalExpense);
});

test('bootstrap subscription confirmations compare instants and normalize new timestamps', () => {
  const seed = {
    key: 'reviewed-series',
    connectionId: 1,
    accountId: 'card',
    merchantKey: 'example',
    currency: 'USD',
    expectedAmount: 20,
    anchorDay: 3,
    intervalMonths: 1,
    confirmedAt: '2026-11-29T12:00:00Z',
    lastTransactionDate: '2026-11-03',
    sourceExternalId: 'synthetic',
    provenance: { source: 'synthetic review', reviewedAt: '2026-11-29T12:00:00Z' },
  };
  bootstrapBankProposals(db, { ...input(), confirmedSeries: [seed] }, true);
  bootstrapBankProposals(
    db,
    {
      ...input(),
      confirmedSeries: [{ ...seed, expectedAmount: 5, confirmedAt: '2026-11-29T13:00:00+02:00' }],
    },
    true,
  );
  expect(
    db
      .query(
        "SELECT json_extract(payload_json,'$.expectedAmount') AS amount FROM bank_subscription_series",
      )
      .get(),
  ).toEqual({ amount: 20 });
  bootstrapBankProposals(
    db,
    {
      ...input(),
      confirmedSeries: [{ ...seed, expectedAmount: 30, confirmedAt: '2026-11-29T15:00:00+02:00' }],
    },
    true,
  );
  expect(
    db
      .query(`SELECT json_extract(payload_json,'$.expectedAmount') AS amount,
    json_extract(payload_json,'$.confirmedAt') AS confirmed FROM bank_subscription_series`)
      .get(),
  ).toEqual({ amount: 30, confirmed: '2026-11-29T13:00:00.000Z' });
});

test('older offset hints cannot replace a newer reconciliation decision', () => {
  const hint = {
    connectionId: 1,
    externalId: 'synthetic',
    possibleExpenseIds: [],
    evidenceAt: '2026-11-29T12:00:00Z',
    source: 'newer review',
  };
  bootstrapBankProposals(db, { ...input(), reconciliationHints: [hint] }, true);
  bootstrapBankProposals(
    db,
    {
      ...input(),
      reconciliationHints: [
        {
          ...hint,
          evidenceAt: '2026-11-29T13:00:00+02:00',
          source: 'older review',
          resolution: 'new',
        },
      ],
    },
    true,
  );
  expect(db.query('SELECT source,resolution FROM bank_reconciliation_hints').get()).toEqual({
    source: 'newer review',
    resolution: null,
  });
  bootstrapBankProposals(
    db,
    {
      ...input(),
      reconciliationHints: [
        {
          ...hint,
          evidenceAt: '2026-11-29T15:00:00+02:00',
          source: 'latest review',
          resolution: 'new',
        },
      ],
    },
    true,
  );
  expect(
    db.query('SELECT evidence_at,source,resolution FROM bank_reconciliation_hints').get(),
  ).toEqual({
    evidence_at: '2026-11-29T13:00:00.000Z',
    source: 'latest review',
    resolution: 'new',
  });
});

function seedLinkedSource(link: 'expense' | 'receipt'): void {
  db.exec(`INSERT INTO expenses(id,group_id,user_id,date,category,comment,amount,currency,eur_amount)
    VALUES(1,1,1,'2026-11-03','Tools','Existing',20,'USD',18);
    INSERT INTO receipts(id,group_id,total_amount,currency,date)
    VALUES(1,1,20,'USD','2026-11-03');
    INSERT INTO bank_accounts(connection_id,account_id,title,currency,balance)
    VALUES(1,'other-card','Other card','USD',100);`);
  db.query(`INSERT INTO bank_transactions(id,connection_id,external_id,account_id,date,amount,currency,
    raw_data,status,matched_expense_id,matched_receipt_id)
    VALUES(8,1,'synthetic','card','2026-11-03',20,'USD','{}','confirmed',?,?)`).run(
    link === 'expense' ? 1 : null,
    link === 'receipt' ? 1 : null,
  );
}

function inputWithNewSource() {
  const reviewed = input();
  return {
    ...reviewed,
    transactions: [
      ...reviewed.transactions.map((tx) => ({ ...tx, external_id: 'new-before-conflict' })),
      ...reviewed.transactions,
    ],
  };
}

function snapshotHash(database: Database): string {
  return createHash('sha256').update(database.serialize()).digest('hex');
}

function expectPreviewAndApplyBlocked(reviewed: unknown, message: string): void {
  const original = snapshotHash(db);
  const preview = Database.deserialize(db.serialize(), { readonly: true, strict: true });
  try {
    preview.exec('PRAGMA query_only=ON');
    expect(() => bootstrapBankProposals(preview, reviewed)).toThrow(message);
    expect(preview.inTransaction).toBe(false);
    expect(snapshotHash(preview)).toBe(original);
  } finally {
    preview.close();
  }
  expect(() => bootstrapBankProposals(db, reviewed, true)).toThrow(message);
  expect(db.inTransaction).toBe(false);
  expect(snapshotHash(db)).toBe(original);
}

const linkedConflicts = [
  { field: 'amount', change: { amount: 21 } },
  { field: 'currency', change: { currency: 'EUR' } },
  { field: 'date', change: { date: '2026-11-04' } },
  { field: 'account identity', change: { account_id: 'other-card' } },
  { field: 'sign', change: { sign_type: 'credit' } },
];

for (const link of ['expense', 'receipt'] as const) {
  test.each(linkedConflicts)(`preview and apply reject ${link}-linked $field conflicts`, ({
    change,
  }) => {
    seedLinkedSource(link);
    const reviewed = inputWithNewSource();
    expectPreviewAndApplyBlocked(
      {
        ...reviewed,
        transactions: reviewed.transactions.map((tx) =>
          tx.external_id === 'synthetic' ? { ...tx, ...change } : tx,
        ),
      },
      'Reviewed bank evidence conflicts with an existing transaction',
    );
  });
}

test('matching linked sources have a read-only preview without metadata or accounting changes', () => {
  seedLinkedSource('receipt');
  const original = snapshotHash(db);
  const preview = Database.deserialize(db.serialize(), { readonly: true, strict: true });
  try {
    preview.exec('PRAGMA query_only=ON');
    expect(bootstrapBankProposals(preview, inputWithNewSource())).toMatchObject({
      mode: 'dry-run',
      transactions: 2,
      newTransactions: 1,
      notificationsEnabled: false,
    });
    expect(preview.inTransaction).toBe(false);
    expect(snapshotHash(preview)).toBe(original);
  } finally {
    preview.close();
  }
  expect(snapshotHash(db)).toBe(original);
});

test('apply checks every linked source before the first evidence write', () => {
  seedLinkedSource('expense');
  db.exec(`CREATE TRIGGER reject_early_import BEFORE INSERT ON bank_transactions
    WHEN NEW.external_id='new-before-conflict'
    BEGIN SELECT RAISE(ABORT,'Unexpected write before validation'); END;`);
  const reviewed = inputWithNewSource();
  expectPreviewAndApplyBlocked(
    {
      ...reviewed,
      transactions: reviewed.transactions.map((tx) =>
        tx.external_id === 'synthetic' ? { ...tx, amount: 21 } : tx,
      ),
    },
    'Reviewed bank evidence conflicts with an existing transaction',
  );
});

test('apply revalidates a linked source changed after a successful preview', () => {
  seedLinkedSource('expense');
  const reviewed = inputWithNewSource();
  expect(bootstrapBankProposals(db, reviewed).newTransactions).toBe(1);
  db.exec("UPDATE bank_transactions SET date='2026-11-04' WHERE id=8");
  const changedSnapshot = snapshotHash(db);
  expect(() => bootstrapBankProposals(db, reviewed, true)).toThrow(
    'Reviewed bank evidence conflicts with an existing transaction',
  );
  expect(snapshotHash(db)).toBe(changedSnapshot);
  expect(db.inTransaction).toBe(false);
});

test('an import-time linked-source change rolls back every earlier write', () => {
  seedLinkedSource('expense');
  db.exec(`CREATE TRIGGER change_later_source AFTER INSERT ON bank_transactions
    WHEN NEW.external_id='new-before-conflict'
    BEGIN UPDATE bank_transactions SET amount=21 WHERE id=8; END;`);
  const reviewed = inputWithNewSource();
  expect(bootstrapBankProposals(db, reviewed).newTransactions).toBe(1);
  const original = snapshotHash(db);
  expect(() => bootstrapBankProposals(db, reviewed, true)).toThrow(
    'Reviewed bank evidence conflicts with an existing transaction',
  );
  expect(snapshotHash(db)).toBe(original);
  expect(db.inTransaction).toBe(false);
});

const enabledNotificationPaths = [
  {
    name: 'proposals',
    enable: 'INSERT INTO bank_proposal_settings(group_id,enabled)VALUES(1,1)',
    error: 'Disable bank proposals before importing a reviewed baseline',
  },
  {
    name: 'legacy bank cards',
    enable: 'UPDATE groups SET bank_cards_enabled=1 WHERE id=1',
    error: 'Disable legacy bank cards before importing a reviewed baseline',
  },
];

test.each(
  enabledNotificationPaths,
)('$name block preview and apply without changing their settings', ({ enable, error }) => {
  db.exec(enable);
  expectPreviewAndApplyBlocked(input(), error);
});

test.each(enabledNotificationPaths)('apply rechecks $name enabled after preview', ({
  enable,
  error,
}) => {
  const reviewed = input();
  expect(bootstrapBankProposals(db, reviewed).newTransactions).toBe(1);
  db.exec(enable);
  const original = snapshotHash(db);
  expect(() => bootstrapBankProposals(db, reviewed, true)).toThrow(error);
  expect(snapshotHash(db)).toBe(original);
  expect(db.inTransaction).toBe(false);
});

test.each([
  { notify: true, notice_eligible: false },
  { notify: false, notice_eligible: true },
  { notify: 1, notice_eligible: 0 },
  { notify: false, notice_eligible: 'true' },
])('historical transfer metadata cannot arm legacy notices: %j', (flags) => {
  const reviewed = input();
  expectPreviewAndApplyBlocked(
    {
      ...reviewed,
      transactions: reviewed.transactions.map((tx) => ({
        ...tx,
        raw_data: JSON.stringify({ own_transfer: { kind: 'currency_exchange' }, ...flags }),
      })),
    },
    'Historical bootstrap cannot enable own-transfer notices',
  );
});

test('explicitly silent canonical transfer metadata is accepted without being rewritten', () => {
  const silent = transferInput();
  const rawData = silent.transactions[0]?.raw_data;
  expect(bootstrapBankProposals(db, silent).newTransactions).toBe(1);
  bootstrapBankProposals(db, silent, true);
  expect(db.query('SELECT raw_data,booking_origin,status FROM bank_transactions').get()).toEqual({
    raw_data: rawData,
    booking_origin: 'historical',
    status: 'skipped',
  });
  expect(db.query('SELECT bank_cards_enabled FROM groups WHERE id=1').get()).toEqual({
    bank_cards_enabled: 0,
  });
  expect(db.query('SELECT COUNT(*) AS n FROM bank_proposal_settings').get()).toEqual({ n: 0 });
});

function seedUnlinkedSource(sign: 'debit' | 'credit'): void {
  db.exec(`INSERT INTO bank_accounts(connection_id,account_id,title,currency,balance)
    VALUES(1,'other-card','Other card','USD',100);`);
  db.query(`INSERT INTO bank_transactions(id,connection_id,external_id,account_id,date,amount,currency,
    sign_type,raw_data,status,booking_origin,booked_at)
    VALUES(8,1,'synthetic','card','2026-11-03',20,'USD',?,'{}',?,'live','2026-11-29T12:00:00Z')`).run(
    sign,
    sign === 'credit' ? 'skipped_reversal' : 'pending',
  );
}

test.each(linkedConflicts)('archive evidence cannot replace unlinked source $field', ({
  change,
}) => {
  seedUnlinkedSource('debit');
  const reviewed = inputWithNewSource();
  expectPreviewAndApplyBlocked(
    {
      ...reviewed,
      transactions: reviewed.transactions.map((tx) =>
        tx.external_id === 'synthetic' ? { ...tx, ...change } : tx,
      ),
    },
    'Reviewed bank evidence conflicts with an existing transaction',
  );
});

test('a corrected credit is a preview conflict for an older debit archive', () => {
  seedUnlinkedSource('credit');
  expectPreviewAndApplyBlocked(
    inputWithNewSource(),
    'Reviewed bank evidence conflicts with an existing transaction',
  );
});

test('matching unlinked evidence can enrich a missing invoice pair without replacing live facts', () => {
  seedUnlinkedSource('debit');
  const reviewed = input();
  const enriched = {
    ...reviewed,
    transactions: reviewed.transactions.map((tx) => ({
      ...tx,
      invoice_amount: 3000,
      invoice_currency: 'RSD',
    })),
  };
  expect(bootstrapBankProposals(db, enriched).newTransactions).toBe(0);
  bootstrapBankProposals(db, enriched, true);
  expect(
    db
      .query(`SELECT id,amount,currency,date,account_id,sign_type,booking_origin,
      invoice_amount,invoice_currency FROM bank_transactions`)
      .get(),
  ).toEqual({
    id: 8,
    amount: 20,
    currency: 'USD',
    date: '2026-11-03',
    account_id: 'card',
    sign_type: 'debit',
    booking_origin: 'live',
    invoice_amount: 3000,
    invoice_currency: 'RSD',
  });
});

test.each([
  { invoice_amount: 21, invoice_currency: 'EUR' },
  { invoice_amount: 20, invoice_currency: 'USD' },
])('an archive cannot contradict an existing complete invoice pair: %j', (invoice) => {
  seedUnlinkedSource('debit');
  db.exec("UPDATE bank_transactions SET invoice_amount=20,invoice_currency='EUR' WHERE id=8");
  const reviewed = input();
  expectPreviewAndApplyBlocked(
    {
      ...reviewed,
      transactions: reviewed.transactions.map((tx) => ({ ...tx, ...invoice })),
    },
    'Reviewed bank evidence conflicts with an existing transaction',
  );
});

test.each([
  { invoice_amount: null, invoice_currency: null },
  { invoice_amount: 99, invoice_currency: null },
  { invoice_amount: null, invoice_currency: 'RSD' },
])('an incomplete archive pair preserves the complete runtime invoice: %j', (invoice) => {
  seedUnlinkedSource('debit');
  db.exec("UPDATE bank_transactions SET invoice_amount=20,invoice_currency='EUR' WHERE id=8");
  const reviewed = input();
  const enrichment = {
    ...reviewed,
    transactions: reviewed.transactions.map((tx) => ({ ...tx, ...invoice })),
  };
  expect(bootstrapBankProposals(db, enrichment).newTransactions).toBe(0);
  bootstrapBankProposals(db, enrichment, true);
  expect(
    db.query('SELECT invoice_amount,invoice_currency FROM bank_transactions WHERE id=8').get(),
  ).toEqual({ invoice_amount: 20, invoice_currency: 'EUR' });
});

test('feedback validates the retained runtime invoice currency before importing', () => {
  seedUnlinkedSource('debit');
  db.exec("UPDATE bank_transactions SET invoice_amount=20,invoice_currency='EUR' WHERE id=8");
  const reviewed = input();
  expectPreviewAndApplyBlocked(
    {
      ...reviewed,
      transactions: reviewed.transactions.map((tx) => ({ ...tx, merchant: 'Mobile Topup' })),
      paymentFeedback: [
        {
          connectionId: 1,
          accountId: 'card',
          merchantKey: 'mobile topup',
          currency: 'USD',
          externalId: 'synthetic',
          sourceDate: '2026-11-03',
          observedAt: '2026-11-29T12:00:00Z',
          purpose: 'manual',
        },
      ],
    },
    'Bootstrap payment feedback source is invalid',
  );
});

function transferInput() {
  db.exec(`INSERT OR IGNORE INTO bank_accounts(connection_id,account_id,title,currency,balance)
    VALUES(1,'other-card','Other card','USD',100);`);
  const transfer = {
    date: '2026-11-03',
    kind: 'transfer' as const,
    from: {
      accountId: 'card',
      externalId: 'debit-source',
      title: 'Card',
      amount: 20,
      currency: 'USD',
    },
    to: {
      accountId: 'other-card',
      externalId: 'credit-source',
      title: 'Other card',
      amount: 20,
      currency: 'USD',
    },
  };
  const rawData = JSON.stringify({ own_transfer: transfer, notify: false, notice_eligible: false });
  return {
    ...input(),
    transactions: [
      {
        connection_id: 1,
        external_id: transfer.from.externalId,
        account_id: transfer.from.accountId,
        date: '2026-11-03',
        amount: 20,
        currency: 'USD',
        sign_type: 'debit' as const,
        raw_data: rawData,
      },
    ],
  };
}

test('canonical historical transfers use the runtime skipped path and retire only the safe credit leg', () => {
  const reviewed = transferInput();
  db.exec(`INSERT INTO bank_transactions(connection_id,external_id,account_id,date,amount,currency,sign_type,raw_data,status)
    VALUES(1,'credit-source','other-card','2026-11-03',20,'USD','credit','{}','skipped_reversal');`);
  const before = db.query('SELECT * FROM bank_transactions').all();
  expect(bootstrapBankProposals(db, reviewed)).toMatchObject({
    mode: 'dry-run',
    newTransactions: 1,
  });
  expect(db.query('SELECT * FROM bank_transactions').all()).toEqual(before);
  bootstrapBankProposals(db, reviewed, true);
  expect(
    db
      .query('SELECT external_id,status,booking_origin,matched_expense_id FROM bank_transactions')
      .all(),
  ).toEqual([
    {
      external_id: 'debit-source',
      status: 'skipped',
      booking_origin: 'historical',
      matched_expense_id: null,
    },
  ]);
  const first = db
    .query('SELECT id,external_id,status,amount,currency FROM bank_transactions')
    .all();
  bootstrapBankProposals(db, reviewed, true);
  expect(
    db.query('SELECT id,external_id,status,amount,currency FROM bank_transactions').all(),
  ).toEqual(first);
  expect(db.query('SELECT COUNT(*) AS n FROM expenses').get()).toEqual({ n: 0 });
  expect(
    db
      .query(`SELECT json_extract(raw_data,'$.notify') AS notify,
    json_extract(raw_data,'$.notice_eligible') AS eligible FROM bank_transactions`)
      .get(),
  ).toEqual({ notify: 0, eligible: 0 });
});

test('a canonical transfer leaves a previously recorded credit leg and expense unchanged', () => {
  const reviewed = transferInput();
  db.exec(`INSERT INTO expenses(id,group_id,user_id,date,category,comment,amount,currency,eur_amount)
    VALUES(1,1,1,'2026-11-03','Transfer','Synthetic preserved decision',20,'USD',18);
    INSERT INTO bank_transactions(connection_id,external_id,account_id,date,amount,currency,sign_type,raw_data,status,matched_expense_id)
    VALUES(1,'credit-source','other-card','2026-11-03',20,'USD','credit','{}','confirmed',1);`);
  const expense = db.query('SELECT * FROM expenses').get();
  const credit = db
    .query("SELECT * FROM bank_transactions WHERE external_id='credit-source'")
    .get();
  bootstrapBankProposals(db, reviewed, true);
  expect(db.query('SELECT * FROM expenses').get()).toEqual(expense);
  expect(
    db.query("SELECT * FROM bank_transactions WHERE external_id='credit-source'").get(),
  ).toEqual(credit);
  expect(
    db.query("SELECT status FROM bank_transactions WHERE external_id='debit-source'").get(),
  ).toEqual({ status: 'skipped' });
});

test.each([
  'foreign_target',
  'mismatched_debit',
  'same_account',
  'duplicate_ids',
] as const)('preview and apply reject a transfer with invalid source scope: %s', (kind) => {
  const reviewed = transferInput();
  const row = reviewed.transactions[0];
  if (!row) throw new Error('Missing synthetic transfer');
  const metadata: { own_transfer: OwnAccountTransfer; notify: false; notice_eligible: false } =
    JSON.parse(row.raw_data);
  if (kind === 'foreign_target') metadata.own_transfer.to.accountId = 'foreign';
  if (kind === 'mismatched_debit') metadata.own_transfer.from.amount = 99;
  if (kind === 'same_account') metadata.own_transfer.to.accountId = 'card';
  if (kind === 'duplicate_ids') metadata.own_transfer.to.externalId = 'debit-source';
  row.raw_data = JSON.stringify(metadata);
  expectPreviewAndApplyBlocked(reviewed, 'transfer source or account scope');
});
test('research-style boolean transfer metadata cannot be treated as a canonical transfer', () => {
  const reviewed = transferInput();
  const row = reviewed.transactions[0];
  if (!row) throw new Error('Missing synthetic transfer');
  row.raw_data = '{"own_transfer":true,"notify":false,"notice_eligible":false}';
  expectPreviewAndApplyBlocked(reviewed, 'Canonical historical transfer metadata');
});

test.each([
  { field: 'amount', value: 25 },
  { field: 'currency', value: 'EUR' },
  { field: 'date', value: '2026-11-02' },
])('a stale archive cannot delete corrected unlinked transfer credit: $field', ({
  field,
  value,
}) => {
  const reviewed = transferInput();
  db.exec(`INSERT INTO bank_transactions(connection_id,external_id,account_id,date,amount,currency,sign_type,raw_data,status)
    VALUES(1,'credit-source','other-card','2026-11-03',20,'USD','credit','{}','skipped_reversal');`);
  db.query(`UPDATE bank_transactions SET ${field}=? WHERE external_id='credit-source'`).run(value);
  expectPreviewAndApplyBlocked(reviewed, 'existing transfer credit');
});

function lateTbilisiTransfer() {
  const reviewed = transferInput();
  const row = reviewed.transactions[0];
  if (!row) throw new Error('Missing synthetic transfer');
  const metadata: { own_transfer: OwnAccountTransfer; notify: false; notice_eligible: false } =
    JSON.parse(row.raw_data);
  metadata.own_transfer.date = '2026-11-03T23:30:00.000Z';
  row.raw_data = JSON.stringify(metadata);
  row.date = '2026-11-04';
  db.exec("UPDATE bank_connections SET bank_name='tbc-ge' WHERE id=1");
  return reviewed;
}

test('TBC transfer dates use the runtime bank day while a legacy credit may retain its exact UTC projection', () => {
  const reviewed = lateTbilisiTransfer();
  db.exec(`INSERT INTO bank_transactions(connection_id,external_id,account_id,date,time,amount,currency,sign_type,raw_data,status)
    VALUES(1,'credit-source','other-card','2026-11-03','23:30',20,'USD','credit','{}','skipped_reversal');`);
  expect(bootstrapBankProposals(db, reviewed).newTransactions).toBe(1);
  bootstrapBankProposals(db, reviewed, true);
  expect(db.query('SELECT external_id,date,time,status FROM bank_transactions').all()).toEqual([
    { external_id: 'debit-source', date: '2026-11-04', time: null, status: 'skipped' },
  ]);
});

test('a TBC transfer cannot silently import its UTC day as the canonical transfer bank day', () => {
  const reviewed = lateTbilisiTransfer();
  const row = reviewed.transactions[0];
  if (!row) throw new Error('Missing synthetic transfer');
  row.date = '2026-11-03';
  expectPreviewAndApplyBlocked(reviewed, 'transfer calendar projection');
});

test('an import-time credit correction rolls back earlier evidence instead of deleting the correction', () => {
  const transfer = transferInput();
  const ordinary = input().transactions[0];
  if (!ordinary) throw new Error('Missing synthetic source');
  const reviewed = {
    ...transfer,
    transactions: [{ ...ordinary, external_id: 'earlier-source' }, ...transfer.transactions],
  };
  db.exec(`INSERT INTO bank_transactions(connection_id,external_id,account_id,date,amount,currency,sign_type,raw_data,status)
    VALUES(1,'credit-source','other-card','2026-11-03',20,'USD','credit','{}','skipped_reversal');
    CREATE TRIGGER correct_credit_during_import AFTER INSERT ON bank_transactions
    WHEN NEW.external_id='earlier-source'
    BEGIN UPDATE bank_transactions SET amount=25 WHERE external_id='credit-source'; END;`);
  const original = snapshotHash(db);
  expect(bootstrapBankProposals(db, reviewed).newTransactions).toBe(2);
  expect(() => bootstrapBankProposals(db, reviewed, true)).toThrow('existing transfer credit');
  expect(snapshotHash(db)).toBe(original);
});

test.each([
  'columns',
  'raw',
] as const)('complete raw invoice evidence rejects a contradictory %s archive pair', (level) => {
  seedUnlinkedSource('debit');
  db.exec(
    `UPDATE bank_transactions SET raw_data='{"hold":false,"invoice_sum":3000,"invoice_currency":"RSD"}' WHERE id=8`,
  );
  const reviewed = input();
  const rows = reviewed.transactions.map((tx) =>
    level === 'columns'
      ? { ...tx, invoice_amount: 99, invoice_currency: 'EUR' }
      : { ...tx, raw_data: '{"hold":false,"invoice_sum":99,"invoice_currency":"EUR"}' },
  );
  expectPreviewAndApplyBlocked(
    { ...reviewed, transactions: rows },
    'Reviewed bank evidence conflicts with an existing transaction',
  );
});

test('an incomplete archive preserves an existing complete raw invoice as one pair', () => {
  seedUnlinkedSource('debit');
  db.exec(
    `UPDATE bank_transactions SET raw_data='{"hold":false,"invoice_sum":3000,"invoice_currency":"RSD"}' WHERE id=8`,
  );
  const reviewed = input();
  bootstrapBankProposals(
    db,
    {
      ...reviewed,
      transactions: reviewed.transactions.map((tx) => ({
        ...tx,
        invoice_amount: 99,
        invoice_currency: null,
      })),
    },
    true,
  );
  const stored = db.query<BankTransaction, []>('SELECT * FROM bank_transactions WHERE id=8').get();
  if (!stored) throw new Error('Missing synthetic retained source');
  expect(bankOriginalAmount(stored)).toEqual({ amount: 3000, currency: 'RSD' });
});

test.each([
  false,
  true,
])('transfer counterpart identity is exclusive across the complete batch, reverse=%s', (reverse) => {
  const reviewed = transferInput();
  const row = {
    ...input().transactions[0],
    external_id: 'credit-source',
    account_id: 'other-card',
  };
  const transactions = [...reviewed.transactions, row];
  if (reverse) transactions.reverse();
  expectPreviewAndApplyBlocked({ ...reviewed, transactions }, 'transfer counterpart');
});

test.each([
  false,
  true,
])('two transfers cannot claim one credit identity, reverse=%s', (reverse) => {
  const reviewed = transferInput(),
    first = reviewed.transactions[0];
  if (!first) throw new Error('Missing synthetic transfer');
  const raw = JSON.parse(first.raw_data);
  raw.own_transfer.from.externalId = 'second-debit';
  const second = { ...first, external_id: 'second-debit', raw_data: JSON.stringify(raw) };
  const transactions = [first, second];
  if (reverse) transactions.reverse();
  expectPreviewAndApplyBlocked({ ...reviewed, transactions }, 'transfer counterpart');
});

test.each([
  '2026-02-30',
  '2026-02-31',
  '2026-04-31',
  '2026-13-01',
])('impossible source calendar %s fails preview and apply without mutation', (invalidDate) => {
  const reviewed = input();
  expectPreviewAndApplyBlocked(
    {
      ...reviewed,
      historyFrom: '2026-01-01',
      transactions: reviewed.transactions.map((tx) => ({ ...tx, date: invalidDate })),
    },
    'Bootstrap JSON does not match',
  );
});

test.each([
  {
    name: 'settlement fallback',
    previousRaw: '{}',
    invoice: { invoice_sum: 200, invoice_currency: 'USD' },
  },
  {
    name: 'supported raw invoice',
    previousRaw: '{"hold":false,"invoice_sum":20,"invoice_currency":"USD"}',
    invoice: { invoice_sum: 200, invoice_currency: 'USD' },
  },
  {
    name: 'supported currency change',
    previousRaw: '{}',
    invoice: { invoice_sum: 20, invoice_currency: 'EUR' },
  },
])('unsupported invoice metadata cannot hide a changed $name valuation', ({
  previousRaw,
  invoice,
}) => {
  seedUnlinkedSource('debit');
  db.query(
    'UPDATE bank_transactions SET invoice_amount=50000,invoice_currency=?,raw_data=? WHERE id=8',
  ).run('UZS', previousRaw);
  const before = db.query<BankTransaction, []>('SELECT * FROM bank_transactions WHERE id=8').get();
  if (!before) throw new Error('Missing synthetic source');
  expect(bankOriginalAmount(before)).toEqual({ amount: 20, currency: 'USD' });
  const reviewed = inputWithNewSource();
  expectPreviewAndApplyBlocked(
    {
      ...reviewed,
      transactions: reviewed.transactions.map((tx) =>
        tx.external_id === 'synthetic'
          ? {
              ...tx,
              invoice_amount: 50000,
              invoice_currency: 'UZS',
              raw_data: JSON.stringify({ hold: false, ...invoice }),
            }
          : tx,
      ),
    },
    'Reviewed bank evidence conflicts with an existing transaction',
  );
  expect(db.query('SELECT * FROM bank_transactions WHERE id=8').get()).toEqual(before);
});

test('unknown original invoice currency remains exact bank metadata while valuation uses known settlement', () => {
  const reviewed = input();
  const original = {
    ...reviewed,
    transactions: reviewed.transactions.map((tx) => ({
      ...tx,
      invoice_amount: 50000,
      invoice_currency: 'UZS',
      raw_data: '{"hold":false,"invoice_sum":50000,"invoice_currency":"UZS"}',
    })),
  };
  expect(bootstrapBankProposals(db, original)).toMatchObject({ newTransactions: 1 });
  bootstrapBankProposals(db, original, true);
  const stored = db.query<BankTransaction, []>('SELECT * FROM bank_transactions').get();
  if (!stored) throw new Error('Missing synthetic imported source');
  expect(stored).toMatchObject({
    invoice_amount: 50000,
    invoice_currency: 'UZS',
    amount: 20,
    currency: 'USD',
  });
  expect(bankOriginalAmount(stored)).toEqual({ amount: 20, currency: 'USD' });
  expect(bootstrapBankProposals(db, original, true)).toMatchObject({ newTransactions: 0 });
  expect(db.query('SELECT count(*) AS n FROM expenses').get()).toEqual({ n: 0 });
});

test('reapplying an identical canonical invoice snapshot preserves every stored source byte', () => {
  const reviewed = input();
  const raw = JSON.stringify({
    invoice_sum: 26,
    invoice_currency: 'EUR',
    hold: false,
    description: null,
    bank_note: 'synthetic',
  });
  const snapshot = {
    ...reviewed,
    transactions: reviewed.transactions.map((tx) => ({
      ...tx,
      invoice_amount: 26,
      invoice_currency: 'EUR',
      raw_data: raw,
    })),
  };
  expect(bootstrapBankProposals(db, snapshot, true)).toMatchObject({ newTransactions: 1 });
  const first = db.query('SELECT * FROM bank_transactions ORDER BY id').all();
  expect(bootstrapBankProposals(db, snapshot)).toMatchObject({ newTransactions: 0 });
  expect(db.query('SELECT * FROM bank_transactions ORDER BY id').all()).toEqual(first);
  expect(bootstrapBankProposals(db, snapshot, true)).toMatchObject({ newTransactions: 0 });
  expect(db.query('SELECT * FROM bank_transactions ORDER BY id').all()).toEqual(first);
  expect(db.query('SELECT count(*) AS n FROM expenses').get()).toEqual({ n: 0 });
});

test.each([
  'transfer',
  'currency_exchange',
] as const)('reapplying identical %s metadata preserves the complete stored transfer row', (kind) => {
  const reviewed = transferInput(),
    row = reviewed.transactions[0];
  if (!row) throw new Error('Missing synthetic transfer');
  const metadata = JSON.parse(row.raw_data);
  metadata.own_transfer.kind = kind;
  row.raw_data = JSON.stringify(metadata);
  bootstrapBankProposals(db, reviewed, true);
  const first = db.query('SELECT * FROM bank_transactions ORDER BY id').all();
  expect(bootstrapBankProposals(db, reviewed, true)).toMatchObject({ newTransactions: 0 });
  expect(db.query('SELECT * FROM bank_transactions ORDER BY id').all()).toEqual(first);
  expect(db.query('SELECT count(*) AS n FROM expenses').get()).toEqual({ n: 0 });
});

function linkedUnsupportedInvoice(link: 'expense' | 'receipt', raw: string): void {
  seedLinkedSource(link);
  db.query(
    'UPDATE bank_transactions SET invoice_amount=50000,invoice_currency=?,raw_data=? WHERE id=8',
  ).run('UZS', raw);
}
function unsupportedInvoiceInput(raw: string, newSource = false) {
  const reviewed = newSource ? inputWithNewSource() : input();
  return {
    ...reviewed,
    transactions: reviewed.transactions.map((tx) =>
      tx.external_id === 'synthetic'
        ? { ...tx, invoice_amount: 50000, invoice_currency: 'UZS', raw_data: raw }
        : tx,
    ),
  };
}
function expectReadOnlyExistingPreview(reviewed: unknown): void {
  const original = snapshotHash(db);
  const preview = Database.deserialize(db.serialize(), { readonly: true, strict: true });
  try {
    preview.exec('PRAGMA query_only=ON');
    expect(bootstrapBankProposals(preview, reviewed)).toMatchObject({ newTransactions: 0 });
    expect(snapshotHash(preview)).toBe(original);
  } finally {
    preview.close();
  }
}
test.each([
  { name: 'expense currency', link: 'expense', partial: { invoice_currency: 'EUR' } },
  { name: 'receipt currency', link: 'receipt', partial: { invoice_currency: 'EUR' } },
  { name: 'coincident settlement currency', link: 'expense', partial: { invoice_currency: 'USD' } },
  { name: 'amount without currency', link: 'expense', partial: { invoice_sum: 20 } },
] as const)('linked invoice projection never combines partial snapshots: $name', ({
  link,
  partial,
}) => {
  linkedUnsupportedInvoice(
    link,
    '{"hold":false,"invoice_sum":20,"invoice_currency":"UZS","bank_note":"retain"}',
  );
  const expenses = db.query('SELECT * FROM expenses ORDER BY id').all();
  const receipts = db.query('SELECT * FROM receipts ORDER BY id').all();
  const reviewed = unsupportedInvoiceInput(JSON.stringify({ hold: false, ...partial }));
  expectReadOnlyExistingPreview(reviewed);
  bootstrapBankProposals(db, reviewed, true);
  const stored = db.query<BankTransaction, []>('SELECT * FROM bank_transactions WHERE id=8').get();
  if (!stored) throw new Error('Missing synthetic linked source');
  expect(stored).toMatchObject({
    invoice_amount: 50000,
    invoice_currency: 'UZS',
    status: 'confirmed',
    matched_expense_id: link === 'expense' ? 1 : null,
    matched_receipt_id: link === 'receipt' ? 1 : null,
  });
  expect(bankOriginalAmount(stored)).toEqual({ amount: 20, currency: 'USD' });
  expect(JSON.parse(stored.raw_data)).toEqual({ hold: false, bank_note: 'retain', ...partial });
  expect(db.query('SELECT * FROM expenses ORDER BY id').all()).toEqual(expenses);
  expect(db.query('SELECT * FROM receipts ORDER BY id').all()).toEqual(receipts);
});
test.each([
  'expense',
  'receipt',
] as const)('linked invoice projection preserves raw invoice on hold-only %s refresh', (link) => {
  linkedUnsupportedInvoice(
    link,
    '{"hold":false,"invoice_sum":20,"invoice_currency":"EUR","bank_note":"retain"}',
  );
  const reviewed = unsupportedInvoiceInput('{"hold":false}');
  expectReadOnlyExistingPreview(reviewed);
  const expenses = db.query('SELECT * FROM expenses ORDER BY id').all();
  const receipts = db.query('SELECT * FROM receipts ORDER BY id').all();
  bootstrapBankProposals(db, reviewed, true);
  const stored = db.query<BankTransaction, []>('SELECT * FROM bank_transactions WHERE id=8').get();
  if (!stored) throw new Error('Missing synthetic linked source');
  expect(bankOriginalAmount(stored)).toEqual({ amount: 20, currency: 'EUR' });
  expect(stored).toMatchObject({ invoice_amount: 50000, invoice_currency: 'UZS' });
  expect(JSON.parse(stored.raw_data)).toEqual({
    hold: false,
    invoice_sum: 20,
    invoice_currency: 'EUR',
    bank_note: 'retain',
  });
  expect(db.query('SELECT * FROM expenses ORDER BY id').all()).toEqual(expenses);
  expect(db.query('SELECT * FROM receipts ORDER BY id').all()).toEqual(receipts);
});
test('linked invoice projection blocks a complete raw valuation change before all writes', () => {
  linkedUnsupportedInvoice('expense', '{"hold":false,"invoice_sum":20,"invoice_currency":"USD"}');
  expectPreviewAndApplyBlocked(
    unsupportedInvoiceInput('{"hold":false,"invoice_sum":200,"invoice_currency":"USD"}', true),
    'Reviewed bank evidence conflicts with an existing transaction',
  );
});

test.each([
  'fresh',
  'unlinked',
  'expense-linked',
] as const)('raw-only invoice is stable from first import through repeat: %s', (mode) => {
  if (mode === 'unlinked') seedUnlinkedSource('debit');
  if (mode === 'expense-linked') seedLinkedSource('expense');
  const expenses = db.query('SELECT * FROM expenses ORDER BY id').all();
  const receipts = db.query('SELECT * FROM receipts ORDER BY id').all();
  const base = input();
  const reviewed = {
    ...base,
    transactions: base.transactions.map((tx) => ({
      ...tx,
      invoice_amount: null,
      invoice_currency: null,
      raw_data: '{"hold":false,"invoice_sum":26,"invoice_currency":"EUR"}',
    })),
  };
  const original = snapshotHash(db);
  expect(bootstrapBankProposals(db, reviewed).newTransactions).toBe(mode === 'fresh' ? 1 : 0);
  expect(snapshotHash(db)).toBe(original);
  bootstrapBankProposals(db, reviewed, true);
  const first = db.query('SELECT * FROM bank_transactions ORDER BY id').all();
  expect(bootstrapBankProposals(db, reviewed, true).newTransactions).toBe(0);
  expect(db.query('SELECT * FROM bank_transactions ORDER BY id').all()).toEqual(first);
  expect(first[0]).toMatchObject({ invoice_amount: 26, invoice_currency: 'EUR' });
  expect(db.query('SELECT * FROM expenses ORDER BY id').all()).toEqual(expenses);
  expect(db.query('SELECT * FROM receipts ORDER BY id').all()).toEqual(receipts);
});
