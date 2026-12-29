// Tests for BankTransactionsRepository — covers insert deduplication, filtering, and group_id security.
import type { Database } from 'bun:sqlite';
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { clearTestDb, createTestDb } from '../../test-utils/db';
import { BankConnectionsRepository } from './bank-connections.repository';
import { BankTransactionsRepository } from './bank-transactions.repository';
import { GroupRepository } from './group.repository';

let db: Database;
let repo: BankTransactionsRepository;
let connectionId: number;
let groupId: number;

db = createTestDb();
repo = new BankTransactionsRepository(db);
const connRepo = new BankConnectionsRepository(db);
const groupRepo = new GroupRepository(db);

afterAll(() => db.close());

beforeEach(() => {
  clearTestDb(db);
  const group = groupRepo.create({ telegram_group_id: Date.now() });
  groupId = group.id;
  connectionId = connRepo.create({
    group_id: group.id,
    bank_name: 'tbc',
    display_name: 'TBC',
    status: 'active',
  }).id;
});

const baseTx = {
  connection_id: 0, // set in tests
  external_id: 'ext-001',
  date: '2026-03-27',
  amount: 45.0,
  sign_type: 'debit' as const,
  currency: 'GEL',
  raw_data: '{}',
  status: 'pending' as const,
};

describe('BankTransactionsRepository', () => {
  test('insertIgnore inserts new transaction', () => {
    const tx = repo.insertIgnore({ ...baseTx, connection_id: connectionId });
    expect(tx).not.toBeNull();
    expect(tx?.amount).toBe(45.0);
    expect(tx?.status).toBe('pending');
  });

  test('insertIgnore returns null on duplicate external_id', () => {
    repo.insertIgnore({ ...baseTx, connection_id: connectionId });
    const duplicate = repo.insertIgnore({ ...baseTx, connection_id: connectionId });
    expect(duplicate).toBeNull();
  });

  test('findPendingByConnectionId returns only pending', () => {
    repo.insertIgnore({ ...baseTx, connection_id: connectionId });
    repo.insertIgnore({
      ...baseTx,
      connection_id: connectionId,
      external_id: 'ext-002',
      status: 'confirmed',
    });
    const pending = repo.findPendingByConnectionId(connectionId);
    expect(pending).toHaveLength(1);
    expect(pending.at(0)?.external_id).toBe('ext-001');
  });

  test('findById requires correct groupId (security)', () => {
    const tx = repo.insertIgnore({ ...baseTx, connection_id: connectionId });
    expect(tx).not.toBeNull();
    if (!tx) return;
    expect(repo.findById(tx.id, groupId)).not.toBeNull();
    expect(repo.findById(tx.id, groupId + 999)).toBeNull();
  });

  test('findByGroupId scopes to group', () => {
    repo.insertIgnore({ ...baseTx, connection_id: connectionId });
    const results = repo.findByGroupId(groupId, {});
    expect(results).toHaveLength(1);
  });

  test('findByGroupId filters by status', () => {
    repo.insertIgnore({
      ...baseTx,
      connection_id: connectionId,
      external_id: 'e1',
      status: 'pending',
    });
    repo.insertIgnore({
      ...baseTx,
      connection_id: connectionId,
      external_id: 'e2',
      status: 'confirmed',
    });
    const pending = repo.findByGroupId(groupId, { status: 'pending' });
    expect(pending).toHaveLength(1);
  });

  test('updateStatus changes status', () => {
    const tx = repo.insertIgnore({ ...baseTx, connection_id: connectionId });
    expect(tx).not.toBeNull();
    if (!tx) return;
    repo.updateStatus(tx.id, groupId, 'confirmed');
    expect(repo.findById(tx.id, groupId)?.status).toBe('confirmed');
  });

  test('setTelegramMessageId stores message id', () => {
    const tx = repo.insertIgnore({ ...baseTx, connection_id: connectionId });
    expect(tx).not.toBeNull();
    if (!tx) return;
    repo.setTelegramMessageId(tx.id, 12345);
    expect(repo.findById(tx.id, groupId)?.telegram_message_id).toBe(12345);
  });

  test('setEditInProgress toggles flag', () => {
    const tx = repo.insertIgnore({ ...baseTx, connection_id: connectionId });
    expect(tx).not.toBeNull();
    if (!tx) return;
    repo.setEditInProgress(tx.id, true);
    expect(repo.findById(tx.id, groupId)?.edit_in_progress).toBe(1);
    repo.setEditInProgress(tx.id, false);
    expect(repo.findById(tx.id, groupId)?.edit_in_progress).toBe(0);
  });

  test('confirm-claim transaction prevents duplicate expense on concurrent calls (TOCTOU)', () => {
    const tx = repo.insertIgnore({ ...baseTx, connection_id: connectionId });
    expect(tx).not.toBeNull();
    if (!tx) return;

    // Mirrors the handleBankConfirmCallback atomic claim pattern.
    const claimTx = db.transaction(() => {
      const freshTx = repo.findById(tx.id, groupId);
      if (!freshTx) return null;
      if (freshTx.status !== 'pending') return false as const;
      repo.updateStatus(tx.id, groupId, 'confirmed');
      return freshTx;
    });

    // First caller claims the transaction successfully.
    const first = claimTx();
    expect(first).not.toBeNull();
    expect(first).not.toBe(false);
    expect(first !== null && first !== false && first.id).toBe(tx.id);

    // Second caller sees status='confirmed' — returns false, no duplicate.
    const second = claimTx();
    expect(second).toBe(false);
  });

  test('confirm-claim transaction returns null for nonexistent tx', () => {
    const claimTx = db.transaction(() => {
      const freshTx = repo.findById(999999, groupId);
      if (!freshTx) return null;
      if (freshTx.status !== 'pending') return false as const;
      repo.updateStatus(999999, groupId, 'confirmed');
      return freshTx;
    });

    expect(claimTx()).toBeNull();
  });

  describe('findUnmatched', () => {
    test('excludes transactions linked via matched_receipt_id (Variant A)', () => {
      // Unlinked tx — must appear
      repo.insertIgnore({
        ...baseTx,
        connection_id: connectionId,
        external_id: 'unlinked',
      });
      // Receipt-linked tx — must NOT appear (1:N link via matched_receipt_id only)
      db.exec(`
        INSERT INTO receipts (group_id, image_path, total_amount, currency, date, created_at)
        VALUES (${groupId}, '/tmp/r.jpg', 45, 'GEL', '2026-03-27', '2026-03-27T00:00:00Z')
      `);
      const receipt = db.query<{ id: number }, []>('SELECT last_insert_rowid() as id').get() as {
        id: number;
      };
      db.exec(`
        INSERT INTO bank_transactions
          (connection_id, external_id, date, amount, currency, raw_data, status, matched_receipt_id)
        VALUES (${connectionId}, 'receipt-linked', '2026-03-27', 45, 'GEL', '{}', 'confirmed', ${receipt.id})
      `);

      const unmatched = repo.findUnmatched(groupId, '2026-03-01', '2026-03-31');
      expect(unmatched).toHaveLength(1);
      expect(unmatched[0]?.external_id).toBe('unlinked');
    });
  });
});

