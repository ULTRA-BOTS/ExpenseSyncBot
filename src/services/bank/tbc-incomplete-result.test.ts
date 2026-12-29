import { afterEach, beforeEach, describe, expect, it, mock, setSystemTime } from 'bun:test';
import { DatabaseService } from '../../database';
import { createTestDb } from '../../test-utils/db';
import { createMockLogger } from '../../test-utils/mocks/logger';

const RealDatabaseService = DatabaseService;
let db: InstanceType<typeof RealDatabaseService>;
const proxy = new Proxy({} as InstanceType<typeof RealDatabaseService>, {
  get(_target, name) {
    const value = Reflect.get(db, name);
    return typeof value === 'function' ? value.bind(db) : value;
  },
});
mock.module('../../database', () => ({ database: proxy }));
const logger = createMockLogger();
mock.module('../../utils/logger.ts', () => ({ createLogger: () => logger, logger }));
mock.module('node-cron', () => ({ default: { schedule: () => undefined } }));
mock.module('../../utils/crypto', () => ({ decryptData: (text: string) => text }));
mock.module('../currency/converter', () => ({
  convertAnyToEUR: (amount: number) => amount,
  formatAmount: (amount: number, currency: string) => `${amount} ${currency}`,
}));
mock.module('./panel-builder', () => ({
  buildBankStatusText: () => 'status',
  buildBankManageKeyboard: () => [],
}));
mock.module('./otp-manager', () => ({
  cancelOtpRequest: () => undefined,
  registerOtpRequest: async () => 'unused',
}));
mock.module('./otp-hints', () => ({ getOtpHint: () => null }));
const send = mock(async () => null);
mock.module('./telegram-sender', () => ({
  sendMessage: send,
  editMessageText: send,
  withChatContext: async (_chat: number, _thread: number | null, fn: () => Promise<unknown>) =>
    fn(),
}));
mock.module('./prefill', () => ({ preFillTransactions: async () => [] }));
const proposals = mock(async () => undefined);
mock.module('./proposal-service', () => ({ processBankProposals: proposals }));

let version: number | undefined = 1;
let result: Record<string, unknown>;
let context: unknown;
mock.module('./registry', () => ({
  BANK_REGISTRY: {
    'tbc-ge': {
      name: 'TBC',
      fields: [],
      plugin: async () => ({
        esbTbcIncompleteResultVersion: version,
        scrape: async (args: { fromDate: Date }) => {
          const shim = (
            globalThis as { ZenMoney?: { features?: unknown; esbTbcIncompleteContext?: unknown } }
          ).ZenMoney;
          context = {
            fromDate: args.fromDate.toISOString(),
            features: shim?.features,
            context: shim?.esbTbcIncompleteContext,
          };
          return result;
        },
      }),
    },
  },
}));
const { triggerManualSync } = await import('./sync-service');
const previous = '2026-06-01T00:00:00.000Z';
const observed = '2026-06-03T00:00:00.000Z';
const legacyId = Buffer.from('TEST SHOPBlocked amount-20nullbam').toString('base64');
let connectionId: number;
let groupId: number;

function claim(accountId: string, cardId: number) {
  const record = {
    accountId: Number(accountId),
    amount: -20,
    blockedMovementCardId: cardId,
    blockedMovementDate: Date.parse(observed),
    blockedMovementIban: null,
    categoryCode: null,
    currency: 'USD',
    dispute: true,
    entryType: 'BlockedTransaction',
    subCategoryCode: 'bam',
    subTitle: 'Blocked amount',
    title: 'TEST SHOP',
  };
  const source = JSON.stringify(
    Object.fromEntries(Object.entries(record).sort(([a], [b]) => a.localeCompare(b))),
  );
  const sourceIdentity = Buffer.from(
    JSON.stringify([
      'tbc-ge:blocked-fallback:v1',
      record.blockedMovementDate,
      record.title,
      record.amount,
      record.currency,
      cardId,
      null,
    ]),
  ).toString('base64');
  const observationKey = Buffer.from(
    JSON.stringify([
      'esb:tbc:unresolved:v1',
      legacyId,
      accountId,
      observed,
      sourceIdentity,
      source,
    ]),
  ).toString('base64');
  return {
    observationKey,
    legacyCandidateId: legacyId,
    accountId,
    amount: -20,
    currency: 'USD',
    date: observed,
    sourceIdentity,
    source,
  };
}

