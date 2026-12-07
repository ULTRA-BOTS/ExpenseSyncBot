// Operator preflight uses synthetic SQLite rows; no private bank data.
import { Database } from 'bun:sqlite';
import { afterEach, describe, expect, it } from 'bun:test';
import { inspectBankProposalDatabase } from '../../scripts/operator-finbot-348-preflight';

const opened: Database[] = [];
function fixture(): Database {
  const db = new Database(':memory:');
  opened.push(db);
  db.exec(`
    CREATE TABLE groups (id INTEGER PRIMARY KEY, default_currency TEXT, active_topic_id INTEGER, bank_cards_enabled INTEGER);
    CREATE TABLE bank_connections (id INTEGER PRIMARY KEY, group_id INTEGER, panel_message_thread_id INTEGER, status TEXT);
    CREATE TABLE bank_accounts (id INTEGER PRIMARY KEY, connection_id INTEGER, account_id TEXT,
      title TEXT, balance REAL, currency TEXT, type TEXT, is_excluded INTEGER, updated_at TEXT);
    CREATE TABLE expenses (id INTEGER PRIMARY KEY, group_id INTEGER, user_id INTEGER, date TEXT,
      category TEXT, comment TEXT, amount REAL, currency TEXT, eur_amount REAL, receipt_id INTEGER,
      receipt_file_id TEXT, created_at TEXT);
    CREATE TABLE receipts (id INTEGER PRIMARY KEY, group_id INTEGER);
    CREATE TABLE bank_transactions (id INTEGER PRIMARY KEY, connection_id INTEGER, external_id TEXT,
      account_id TEXT, date TEXT, time TEXT, amount REAL, sign_type TEXT, currency TEXT, merchant TEXT,
      merchant_normalized TEXT, mcc INTEGER, raw_data TEXT, invoice_amount REAL, invoice_currency TEXT,
      matched_expense_id INTEGER, matched_receipt_id INTEGER, telegram_message_id INTEGER,
      edit_in_progress INTEGER, awaiting_comment INTEGER, prefill_category TEXT, prefill_comment TEXT,
      status TEXT, created_at TEXT);
    INSERT INTO groups VALUES (1,'USD',NULL,1);
    INSERT INTO bank_connections VALUES (1,1,NULL,'active');
    INSERT INTO bank_accounts VALUES (1,1,'private-account','private-title',0,'USD',NULL,0,'2026-01-01');
  `);
  const insert = db.query(`INSERT INTO bank_transactions VALUES
    (?,1,?,'private-account',?,NULL,24,'debit','USD','Private Merchant Subscription',NULL,5734,?,
    NULL,NULL,NULL,NULL,NULL,0,0,NULL,NULL,'pending',?)`);
  for (let month = 1; month <= 3; month++) {
    const date = `2026-0${month}-03`;
    insert.run(
      month,
      `private-id-${month}`,
      date,
      JSON.stringify({
        hold: false,
        date: `${date}T23:00:00.000Z`,
        id: `private-id-${month}`,
        account: 'private-account',
      }),
      date,
    );
  }
  return db;
}
afterEach(() => {
  for (const db of opened.splice(0)) db.close();
});
describe('operator bank preflight', () => {
  it('reads legacy schema, reports aggregates and never authorizes rollout', () => {
    const db = fixture();
    const report = inspectBankProposalDatabase(db, new Date('2026-04-04T12:00:00Z'));
    expect(report.rolloutGate).toBe('not_evaluated');
    expect(report.groups).toHaveLength(1);
    const group = report.groups[0];
    expect(group?.counts.transactions).toBe(3);
    expect(group?.migrationPresent).toBe(false);
    expect(group?.proposalsEnabled).toBe(false);
    expect(group?.analysis.subscriptions).toBeGreaterThan(0);
    const output = JSON.stringify(report);
    for (const value of ['Private Merchant', 'private-account', 'private-id'])
      expect(output).not.toContain(value);
    expect(() => db.exec('UPDATE bank_transactions SET amount=0')).toThrow();
  });
  it('reports UTC versus bank day disagreement without rewriting rows', () => {
    const db = fixture();
    const before = db
      .query<{ date: string }, []>('SELECT date FROM bank_transactions ORDER BY id')
      .all();
    const report = inspectBankProposalDatabase(db, new Date('2026-04-04T12:00:00Z'));
    expect(report.groups[0]?.metadata.bankDayDiffersFromStoredDate).toBe(3);
    expect(report.groups[0]?.metadata.rawDatePrefixDiffersFromStoredDate).toBe(0);
    expect(
      db.query<{ date: string }, []>('SELECT date FROM bank_transactions ORDER BY id').all(),
    ).toEqual(before);
  });
  it('retains valid matches and separates dangling links', () => {
    const db = fixture();
    db.exec(`
      INSERT INTO expenses VALUES (7,1,1,'2026-03-03','Test','Private Merchant',24,'USD',24,NULL,NULL,'2026-03-03');
      UPDATE bank_transactions SET matched_expense_id=7 WHERE id=3;
      UPDATE bank_transactions SET matched_expense_id=999 WHERE id=2;
    `);
    const report = inspectBankProposalDatabase(db, new Date('2026-04-04T12:00:00Z'));
    expect(report.groups[0]?.counts.validMatchedSources).toBe(1);
    expect(report.groups[0]?.counts.danglingMatchedSources).toBe(1);
    expect(report.groups[0]?.analysis.matchedSourcesInMonthlyTotal).toBe(0);
  });
  it('excludes inactive connection accounts like the production reader', () => {
    const db = fixture();
    db.exec("UPDATE bank_connections SET status='disconnected'");
    const report = inspectBankProposalDatabase(db, new Date('2026-04-04T12:00:00Z'));
    expect(report.groups[0]?.counts.accounts).toBe(0);
    expect(report.groups[0]?.analysis.subscriptions).toBe(0);
    expect(report.groups[0]?.analysis.monthlyMerchants).toBe(0);
  });

  it('reports the legacy card switch independently from proposal notifications', () => {
    for (const enabled of [0, 1]) {
      const db = fixture();
      db.query('UPDATE groups SET bank_cards_enabled=? WHERE id=1').run(enabled);
      const report = inspectBankProposalDatabase(db, new Date('2026-04-04T12:00:00Z'));
      expect(report.groups[0]).toMatchObject({
        legacyCardsEnabled: enabled === 1,
        proposalsEnabled: false,
      });
      expect(
        db.query<{ bank_cards_enabled: number }, []>('SELECT bank_cards_enabled FROM groups').get()
          ?.bank_cards_enabled,
      ).toBe(enabled);
    }
  });
  it('fails closed on unrelated database', () => {
    const db = new Database(':memory:');
    opened.push(db);
    expect(() => inspectBankProposalDatabase(db)).toThrow('required_schema_missing');
  });
});