describe('own-transfer notice delivery', () => {
  test('only records delivery for an own transfer', () => {
    const ordinary = repo.insertIgnore({
      ...baseTx,
      connection_id: connectionId,
      status: 'skipped',
    });
    if (!ordinary) throw new Error('Expected the ordinary transaction to be inserted');
    repo.setOwnTransferMessageId(ordinary.id, 42);
    expect(repo.findById(ordinary.id, groupId)?.telegram_message_id).toBeNull();
  });

  test('an undelivered own transfer stays queued without entering the expense pipeline', () => {
    const transfer = repo.insertIgnore({
      ...baseTx,
      connection_id: connectionId,
      status: 'skipped',
      raw_data: JSON.stringify({ own_transfer: {}, notify: true }),
    });
    if (!transfer) throw new Error('Expected the transfer to be inserted');
    expect(repo.findUnsentOwnTransfers(connectionId)).toEqual([transfer]);
    expect(repo.findPendingByConnectionId(connectionId)).toEqual([]);
    expect(repo.findUnmatched(groupId, baseTx.date, baseTx.date)).toEqual([]);

    repo.setOwnTransferMessageId(transfer.id, 42);
    repo.setOwnTransferMessageId(transfer.id, 43);
    expect(repo.findById(transfer.id, groupId)?.telegram_message_id).toBe(42);
    expect(repo.findUnsentOwnTransfers(connectionId)).toEqual([]);
  });
});

