// Real SQLite checks for bank booking transitions and preserved accounting links.

import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, expect, test } from 'bun:test';
import assert from 'node:assert/strict';
import { bankOriginalAmount } from '../../services/bank/subscription-data';
import { createTestDb } from '../../test-utils/db';
import { bankCardDeliveryMigration } from '../migrations/bank-card-delivery';
import { BankTransactionsRepository } from './bank-transactions.repository';

let db: Database;
let repo: BankTransactionsRepository;
beforeEach(() => {
  db = createTestDb();
  db.exec(`INSERT INTO groups(id, telegram_group_id) VALUES(1,-1001);
    INSERT INTO bank_connections(id,group_id,bank_name,display_name,status) VALUES(1,1,'test','Test','active');`);
  repo = new BankTransactionsRepository(db);
});
afterEach(() => db.close());

function data(hold: boolean | null) {
  return {
    connection_id: 1,
    external_id: 'stable-operation',
    account_id: 'card',
    date: '2026-11-25',
    amount: 20,
    currency: 'USD',
    sign_type: 'debit' as const,
    status: 'pending' as const,
    merchant: 'Example',
    raw_data: JSON.stringify({ hold }),
    invoice_amount: 18,
    invoice_currency: 'EUR',
  };
}

test('a late hold becomes booked once without replacing the operation ID', () => {
  const held = repo.storeEvidence(data(true), '2026-11-25T10:00:00Z');
  assert(held);
  expect(held.booked_at).toBeNull();
  const booked = repo.storeEvidence(data(false), '2026-12-04T10:00:00Z');
  assert(booked);
  expect(booked.id).toBe(held.id);
  expect(booked.booked_at).toBe('2026-12-04T10:00:00Z');
  expect(booked.invoice_amount).toBe(18);
  expect(repo.storeEvidence(data(false), '2026-12-04T10:30:00Z')).toBeNull();
  expect(repo.findById(held.id, 1)?.booked_at).toBe('2026-12-04T10:00:00Z');
});

test('unknown state never becomes booked and a stale hold cannot undo settlement', () => {
  const unknown = repo.storeEvidence(data(null), '2026-11-25T10:00:00Z');
  assert(unknown);
  expect(unknown.booked_at).toBeNull();
  repo.storeEvidence(data(false), '2026-12-04T10:00:00Z');
  expect(repo.storeEvidence(data(true), '2026-12-04T11:00:00Z')).toBeNull();
  expect(JSON.parse(repo.findById(unknown.id, 1)?.raw_data ?? '{}').hold).toBe(false);
});

test('bank refresh preserves an already recorded expense and its links', () => {
  db.exec(`INSERT INTO users(id,telegram_id,group_id) VALUES(1,10,1);
    INSERT INTO expenses(id,group_id,user_id,date,category,comment,amount,currency,eur_amount)
    VALUES(1,1,1,'2026-11-25','Tools','Example',20,'USD',18);`);
  const tx = repo.storeEvidence(data(false), '2026-11-25T10:00:00Z');
  assert(tx);
  repo.setMatchedExpense(tx.id, 1, 1);
  repo.updateStatus(tx.id, 1, 'confirmed');
  repo.storeEvidence({ ...data(false), amount: 21 }, '2026-12-04T10:00:00Z');
  expect(repo.findById(tx.id, 1)).toMatchObject({
    amount: 20,
    matched_expense_id: 1,
    status: 'confirmed',
  });
});

test('historical snapshots remain ineligible for live delivery, while their held rows can later settle live', () => {
  const historical = repo.storeEvidence(data(false), '2026-12-04T10:00:00Z', 'historical');
  assert(historical);
  expect(historical.booking_origin).toBe('historical');
  repo.storeEvidence(data(false), '2026-12-04T10:30:00Z', 'live');
  expect(repo.findById(historical.id, 1)?.booking_origin).toBe('historical');
  const hold = { ...data(true), external_id: 'historical-held' };
  const held = repo.storeEvidence(hold, '2026-12-04T10:00:00Z', 'historical');
  assert(held);
  const booked = repo.storeEvidence(
    { ...hold, raw_data: '{"hold":false}' },
    '2026-12-05T10:00:00Z',
    'live',
  );
  assert(booked);
  expect(booked).toMatchObject({
    id: held.id,
    booking_origin: 'live',
    booked_at: '2026-12-05T10:00:00Z',
  });
});

test('held refunds refresh their booked evidence without reopening expense actions', () => {
  const heldData = {
    ...data(true),
    external_id: 'refund-1',
    sign_type: 'credit' as const,
    status: 'skipped_reversal' as const,
    amount: 5,
    invoice_amount: 4.5,
    raw_data: JSON.stringify({ hold: true, refund_of_external_id: 'stable-operation' }),
  };
  const held = repo.storeEvidence(heldData, '2026-11-26T10:00:00Z');
  if (!held) throw new Error('Expected held refund');
  const booked = repo.storeEvidence(
    {
      ...heldData,
      amount: 6,
      invoice_amount: 5.4,
      raw_data: JSON.stringify({ hold: false, refund_of_external_id: 'stable-operation' }),
    },
    '2026-12-04T10:00:00Z',
  );
  expect(booked).toMatchObject({
    id: held.id,
    status: 'skipped_reversal',
    amount: 6,
    booked_at: '2026-12-04T10:00:00Z',
  });
  expect(JSON.parse(repo.findById(held.id, 1)?.raw_data ?? '{}')).toMatchObject({
    hold: false,
    refund_of_external_id: 'stable-operation',
  });
});