function envelope(unresolved = [claim('202', 1), claim('303', 2)], incomplete = true) {
  return {
    version: 1,
    status: incomplete ? 'incomplete' : 'complete',
    unresolved,
    affectedCoverage: unresolved.map(({ accountId, date }) => ({
      accountId,
      fromDate: date,
      toDate: date,
    })),
  };
}
function safe(id = 'safe', sum = -7) {
  return {
    id,
    date: observed,
    hold: false,
    sum,
    currency: 'USD',
    account: '202',
    merchant: 'SAFE SHOP',
  };
}
function rows() {
  return db.queryAll<Record<string, unknown>>('SELECT * FROM bank_transactions ORDER BY id');
}
function seedLegacy() {
  db.bankTransactions.storeEvidence(
    {
      connection_id: connectionId,
      external_id: legacyId,
      account_id: '202',
      date: '2026-06-03',
      amount: 20,
      sign_type: 'debit',
      currency: 'USD',
      raw_data: JSON.stringify({ ...safe(legacyId, -20), merchant: 'OLD' }),
      status: 'pending',
    },
    previous,
    'historical',
  );
  db.exec(
    "UPDATE bank_transactions SET telegram_message_id=91, card_summary_message_id=92, card_delivery_state='sent', prefill_category='Food', prefill_comment='retain', evidence_revision=4 WHERE external_id=?",
    legacyId,
  );
  const legacy = rows()[0];
  if (legacy === undefined) throw new Error('Expected seeded legacy transaction');
  return legacy;
}
beforeEach(() => {
  setSystemTime(new Date('2026-06-04T12:00:00Z'));
  db = new RealDatabaseService(createTestDb());
  groupId = db.groups.create({ telegram_group_id: -10001 }).id;
  connectionId = db.bankConnections.create({
    group_id: groupId,
    bank_name: 'tbc-ge',
    display_name: 'TBC',
    status: 'active',
  }).id;
  db.bankConnections.update(connectionId, { last_sync_at: previous });
  db.bankCredentials.upsert(connectionId, '{}');
  db.bankAccounts.upsert({
    connection_id: connectionId,
    account_id: '202',
    title: 'USD A',
    currency: 'USD',
    balance: 10,
    type: 'checking',
  });
  db.bankAccounts.upsert({
    connection_id: connectionId,
    account_id: '303',
    title: 'USD B',
    currency: 'USD',
    balance: 20,
    type: 'checking',
  });
  result = {
    accounts: [
      { id: '202', title: 'USD A', currency: 'USD', balance: 30 },
      { id: '303', title: 'USD B', currency: 'USD', balance: 40 },
    ],
    transactions: [safe()],
    esbTbcResult: envelope(),
  };
  version = 1;
  context = undefined;
  send.mockClear();
  proposals.mockClear();
});
afterEach(() => {
  db.getDb().close();
  setSystemTime();
});