describe('storeOwnTransfer', () => {
  const credit = { accountId: 'destination', externalId: 'incoming-leg' };
  const rawTransfer = JSON.stringify({ own_transfer: { to: credit }, notify: true });

  test('keeps one record when both legs were independently seen by the old sync', () => {
    const debit = repo.insertIgnore({
      ...baseTx,
      connection_id: connectionId,
      account_id: 'source',
    });
    if (!debit) throw new Error('Expected the unconfirmed debit to be inserted');
    repo.setPrefill(debit.id, 'Old category', '');
    repo.setTelegramMessageId(debit.id, 31);
    repo.insertIgnore({
      ...baseTx,
      connection_id: connectionId,
      external_id: credit.externalId,
      account_id: credit.accountId,
      status: 'skipped_reversal',
      sign_type: 'credit',
    });

    const transfer = {
      ...baseTx,
      connection_id: connectionId,
      account_id: 'source',
      raw_data: rawTransfer,
    };
    repo.storeOwnTransfer(transfer, credit);
    repo.storeOwnTransfer(transfer, credit);
    repo.setTelegramMessageId(debit.id, 99);
    repo.setPrefill(debit.id, 'Late category', '');

    expect(repo.findByGroupId(groupId, {})).toMatchObject([
      {
        id: debit.id,
        status: 'skipped',
        sign_type: 'debit',
        telegram_message_id: null,
        prefill_category: null,
        raw_data: rawTransfer,
      },
    ]);
    expect(repo.findUnsentOwnTransfers(connectionId).map(({ id }) => id)).toEqual([debit.id]);
    repo.setOwnTransferMessageId(debit.id, 42);
    repo.setTelegramMessageId(debit.id, 100);
    expect(repo.findById(debit.id, groupId)?.telegram_message_id).toBe(42);
  });

  function noticeData(kind?: 'transfer' | 'card_conversion' | 'currency_exchange', notify = true) {
    return {
      ...baseTx,
      connection_id: connectionId,
      account_id: 'source',
      raw_data: JSON.stringify({
        own_transfer: {
          date: '2026-03-27',
          ...(kind ? { kind } : {}),
          ...(kind === 'card_conversion' ? { purchaseMovementId: 'purchase' } : {}),
          from: {
            externalId: baseTx.external_id,
            accountId: 'source',
            title: 'Household GEL',
            amount: 45,
            currency: 'GEL',
          },
          to: { ...credit, title: 'Household USD', amount: 16, currency: 'USD' },
        },
        notify,
      }),
    };
  }

  function batchNoticeData(
    purchaseMovementIds: string[],
    conversionTransactionIds: number[],
    pending = false,
  ) {
    const data = noticeData(pending ? 'currency_exchange' : 'card_conversion', pending);
    const payload = JSON.parse(data.raw_data);
    delete payload.own_transfer.purchaseMovementId;
    payload.own_transfer.purchaseBatch = { purchaseMovementIds, conversionTransactionIds };
    if (pending) payload.own_transfer.classificationReason = 'association_pending';
    payload.notice_eligible = true;
    data.raw_data = JSON.stringify(payload);
    return data;
  }

  test.each([
    false,
    true,
  ])('refreshes changed batch membership without a kind transition, pending=%s', (pending) => {
    repo.storeOwnTransfer(batchNoticeData(['purchase', 'purchase-2'], [101, 102], pending), credit);
    const inserted = repo.findByGroupId(groupId, {})[0];
    if (!inserted) throw new Error('Expected the original batch');
    db.query(`UPDATE bank_transactions SET booked_at = ?, booking_origin = 'live',
      card_delivery_state = 'sent', card_summary_message_id = 88, evidence_revision = 4,
      telegram_message_id = 77 WHERE id = ?`).run('2026-03-27T12:00:00.000Z', inserted.id);
    const original = repo.findById(inserted.id, groupId);
    if (!original) throw new Error('Expected the stored batch');
    const { raw_data: _originalRaw, ...facts } = original;

    repo.storeOwnTransfer(
      batchNoticeData(['purchase', 'purchase-2', 'purchase-3'], [101, 102, 103], pending),
      credit,
    );

    const expanded = repo.findById(original.id, groupId);
    if (!expanded) throw new Error('Expected the expanded batch');
    const { raw_data: expandedRaw, ...expandedFacts } = expanded;
    expect(expandedFacts).toEqual(facts);
    expect(JSON.parse(expandedRaw).own_transfer.purchaseBatch).toEqual({
      purchaseMovementIds: ['purchase', 'purchase-2', 'purchase-3'],
      conversionTransactionIds: [101, 102, 103],
    });

    repo.storeOwnTransfer(
      batchNoticeData(['purchase', 'purchase-2', 'other'], [101, 102, 104], pending),
      credit,
    );

    const conflicting = repo.findById(original.id, groupId);
    if (!conflicting) throw new Error('Expected the conflicting evidence');
    const { raw_data: conflictingRaw, ...conflictingFacts } = conflicting;
    expect(conflictingFacts).toEqual(facts);
    expect(JSON.parse(conflictingRaw).own_transfer).toMatchObject({
      kind: 'currency_exchange',
      classificationReason: 'ambiguous',
    });
    expect(JSON.parse(conflictingRaw).own_transfer.purchaseBatch).toBeUndefined();
    expect(repo.findUnsentOwnTransfers(connectionId)).toEqual([]);
  });

  test('stores batch evidence when resolving a previously unclassified transfer', () => {
    repo.storeOwnTransfer(noticeData(), credit);
    const original = repo.findByGroupId(groupId, {})[0];
    if (!original) throw new Error('Expected the original transfer');
    const batch = batchNoticeData(['purchase', 'purchase-2'], [101, 102]);

    repo.storeOwnTransfer(batch, credit);
    repo.storeOwnTransfer(batch, credit);

    const row = repo.findById(original.id, groupId);
    expect(row).toMatchObject({
      id: original.id,
      amount: original.amount,
      account_id: original.account_id,
      date: original.date,
      telegram_message_id: null,
    });
    expect(JSON.parse(row?.raw_data ?? '{}')).toMatchObject({
      own_transfer: {
        kind: 'card_conversion',
        purchaseBatch: {
          purchaseMovementIds: ['purchase', 'purchase-2'],
          conversionTransactionIds: [101, 102],
        },
      },
      notify: false,
      notice_eligible: true,
    });
    expect(repo.findUnsentOwnTransfers(connectionId)).toEqual([]);
    expect(repo.findByGroupId(groupId, {})).toHaveLength(1);
  });

  test.each([
    false,
    true,
  ])('resolves a pending cohort with a complete superset, delivered=%s', (delivered) => {
    repo.storeOwnTransfer(batchNoticeData(['purchase', 'purchase-2'], [101], true), credit);
    const original = repo.findUnsentOwnTransfers(connectionId)[0];
    if (!original) throw new Error('Expected the pending batch');
    if (delivered) repo.setOwnTransferMessageId(original.id, 77);

    repo.storeOwnTransfer(batchNoticeData(['purchase', 'purchase-2'], [101, 102]), credit);

    const row = repo.findById(original.id, groupId);
    expect(row?.telegram_message_id).toBe(delivered ? 77 : null);
    const payload = JSON.parse(row?.raw_data ?? '{}');
    expect(payload.own_transfer).toMatchObject({
      kind: 'card_conversion',
      purchaseBatch: {
        purchaseMovementIds: ['purchase', 'purchase-2'],
        conversionTransactionIds: [101, 102],
      },
    });
    expect(payload.own_transfer.classificationReason).toBeUndefined();
    expect(payload.own_transfer.purchaseMovementId).toBeUndefined();
    expect(payload.notify).toBe(false);
    expect(repo.findUnsentOwnTransfers(connectionId)).toEqual([]);
  });

  test('retains a wider positive cohort across contained single and batch snapshots', () => {
    const complete = batchNoticeData(['purchase', 'purchase-2', 'purchase-3'], [101, 102, 103]);
    repo.storeOwnTransfer(complete, credit);
    const original = repo.findByGroupId(groupId, {})[0];
    if (original === undefined) throw new Error('Expected stored transfer');

    repo.storeOwnTransfer(noticeData('card_conversion', false), credit);
    repo.storeOwnTransfer(batchNoticeData(['purchase', 'purchase-2'], [101, 102]), credit);
    repo.storeOwnTransfer(batchNoticeData(['purchase'], [101, 102], true), credit);
    repo.storeOwnTransfer(noticeData('currency_exchange'), credit);

    expect(repo.findByGroupId(groupId, {})).toEqual([original]);
    expect(repo.findUnsentOwnTransfers(connectionId)).toEqual([]);
  });

  test('preserves a complete batch when a later incomplete scrape is unmatched', () => {
    const complete = batchNoticeData(['purchase', 'purchase-2'], [101, 102]);
    repo.storeOwnTransfer(complete, credit);
    const original = repo.findByGroupId(groupId, {})[0];
    if (original === undefined) throw new Error('Expected stored transfer');
    const partial = noticeData('currency_exchange');
    const payload = JSON.parse(partial.raw_data);
    payload.own_transfer.classificationReason = 'unmatched';
    partial.raw_data = JSON.stringify(payload);

    repo.storeOwnTransfer(partial, credit);

    expect(repo.findByGroupId(groupId, {})).toEqual([original]);
    expect(repo.findUnsentOwnTransfers(connectionId)).toEqual([]);
  });

  test('retains pending competitor evidence across narrower positives and resolves only a full superset', () => {
    repo.storeOwnTransfer(
      batchNoticeData(['purchase', 'purchase-2'], [101, 102, 103], true),
      credit,
    );
    const original = repo.findByGroupId(groupId, {})[0];
    if (original === undefined) throw new Error('Expected stored transfer');

    repo.storeOwnTransfer(batchNoticeData(['purchase', 'purchase-2'], [101, 102]), credit);
    repo.storeOwnTransfer(noticeData('card_conversion', false), credit);
    repo.storeOwnTransfer(noticeData('currency_exchange'), credit);

    expect(repo.findByGroupId(groupId, {})).toEqual([original]);
    expect(repo.findUnsentOwnTransfers(connectionId)).toHaveLength(1);

    repo.storeOwnTransfer(
      batchNoticeData(['purchase', 'purchase-2', 'purchase-3'], [101, 102, 103]),
      credit,
    );
    const payload = JSON.parse(repo.findByGroupId(groupId, {})[0]?.raw_data ?? '{}');
    expect(payload.own_transfer.kind).toBe('card_conversion');
    expect(payload.own_transfer.purchaseBatch.purchaseMovementIds).toHaveLength(3);
    expect(payload.own_transfer.classificationReason).toBeUndefined();
    expect(repo.findUnsentOwnTransfers(connectionId)).toEqual([]);
  });

  test.each([
    false,
    true,
  ])('revokes a batch when another FX competes for the same purchases, delivered=%s', (delivered) => {
    repo.storeOwnTransfer(batchNoticeData(['purchase', 'purchase-2'], [101, 102]), credit);
    const original = repo.findByGroupId(groupId, {})[0];
    if (!original) throw new Error('Expected the inferred batch');
    if (delivered) repo.setOwnTransferMessageId(original.id, 77);

    repo.storeOwnTransfer(
      batchNoticeData(['purchase', 'purchase-2'], [101, 102, 103], true),
      credit,
    );

    const row = repo.findById(original.id, groupId);
    expect(row?.telegram_message_id).toBe(delivered ? 77 : null);
    expect(JSON.parse(row?.raw_data ?? '{}')).toMatchObject({
      own_transfer: {
        kind: 'currency_exchange',
        classificationReason: 'association_pending',
        purchaseBatch: {
          purchaseMovementIds: ['purchase', 'purchase-2'],
          conversionTransactionIds: [101, 102, 103],
        },
      },
      notice_eligible: true,
      notify: true,
    });
    expect(repo.findUnsentOwnTransfers(connectionId)).toHaveLength(delivered ? 0 : 1);
  });

  test('preserves historical eligibility when new batch competitors revoke suppression', () => {
    const historical = batchNoticeData(['purchase', 'purchase-2'], [101, 102]);
    const payload = JSON.parse(historical.raw_data);
    payload.notice_eligible = false;
    historical.raw_data = JSON.stringify(payload);
    repo.storeOwnTransfer(historical, credit);

    repo.storeOwnTransfer(
      batchNoticeData(['purchase', 'purchase-2'], [101, 102, 103], true),
      credit,
    );

    const saved = JSON.parse(repo.findByGroupId(groupId, {})[0]?.raw_data ?? '{}');
    expect(saved.own_transfer.classificationReason).toBe('association_pending');
    expect(saved.notice_eligible).toBe(false);
    expect(saved.notify).toBe(false);
    expect(repo.findUnsentOwnTransfers(connectionId)).toEqual([]);
  });

  test.each([
    false,
    true,
  ])('expands a known single association into a cohort, pending=%s', (pending) => {
    const single = noticeData('card_conversion', false);
    single.raw_data = JSON.stringify({ ...JSON.parse(single.raw_data), notice_eligible: true });
    repo.storeOwnTransfer(single, credit);

    repo.storeOwnTransfer(
      batchNoticeData(['purchase', 'purchase-2'], pending ? [101, 102, 103] : [101, 102], pending),
      credit,
    );

    const payload = JSON.parse(repo.findByGroupId(groupId, {})[0]?.raw_data ?? '{}');
    expect(payload.own_transfer.kind).toBe(pending ? 'currency_exchange' : 'card_conversion');
    expect(payload.own_transfer.purchaseMovementId).toBeUndefined();
    expect(payload.own_transfer.purchaseBatch.purchaseMovementIds).toEqual([
      'purchase',
      'purchase-2',
    ]);
    expect(payload.notify).toBe(pending);
  });

  test.each([
    { purchases: ['purchase', 'other'], conversions: [101, 102] },
    { purchases: ['purchase', 'purchase-2'], conversions: [101, 103] },
    { purchases: ['purchase'], conversions: [101, 102, 103] },
  ])('retains incompatible cohort membership as contrary evidence: %j', ({
    purchases,
    conversions,
  }) => {
    const original = batchNoticeData(['purchase', 'purchase-2'], [101, 102]);
    repo.storeOwnTransfer(original, credit);

    repo.storeOwnTransfer(batchNoticeData([...purchases], [...conversions], true), credit);
    repo.storeOwnTransfer(original, credit);

    const payload = JSON.parse(repo.findByGroupId(groupId, {})[0]?.raw_data ?? '{}');
    expect(payload.own_transfer.kind).toBe('currency_exchange');
    expect(payload.own_transfer.classificationReason).toBe('ambiguous');
    expect(payload.own_transfer.purchaseBatch).toBeUndefined();
    expect(payload.own_transfer.purchaseMovementId).toBeUndefined();
    expect(payload.notify).toBe(true);
  });

  test.each([
    false,
    true,
  ])('rejects an incompatible single and batch association, batch first=%s', (batchFirst) => {
    const single = noticeData('card_conversion', false);
    single.raw_data = JSON.stringify({ ...JSON.parse(single.raw_data), notice_eligible: true });
    const batch = batchNoticeData(['other-purchase', 'purchase-2'], [101, 102]);
    repo.storeOwnTransfer(batchFirst ? batch : single, credit);
    repo.storeOwnTransfer(batchFirst ? single : batch, credit);

    const payload = JSON.parse(repo.findByGroupId(groupId, {})[0]?.raw_data ?? '{}');
    expect(payload.own_transfer.kind).toBe('currency_exchange');
    expect(payload.own_transfer.classificationReason).toBe('ambiguous');
    expect(payload.own_transfer.purchaseBatch).toBeUndefined();
    expect(payload.own_transfer.purchaseMovementId).toBeUndefined();
    expect(payload.notify).toBe(true);
  });

  test('records external-reference evidence without retaining stale batch inference', () => {
    repo.storeOwnTransfer(batchNoticeData(['purchase', 'purchase-2'], [101, 102]), credit);
    const reference = noticeData('currency_exchange');
    const payload = JSON.parse(reference.raw_data);
    payload.own_transfer.classificationReason = 'external_reference';
    reference.raw_data = JSON.stringify(payload);

    repo.storeOwnTransfer(reference, credit);

    const saved = JSON.parse(repo.findByGroupId(groupId, {})[0]?.raw_data ?? '{}');
    expect(saved.own_transfer.classificationReason).toBe('external_reference');
    expect(saved.own_transfer.purchaseBatch).toBeUndefined();
    expect(saved.own_transfer.purchaseMovementId).toBeUndefined();
    expect(saved.notify).toBe(true);
  });

  test('does not downgrade a cohort when only member ordering changes', () => {
    repo.storeOwnTransfer(batchNoticeData(['purchase', 'purchase-2'], [101, 102]), credit);
    repo.storeOwnTransfer(batchNoticeData(['purchase-2', 'purchase'], [102, 101]), credit);
    const payload = JSON.parse(repo.findByGroupId(groupId, {})[0]?.raw_data ?? '{}');
    expect(payload.own_transfer.kind).toBe('card_conversion');
    expect(new Set(payload.own_transfer.purchaseBatch.purchaseMovementIds)).toEqual(
      new Set(['purchase', 'purchase-2']),
    );
    expect(new Set(payload.own_transfer.purchaseBatch.conversionTransactionIds)).toEqual(
      new Set([101, 102]),
    );
    expect(payload.notify).toBe(false);
  });

  test.each([
    'external_reference',
    'ambiguous',
  ])('does not erase legacy %s evidence with a later balanced cohort', (reason) => {
    const original = noticeData('currency_exchange');
    const payload = JSON.parse(original.raw_data);
    payload.own_transfer.classificationReason = reason;
    original.raw_data = JSON.stringify(payload);
    repo.storeOwnTransfer(original, credit);
    const before = repo.findByGroupId(groupId, {})[0];
    if (before === undefined) throw new Error('Expected stored transfer');

    repo.storeOwnTransfer(batchNoticeData(['purchase', 'purchase-2'], [101, 102]), credit);

    expect(repo.findByGroupId(groupId, {})).toEqual([before]);
  });

  test('refreshes an old queued notice with inferred conversion evidence before retrying', () => {
    const old = repo.insertIgnore({ ...noticeData(), status: 'skipped' });
    if (!old) throw new Error('Expected the old transfer');
    expect(repo.findUnsentOwnTransfers(connectionId)).toHaveLength(1);

    repo.storeOwnTransfer(noticeData('card_conversion', false), credit);

    const refreshed = repo.findById(old.id, groupId);
    expect(refreshed).toMatchObject({ id: old.id, status: 'skipped', telegram_message_id: null });
    expect(JSON.parse(refreshed?.raw_data ?? '{}')).toMatchObject({
      own_transfer: {
        kind: 'card_conversion',
        purchaseMovementId: 'purchase',
        from: { amount: 45 },
        to: { amount: 16 },
      },
      notify: false,
    });
    expect(repo.findByGroupId(groupId, {})).toHaveLength(1);
    expect(repo.findUnsentOwnTransfers(connectionId)).toEqual([]);
  });

  test('refreshes already delivered conversion metadata without clearing its message id', () => {
    const old = repo.insertIgnore({ ...noticeData(), status: 'skipped' });
    if (!old) throw new Error('Expected the delivered transfer');
    repo.setOwnTransferMessageId(old.id, 77);

    repo.storeOwnTransfer(noticeData('card_conversion', false), credit);
    repo.storeOwnTransfer(noticeData('card_conversion', false), credit);

    const refreshed = repo.findById(old.id, groupId);
    expect(refreshed?.telegram_message_id).toBe(77);
    expect(JSON.parse(refreshed?.raw_data ?? '{}').own_transfer.kind).toBe('card_conversion');
    expect(repo.findUnsentOwnTransfers(connectionId)).toEqual([]);
    expect(repo.findByGroupId(groupId, {})).toHaveLength(1);
  });

  test('records a successful in-flight delivery even after reclassification disables its notice', () => {
    repo.storeOwnTransfer(noticeData('transfer'), credit);
    const sending = repo.findUnsentOwnTransfers(connectionId)[0];
    if (!sending) throw new Error('Expected the queued transfer');

    repo.storeOwnTransfer(noticeData('card_conversion', false), credit);
    expect(repo.findUnsentOwnTransfers(connectionId)).toEqual([]);
    repo.setOwnTransferMessageId(sending.id, 77);

    const corrected = noticeData('currency_exchange');
    const payload = JSON.parse(corrected.raw_data);
    payload.own_transfer.classificationReason = 'external_reference';
    corrected.raw_data = JSON.stringify(payload);
    repo.storeOwnTransfer(corrected, credit);
    repo.setOwnTransferMessageId(sending.id, 99);

    expect(repo.findById(sending.id, groupId)?.telegram_message_id).toBe(77);
    expect(JSON.parse(repo.findById(sending.id, groupId)?.raw_data ?? '{}').notify).toBe(true);
    expect(repo.findUnsentOwnTransfers(connectionId)).toEqual([]);
  });

  test('preserves the original notification window when refreshing a deliberate transfer', () => {
    const old = repo.insertIgnore({ ...noticeData(), status: 'skipped' });
    if (!old) throw new Error('Expected the pending transfer');

    repo.storeOwnTransfer(noticeData('transfer', false), credit);

    expect(repo.findUnsentOwnTransfers(connectionId).map(({ id }) => id)).toEqual([old.id]);
    expect(JSON.parse(repo.findById(old.id, groupId)?.raw_data ?? '{}')).toMatchObject({
      own_transfer: { kind: 'transfer' },
      notify: true,
    });
  });

  test('does not turn a historical import into a fresh notification after reclassification', () => {
    const old = repo.insertIgnore({ ...noticeData(undefined, false), status: 'skipped' });
    if (!old) throw new Error('Expected the historical transfer');

    repo.storeOwnTransfer(noticeData('currency_exchange'), credit);

    expect(JSON.parse(repo.findById(old.id, groupId)?.raw_data ?? '{}')).toMatchObject({
      own_transfer: { kind: 'currency_exchange' },
      notify: false,
    });
    expect(repo.findUnsentOwnTransfers(connectionId)).toEqual([]);
  });

  test('retains conversion evidence across a partial scrape and the next complete scrape', () => {
    repo.storeOwnTransfer(noticeData('card_conversion', false), credit);
    const partial = noticeData('currency_exchange');
    const payload = JSON.parse(partial.raw_data);
    payload.own_transfer.classificationReason = 'unmatched';
    partial.raw_data = JSON.stringify(payload);
    repo.storeOwnTransfer(partial, credit);
    expect(repo.findUnsentOwnTransfers(connectionId)).toEqual([]);
    repo.storeOwnTransfer(noticeData('card_conversion', false), credit);

    const rows = repo.findByGroupId(groupId, {});
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0]?.raw_data ?? '{}')).toMatchObject({
      own_transfer: { kind: 'card_conversion', purchaseMovementId: 'purchase' },
      notify: false,
    });
    expect(repo.findUnsentOwnTransfers(connectionId)).toEqual([]);
  });

  for (const reason of ['external_reference', 'ambiguous'] as const) {
    test(`restores original eligibility when new ${reason} evidence contradicts an inferred conversion`, () => {
      const inferred = noticeData('card_conversion', false);
      inferred.raw_data = JSON.stringify({
        ...JSON.parse(inferred.raw_data),
        notice_eligible: true,
      });
      repo.storeOwnTransfer(inferred, credit);
      const correction = noticeData('currency_exchange', false);
      const correctedPayload = JSON.parse(correction.raw_data);
      correctedPayload.own_transfer.classificationReason = reason;
      correction.raw_data = JSON.stringify(correctedPayload);

      repo.storeOwnTransfer(correction, credit);

      const rows = repo.findUnsentOwnTransfers(connectionId);
      expect(rows).toHaveLength(1);
      const refreshed = rows[0];
      if (!refreshed) throw new Error('Expected the corrected notice');
      expect(JSON.parse(refreshed.raw_data)).toMatchObject({
        own_transfer: { kind: 'currency_exchange', classificationReason: reason },
        notify: true,
        notice_eligible: true,
      });
      repo.setOwnTransferMessageId(refreshed.id, 88);
      repo.storeOwnTransfer(correction, credit);
      expect(repo.findById(refreshed.id, groupId)?.telegram_message_id).toBe(88);
      expect(repo.findUnsentOwnTransfers(connectionId)).toEqual([]);
    });
  }

  for (const reason of ['external_reference', 'ambiguous'] as const) {
    test(`retains earlier ${reason} evidence when a later partial scrape looks uniquely matched`, () => {
      const exchange = noticeData('currency_exchange');
      const payload = JSON.parse(exchange.raw_data);
      payload.own_transfer.classificationReason = reason;
      exchange.raw_data = JSON.stringify(payload);
      repo.storeOwnTransfer(exchange, credit);

      repo.storeOwnTransfer(noticeData('card_conversion', false), credit);

      const rows = repo.findUnsentOwnTransfers(connectionId);
      expect(rows).toHaveLength(1);
      expect(JSON.parse(rows[0]?.raw_data ?? '{}')).toMatchObject({
        own_transfer: { kind: 'currency_exchange', classificationReason: reason },
        notify: true,
      });
    });
  }

  test('keeps a historical conversion silent when an external reference appears later', () => {
    const inferred = noticeData('card_conversion', false);
    inferred.raw_data = JSON.stringify({
      ...JSON.parse(inferred.raw_data),
      notice_eligible: false,
    });
    repo.storeOwnTransfer(inferred, credit);
    const correction = noticeData('currency_exchange');
    const correctedPayload = JSON.parse(correction.raw_data);
    correctedPayload.own_transfer.classificationReason = 'external_reference';
    correction.raw_data = JSON.stringify(correctedPayload);

    repo.storeOwnTransfer(correction, credit);

    const row = repo.findByGroupId(groupId, {})[0];
    expect(JSON.parse(row?.raw_data ?? '{}')).toMatchObject({
      own_transfer: { kind: 'currency_exchange', classificationReason: 'external_reference' },
      notify: false,
      notice_eligible: false,
    });
    expect(repo.findUnsentOwnTransfers(connectionId)).toEqual([]);
  });

  test('does not replace financial history when the same movement ids carry different amounts or dates', () => {
    const original = repo.insertIgnore({ ...noticeData(), status: 'skipped' });
    if (!original) throw new Error('Expected original bank history');
    const changed = { ...noticeData('card_conversion', false), amount: 50, date: '2026-03-28' };
    const payload = JSON.parse(changed.raw_data);
    payload.own_transfer.date = changed.date;
    payload.own_transfer.from.amount = 50;
    payload.own_transfer.to.amount = 18;
    changed.raw_data = JSON.stringify(payload);

    repo.storeOwnTransfer(changed, credit);

    expect(repo.findById(original.id, groupId)).toEqual(original);
  });

  test('revokes inference when different scrapes associate the same conversion with different purchases', () => {
    const first = noticeData('card_conversion', false);
    first.raw_data = JSON.stringify({ ...JSON.parse(first.raw_data), notice_eligible: true });
    repo.storeOwnTransfer(first, credit);
    const second = noticeData('card_conversion', false);
    const payload = JSON.parse(second.raw_data);
    payload.own_transfer.purchaseMovementId = 'different-purchase';
    second.raw_data = JSON.stringify(payload);

    repo.storeOwnTransfer(second, credit);

    const rows = repo.findUnsentOwnTransfers(connectionId);
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0]?.raw_data ?? '{}')).toMatchObject({
      own_transfer: { kind: 'currency_exchange', classificationReason: 'ambiguous' },
      notify: true,
      notice_eligible: true,
    });
    expect(JSON.parse(rows[0]?.raw_data ?? '{}').own_transfer.purchaseMovementId).toBeUndefined();
  });

  test('does not overwrite an ordinary skipped transaction or a mismatched transfer pair', () => {
    const skipped = repo.insertIgnore({
      ...baseTx,
      connection_id: connectionId,
      status: 'skipped',
    });
    if (!skipped) throw new Error('Expected the skipped transaction');
    repo.storeOwnTransfer(noticeData('card_conversion', false), credit);
    expect(repo.findById(skipped.id, groupId)).toEqual(skipped);

    const other = repo.insertIgnore({
      ...noticeData(),
      external_id: 'another-debit',
      status: 'skipped',
    });
    if (!other) throw new Error('Expected the other transfer');
    repo.storeOwnTransfer(
      { ...noticeData('card_conversion', false), external_id: 'another-debit' },
      { ...credit, accountId: 'other-account' },
    );
    expect(repo.findById(other.id, groupId)).toEqual(other);
  });

  test('preserves a previously confirmed debit', () => {
    const debit = repo.insertIgnore({
      ...baseTx,
      connection_id: connectionId,
      status: 'confirmed',
    });
    if (!debit) throw new Error('Expected the confirmed debit to be inserted');
    repo.storeOwnTransfer(
      { ...baseTx, connection_id: connectionId, raw_data: rawTransfer },
      credit,
    );
    expect(repo.findByGroupId(groupId, {})).toEqual([debit]);
    expect(repo.findUnsentOwnTransfers(connectionId)).toEqual([]);
  });
});