test('economic corrections invalidate old card buttons, while metadata refreshes do not', () => {
  const tx = repo.storeEvidence(data(false), '2026-11-25T10:00:00Z');
  if (!tx) throw new Error('Expected debit');
  repo.setTelegramMessageId(tx.id, 700);
  const corrected = repo.storeEvidence({ ...data(false), amount: 25 }, '2026-12-04T10:00:00Z');
  expect(corrected).toMatchObject({ amount: 25, telegram_message_id: 700, evidence_revision: 1 });
  repo.storeEvidence(
    { ...data(false), amount: 25, raw_data: '{"hold":false,"bank_note":"updated"}' },
    '2026-12-04T10:30:00Z',
  );
  expect(repo.findById(tx.id, 1)?.evidence_revision).toBe(1);
});

test('a pending debit corrected to credit retires expense actions with the same bank identity', () => {
  const debit = repo.storeEvidence(data(false), '2026-11-25T10:00:00Z');
  assert(debit);
  repo.setTelegramMessageId(debit.id, 700);
  const corrected = repo.storeEvidence(
    {
      ...data(false),
      sign_type: 'credit',
      status: 'skipped_reversal',
    },
    '2026-12-04T10:00:00Z',
  );
  expect(corrected).toMatchObject({
    id: debit.id,
    sign_type: 'credit',
    status: 'skipped_reversal',
    telegram_message_id: 700,
    evidence_revision: 1,
  });
  expect(repo.findPendingByConnectionId(1)).toEqual([]);
});

test('a credit correction also retires an unlinked debit while its comment is being edited', () => {
  const debit = repo.storeEvidence(data(false), '2026-11-25T10:00:00Z');
  assert(debit);
  repo.setEditInProgress(debit.id, true);
  repo.setAwaitingComment(debit.id, true);
  repo.storeEvidence(
    {
      ...data(false),
      sign_type: 'credit',
      status: 'skipped_reversal',
    },
    '2026-12-04T10:00:00Z',
  );
  expect(repo.findById(debit.id, 1)).toMatchObject({
    sign_type: 'credit',
    status: 'skipped_reversal',
    edit_in_progress: 0,
    awaiting_comment: 0,
    matched_expense_id: null,
    matched_receipt_id: null,
  });
});

test('automatic summary claims are durable, idempotent and do not masquerade as individual cards', () => {
  db.exec('UPDATE groups SET bank_cards_enabled = 1 WHERE id = 1');
  const tx = repo.storeEvidence(data(false), '2026-11-25T10:00:00Z');
  assert(tx);
  expect(repo.claimAutomaticCards(1, [tx])).toHaveLength(1);
  expect(repo.claimAutomaticCards(1, [tx])).toEqual([]);
  repo.finishAutomaticCards(1, [tx.id], 700, true);
  repo.finishAutomaticCards(1, [tx.id], 701, true);
  expect(repo.findById(tx.id, 1)).toMatchObject({
    card_delivery_state: 'sent',
    card_summary_message_id: 700,
    telegram_message_id: null,
  });
  expect(repo.findPendingByConnectionId(1)).toHaveLength(1);
});

test('unknown automatic sends never reclaim while a later explicit individual delivery is retained', () => {
  db.exec('UPDATE groups SET bank_cards_enabled = 1 WHERE id = 1');
  const tx = repo.storeEvidence(data(false), '2026-11-25T10:00:00Z');
  assert(tx);
  expect(repo.claimAutomaticCards(1, [tx])).toHaveLength(1);
  repo.finishAutomaticCards(1, [tx.id], null, true);
  expect(repo.claimAutomaticCards(1, [tx])).toEqual([]);
  expect(repo.findById(tx.id, 1)?.card_delivery_state).toBe('unknown');
  repo.setTelegramMessageId(tx.id, 701);
  expect(repo.findById(tx.id, 1)).toMatchObject({
    card_delivery_state: 'sent',
    telegram_message_id: 701,
  });
});