describe('private TBC incomplete result with real SQLite', () => {
  it.each([
    false,
    true,
  ])('preserves the indistinguishable legacy row and commits safe evidence, reversed=%s', async (reversed) => {
    const legacy = seedLegacy();
    if (reversed) result['esbTbcResult'] = envelope([claim('303', 2), claim('202', 1)]);
    await triggerManualSync(connectionId);
    const connection = db.bankConnections.findById(connectionId);
    expect(connection?.last_sync_at).toBe(previous);
    expect(connection).toMatchObject({
      sync_incomplete: 1,
      consecutive_failures: 0,
      last_error: null,
      status: 'active',
    });
    expect(rows().find((row) => row['external_id'] === legacyId)).toEqual(legacy);
    expect(rows().map((row) => row['external_id'])).toEqual([legacyId, 'safe']);
    expect(db.queryAll('SELECT * FROM bank_tbc_unresolved_observations')).toHaveLength(2);
    expect(db.queryAll('SELECT * FROM bank_tbc_incomplete_coverage')).toHaveLength(2);
    expect(context).toMatchObject({
      features: { esbTbcIncompleteResult: 1 },
      context: { version: 1, openLegacyIds: [] },
    });
    expect(send).not.toHaveBeenCalled();
    expect(db.groups.findById(groupId)?.bank_cards_enabled).toBe(0);

    const durable = db.queryAll(
      'SELECT * FROM bank_tbc_unresolved_observations ORDER BY observation_key',
    );
    setSystemTime(new Date('2026-06-05T12:00:00Z'));
    result['esbTbcResult'] = envelope([claim('202', 1)]);
    result['transactions'] = [safe('safe-next')];
    await triggerManualSync(connectionId);
    expect(context).toMatchObject({ context: { openLegacyIds: [legacyId] } });
    setSystemTime(new Date('2026-06-06T12:00:00Z'));
    result['esbTbcResult'] = envelope([]);
    result['transactions'] = [safe('safe-next')];
    await triggerManualSync(connectionId);
    expect(db.queryAll('SELECT * FROM bank_tbc_unresolved_observations')).toHaveLength(2);
    expect(rows()).toHaveLength(3);
    expect(
      db.queryAll('SELECT * FROM bank_tbc_unresolved_observations ORDER BY observation_key'),
    ).toEqual(durable);
    expect(db.bankConnections.findById(connectionId)).toMatchObject({
      sync_incomplete: 1,
      status: 'active',
      consecutive_failures: 0,
      last_error: null,
    });
    expect(rows().find((row) => row['external_id'] === legacyId)).toEqual(legacy);
    expect(db.bankConnections.findById(connectionId)?.last_sync_at).toBe(previous);
    expect(() =>
      db.exec('UPDATE bank_transactions SET amount=99 WHERE external_id=?', legacyId),
    ).toThrow();
    expect(() => db.exec('DELETE FROM bank_transactions WHERE external_id=?', legacyId)).toThrow();
  });

  it('rolls back safe data, accounts, evidence and incomplete state together on a real SQLite failure', async () => {
    const legacy = seedLegacy();
    // The installed schema must support failure after safe writes, within the same transaction.
    db.exec(
      "CREATE TRIGGER fail_observation BEFORE INSERT ON bank_tbc_unresolved_observations BEGIN SELECT RAISE(ABORT, 'test evidence failure'); END",
    );
    await triggerManualSync(connectionId);
    expect(rows()).toEqual([legacy]);
    expect(db.bankConnections.findById(connectionId)?.last_error).toContain(
      'test evidence failure',
    );
    expect(
      db.bankAccounts.findByConnectionId(connectionId).map((account) => account.balance),
    ).toEqual([10, 20]);
    expect(db.queryAll('SELECT * FROM bank_tbc_unresolved_observations')).toHaveLength(0);
    expect(db.queryAll('SELECT * FROM bank_tbc_incomplete_identities')).toHaveLength(0);
    expect(db.bankConnections.findById(connectionId)).toMatchObject({
      last_sync_at: previous,
      sync_incomplete: 0,
    });
    expect(send).not.toHaveBeenCalled();
    expect(proposals).not.toHaveBeenCalled();
  });

  it('rejects an unnegotiated or invalid envelope before storing any financial data', async () => {
    version = undefined;
    await triggerManualSync(connectionId);
    expect(rows()).toHaveLength(0);
    expect(
      db.bankAccounts.findByConnectionId(connectionId).map((account) => account.balance),
    ).toEqual([10, 20]);
    version = 1;
    result['esbTbcResult'] = { ...envelope(), version: 2 };
    await triggerManualSync(connectionId);
    expect(rows()).toHaveLength(0);
    expect(db.bankConnections.findById(connectionId)?.last_sync_at).toBe(previous);
  });

  it.each(['downgrade', 'complete', 'unsafe'])('rejects %s after an open result', async (next) => {
    const legacy = seedLegacy();
    await triggerManualSync(connectionId);
    version = next === 'downgrade' ? undefined : 1;
    result['esbTbcResult'] = next === 'downgrade' ? undefined : envelope([], next !== 'complete');
    result['transactions'] = [safe(legacyId, -999), safe(next)];
    await triggerManualSync(connectionId);
    expect(rows().find((row) => row['external_id'] === legacyId)).toEqual(legacy);
    expect(rows().map((row) => row['external_id'])).toEqual([legacyId, 'safe']);
    expect(db.bankConnections.findById(connectionId)?.last_sync_at).toBe(previous);
    expect(send).not.toHaveBeenCalled();
  });

  it('advances the watermark only for a validated complete result without open identities', async () => {
    result['esbTbcResult'] = envelope([], false);
    await triggerManualSync(connectionId);
    expect(rows().map((row) => row['external_id'])).toEqual(['safe']);
    expect(db.bankConnections.findById(connectionId)).toMatchObject({
      last_sync_at: '2026-06-04T12:00:00.000Z',
      sync_incomplete: 0,
      last_error: null,
    });
  });
  it('keeps existing proposal and delivery state frozen and rejects stale actions', async () => {
    const legacy = seedLegacy();
    const txId = Number(legacy?.['id']);
    db.exec(
      "INSERT INTO bank_proposal_batches(group_id,period_key,telegram_message_id,delivery_state) VALUES (?, 'legacy', 81, 'sent')",
      groupId,
    );
    const payload = JSON.stringify({
      transactionIds: [txId],
      matchedTransactionIds: [],
      evidenceTransactionIds: [txId],
      refundTransactionIds: [],
    });
    db.exec(
      "INSERT INTO bank_proposal_items(group_id,batch_id,candidate_key,merchant_key,payload_json,source_hash) VALUES (?,1,'legacy','merchant',?,'original')",
      groupId,
      payload,
    );
    const offer = db.queryOne<Record<string, unknown>>(
      'SELECT * FROM bank_proposal_items WHERE id=1',
    );
    const batch = db.queryOne<Record<string, unknown>>(
      'SELECT * FROM bank_proposal_batches WHERE id=1',
    );
    await triggerManualSync(connectionId);
    expect(db.bankTransactions.findById(txId, groupId)).toBeNull();
    expect(db.bankTransactions.claimAutomaticCards(connectionId, [legacy as never])).toEqual([]);
    expect(db.bankProposals.find(1, groupId)).toBeNull();
    expect(db.bankProposals.list(1, groupId)).toEqual([]);
    expect(db.bankProposals.batch(1, groupId)?.id).toBe(1);
    expect(db.bankProposals.claimDelivery(1, groupId)).toBe(false);
    expect(db.bankProposals.sources(groupId, [txId])).toEqual([]);
    const refresh = mock(() => null);
    const write = mock(() => 1);
    expect(db.bankProposals.confirm(1, groupId, 1, 81, null, refresh, write)).toEqual({
      status: 'unavailable',
    });
    expect(refresh).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect(() => db.bankProposals.markStale(1, groupId)).toThrow();

    expect(() => db.bankTransactions.updateStatus(txId, groupId, 'confirmed')).toThrow();
    expect(() =>
      db.exec("UPDATE bank_proposal_items SET status='stale',revision=2 WHERE id=1"),
    ).toThrow();
    expect(() => db.exec('UPDATE bank_proposal_items SET category_id=NULL WHERE id=1')).toThrow();
    expect(
      db.queryOne<Record<string, unknown>>('SELECT * FROM bank_proposal_items WHERE id=1'),
    ).toEqual(offer);
    expect(
      db.queryOne<Record<string, unknown>>('SELECT * FROM bank_proposal_batches WHERE id=1'),
    ).toEqual(batch);
    expect(rows().find((row) => row['external_id'] === legacyId)).toEqual(legacy);
    expect(send).not.toHaveBeenCalled();
  });

  it('rejects evidence tampering and an own-transfer reference to a protected ID before writes', async () => {
    const evidence = envelope();
    const first = evidence.unresolved[0];
    if (!first) throw new Error('Missing fixture observation');
    evidence.unresolved[0] = { ...first, amount: -999 };
    result['esbTbcResult'] = evidence;
    await triggerManualSync(connectionId);
    expect(rows()).toEqual([]);
    result['esbTbcResult'] = envelope();
    result['transactions'] = [
      {
        date: new Date(observed),
        hold: false,
        merchant: null,
        movements: [
          { id: 'safe-transfer', account: { id: '202' }, sum: -10, fee: 0, invoice: null },
          { id: legacyId, account: { id: '303' }, sum: 10, fee: 0, invoice: null },
        ],
      },
    ];
    await triggerManualSync(connectionId);
    expect(rows()).toEqual([]);
    expect(db.queryAll('SELECT * FROM bank_tbc_incomplete_identities')).toEqual([]);
    expect(db.bankConnections.findById(connectionId)?.last_sync_at).toBe(previous);
  });

  it('protects an existing grouped transfer when its credit leg has the unresolved legacy ID', async () => {
    const legacy = seedLegacy();
    const transfer = {
      kind: 'currency_exchange',
      date: observed,
      from: {
        externalId: 'existing-debit',
        accountId: '202',
        amount: 20,
        currency: 'USD',
        title: 'USD A',
      },
      to: { externalId: legacyId, accountId: '303', amount: 20, currency: 'USD', title: 'USD B' },
    };
    db.exec(
      "UPDATE bank_transactions SET external_id='existing-debit',status='skipped',telegram_message_id=NULL,raw_data=? WHERE id=?",
      JSON.stringify({ own_transfer: transfer, notify: true }),
      Number(legacy?.['id']),
    );
    const saved = rows()[0];
    await triggerManualSync(connectionId);
    expect(rows().find((row) => row['id'] === saved?.['id'])).toEqual(saved);
    expect(db.bankTransactions.findUnsentOwnTransfers(connectionId)).toEqual([]);
    expect(db.bankTransactions.findById(Number(saved?.['id']), groupId)).toBeNull();
    expect(() =>
      db.exec('UPDATE bank_transactions SET amount=21 WHERE id=?', Number(saved?.['id'])),
    ).toThrow();
    expect(send).not.toHaveBeenCalled();
    expect(db.bankConnections.findById(connectionId)).toMatchObject({
      last_sync_at: previous,
      sync_incomplete: 1,
      status: 'active',
      consecutive_failures: 0,
      last_error: null,
    });
  });
  it('retains coverage as the retry boundary when no full-success watermark exists', async () => {
    db.bankConnections.update(connectionId, { last_sync_at: null });
    await triggerManualSync(connectionId);
    setSystemTime(new Date('2026-08-04T12:00:00Z'));
    result['esbTbcResult'] = envelope([]);
    result['transactions'] = [safe('new-safe')];
    await triggerManualSync(connectionId);
    expect(context).toMatchObject({ fromDate: observed, context: { openLegacyIds: [legacyId] } });
    expect(db.bankConnections.findById(connectionId)).toMatchObject({
      last_sync_at: null,
      sync_incomplete: 1,
      status: 'active',
      consecutive_failures: 0,
      last_error: null,
    });
    expect(rows().map((row) => row['external_id'])).toEqual(['safe', 'new-safe']);
    expect(send).not.toHaveBeenCalled();
  });

  it('allows a safe sibling in a shared batch while the disputed item remains protected', async () => {
    const legacy = seedLegacy();
    const txId = Number(legacy?.['id']);
    db.exec("INSERT INTO bank_proposal_batches(group_id,period_key) VALUES (?, 'mixed')", groupId);
    const payload = JSON.stringify({
      transactionIds: [txId],
      matchedTransactionIds: [],
      evidenceTransactionIds: [txId],
      refundTransactionIds: [],
    });
    db.exec(
      "INSERT INTO bank_proposal_items(group_id,batch_id,candidate_key,merchant_key,payload_json,source_hash) VALUES (?,1,'legacy','merchant',?,'original')",
      groupId,
      payload,
    );
    await triggerManualSync(connectionId);
    const protectedOffer = db.queryOne<Record<string, unknown>>(
      'SELECT * FROM bank_proposal_items WHERE id=1',
    );
    const safeRow = rows().find((row) => row['external_id'] === 'safe');
    const safePayload = JSON.stringify({
      transactionIds: [safeRow?.['id']],
      matchedTransactionIds: [],
      evidenceTransactionIds: [],
      refundTransactionIds: [],
    });
    db.exec(
      "INSERT INTO bank_proposal_items(group_id,batch_id,candidate_key,merchant_key,payload_json,source_hash) VALUES (?,1,'safe','other',?,'safe-source')",
      groupId,
      safePayload,
    );
    expect(db.bankProposals.list(1, groupId).map((item) => item.candidate_key)).toEqual(['safe']);
    expect(db.bankProposals.claimDelivery(1, groupId)).toBe(true);
    db.bankProposals.bindMessage(1, groupId, 101);
    expect(db.bankProposals.batch(1, groupId)).toMatchObject({
      delivery_state: 'sent',
      telegram_message_id: 101,
    });
    db.bankProposals.markStale(2, groupId);
    expect(db.bankProposals.find(2, groupId)?.status).toBe('stale');
    expect(db.bankProposals.find(1, groupId)).toBeNull();
    expect(
      db.queryOne<Record<string, unknown>>('SELECT * FROM bank_proposal_items WHERE id=1'),
    ).toEqual(protectedOffer);
    expect(rows().find((row) => row['external_id'] === legacyId)).toEqual(legacy);
    expect(send).not.toHaveBeenCalled();
  });
});