test('automatic claims reject changed evidence, holds, user edits and disabled delivery', () => {
  const tx = repo.storeEvidence(data(false), '2026-11-25T10:00:00Z');
  assert(tx);
  expect(repo.claimAutomaticCards(1, [tx])).toEqual([]);
  db.exec('UPDATE groups SET bank_cards_enabled = 1 WHERE id = 1');
  const changed = repo.storeEvidence({ ...data(false), amount: 21 }, '2026-11-25T11:00:00Z');
  assert(changed);
  expect(repo.claimAutomaticCards(1, [tx])).toEqual([]);
  repo.setEditInProgress(tx.id, true);
  expect(repo.claimAutomaticCards(1, [changed])).toEqual([]);
  const held = repo.storeEvidence(
    { ...data(true), external_id: 'held-delivery' },
    '2026-11-25T12:00:00Z',
  );
  assert(held);
  expect(repo.claimAutomaticCards(1, [held])).toEqual([]);
});

test('delivery migration keeps disabled backlog eligible and holds prior untracked prefills', () => {
  const backlog = repo.storeEvidence(data(false), '2026-11-25T10:00:00Z');
  const prior = repo.storeEvidence(
    { ...data(false), external_id: 'prior-summary' },
    '2026-11-25T10:00:00Z',
  );
  const delivered = repo.storeEvidence(
    { ...data(false), external_id: 'prior-card' },
    '2026-11-25T10:00:00Z',
  );
  assert(backlog && prior && delivered);
  repo.setPrefill(prior.id, 'Tools', '');
  repo.setTelegramMessageId(delivered.id, 700);
  db.exec(
    'ALTER TABLE bank_transactions DROP COLUMN card_delivery_state; ALTER TABLE bank_transactions DROP COLUMN card_summary_message_id',
  );
  bankCardDeliveryMigration.up(db);
  expect(repo.findById(backlog.id, 1)?.card_delivery_state).toBe('pending');
  expect(repo.findById(prior.id, 1)?.card_delivery_state).toBe('unknown');
  expect(repo.findById(delivered.id, 1)?.card_delivery_state).toBe('sent');
});

test.each([
  { invoice_amount: null, invoice_currency: 'GBP', raw: { invoice_currency: 'GBP' } },
  { invoice_amount: 200, invoice_currency: null, raw: { invoice_sum: 200 } },
])('invoice refresh never joins an incomplete incoming pair to old raw evidence: %j', (partial) => {
  const initial = repo.storeEvidence(
    {
      ...data(false),
      amount: 100,
      currency: 'EUR',
      invoice_amount: 110,
      invoice_currency: 'USD',
      raw_data: '{"hold":false,"invoice_sum":110,"invoice_currency":"USD","bank_note":"keep"}',
    },
    '2026-11-25T10:00:00Z',
  );
  assert(initial);
  repo.storeEvidence(
    {
      ...data(false),
      amount: 100,
      currency: 'EUR',
      invoice_amount: partial.invoice_amount,
      invoice_currency: partial.invoice_currency,
      raw_data: JSON.stringify({ hold: false, ...partial.raw }),
    },
    '2026-11-26T10:00:00Z',
  );
  const actual = repo.findById(initial.id, 1);
  assert(actual);
  expect(bankOriginalAmount(actual)).toEqual({ amount: 100, currency: 'EUR' });
  const raw = JSON.parse(actual.raw_data);
  expect(raw.bank_note).toBe('keep');
  expect(raw.invoice_sum).toBe(partial.raw.invoice_sum);
  expect(raw.invoice_currency).toBe(partial.raw.invoice_currency);
});

test('a corrected account currency clears stale raw original invoice evidence', () => {
  const initial = repo.storeEvidence(
    {
      ...data(false),
      amount: 100,
      currency: 'EUR',
      invoice_amount: 110,
      invoice_currency: 'USD',
      raw_data: '{"hold":false,"invoice_sum":110,"invoice_currency":"USD"}',
    },
    '2026-11-25T10:00:00Z',
  );
  assert(initial);
  repo.storeEvidence(
    {
      ...data(false),
      amount: 105,
      currency: 'USD',
      invoice_amount: null,
      invoice_currency: null,
      raw_data: '{"hold":false}',
    },
    '2026-11-26T10:00:00Z',
  );
  const actual = repo.findById(initial.id, 1);
  assert(actual);
  expect(bankOriginalAmount(actual)).toEqual({ amount: 105, currency: 'USD' });
  expect(JSON.parse(actual.raw_data)).toEqual({ hold: false });
});

test('merchant correction clears an old alias but unchanged merchant retains its approved alias', () => {
  const initial = repo.storeEvidence(
    { ...data(false), merchant: 'Old Provider', merchant_normalized: 'Approved old provider' },
    '2026-11-25T10:00:00Z',
  );
  assert(initial);
  repo.storeEvidence(
    { ...data(false), merchant: 'Old Provider', merchant_normalized: null },
    '2026-11-26T10:00:00Z',
  );
  expect(repo.findById(initial.id, 1)?.merchant_normalized).toBe('Approved old provider');
  repo.storeEvidence(
    { ...data(false), merchant: 'Corrected Provider', merchant_normalized: null },
    '2026-11-27T10:00:00Z',
  );
  expect(repo.findById(initial.id, 1)).toMatchObject({
    merchant: 'Corrected Provider',
    merchant_normalized: null,
    evidence_revision: 1,
  });
});
