// Tests for linking TBC conversions to the purchases they paid for.
import { describe, expect, test } from 'bun:test';
import type { BankTransaction } from '../../database/types';
import { makeBankTransaction } from '../../test-utils/fixtures';
import { isAwaitingPurchase, matchCardSettlements } from './card-settlement';

function conversion(id: number, sequence: number, amount: number, reason = 'unmatched') {
  return makeBankTransaction({
    id,
    external_id: `d_${sequence}`,
    status: 'skipped',
    created_at: '2026-12-15 12:00:05',
    raw_data: JSON.stringify({
      own_transfer: {
        kind: 'currency_exchange',
        classificationReason: reason,
        from: { accountId: 'eur', externalId: `d_${sequence}`, amount: 1, currency: 'EUR' },
        to: { accountId: 'usd', externalId: `c_${sequence}`, amount, currency: 'USD' },
      },
    }),
  });
}

function purchase(
  id: number,
  sequence: number,
  amount: number,
  overrides: Partial<BankTransaction> = {},
) {
  return makeBankTransaction({
    id,
    external_id: `d_${sequence}`,
    account_id: 'usd',
    amount,
    currency: 'USD',
    ...overrides,
  });
}

const FX = 20_000_000_000;

describe('matchCardSettlements', () => {
  test('links an equal purchase posted seconds away, whatever its title says', () => {
    expect(matchCardSettlements([conversion(1, FX, 64.1)], [purchase(2, FX - 638, 64.1)])).toEqual([
      { conversionId: 1, purchaseMovementId: `d_${FX - 638}`, partial: false },
    ]);
  });

  test('ignores an equal purchase from another time', () => {
    expect(
      matchCardSettlements([conversion(1, FX, 64.1)], [purchase(2, FX - 9_800_000, 64.1)]),
    ).toEqual([]);
  });

  test('links a conversion that covered only the missing part of the price', () => {
    expect(matchCardSettlements([conversion(1, FX, 30)], [purchase(2, FX - 348, 80)])).toEqual([
      { conversionId: 1, purchaseMovementId: `d_${FX - 348}`, partial: true },
    ]);
  });

  test('pairs equal amounts before nearer larger purchases', () => {
    const links = matchCardSettlements(
      [conversion(1, FX, 12), conversion(2, FX + 10, 25)],
      [purchase(3, FX - 52, 25), purchase(4, FX - 900, 12)],
    );
    expect(links).toHaveLength(2);
    expect(links).toContainEqual({
      conversionId: 1,
      purchaseMovementId: `d_${FX - 900}`,
      partial: false,
    });
    expect(links).toContainEqual({
      conversionId: 2,
      purchaseMovementId: `d_${FX - 52}`,
      partial: false,
    });
  });

  test('gives each of several equal conversions its own purchase and leaves the extra one', () => {
    const conversions = [1, 2, 3].map((id) => conversion(id, FX + id * 50, 15, 'ambiguous'));
    const purchases = [11, 12].map((id) => purchase(id, FX - id * 20, 15));
    const links = matchCardSettlements(conversions, purchases);
    expect(links).toHaveLength(2);
    expect(new Set(links.map((link) => link.purchaseMovementId)).size).toBe(2);
  });

  test('never explains an exchange the user ordered', () => {
    expect(
      matchCardSettlements(
        [conversion(1, FX, 64.1, 'external_reference')],
        [purchase(2, FX - 638, 64.1)],
      ),
    ).toEqual([]);
  });

  test.each([
    ['another account', { account_id: 'virtual-usd' }],
    ['another currency', { currency: 'GEL' }],
    ['a smaller price', { amount: 64.09 }],
    ['an unbooked hold', { external_id: 'MTc5Nzk=' }],
  ])('rejects %s', (_name, overrides) => {
    expect(
      matchCardSettlements(
        [conversion(1, FX, 64.1)],
        [purchase(2, FX - 638, 64.1, overrides as Partial<BankTransaction>)],
      ),
    ).toEqual([]);
  });
});

describe('isAwaitingPurchase', () => {
  const row = conversion(1, FX, 64.1);

  test('waits two hours from the moment the conversion was stored', () => {
    expect(isAwaitingPurchase(row, new Date('2026-12-15T14:00:04Z'))).toBe(true);
    expect(isAwaitingPurchase(row, new Date('2026-12-15T14:00:05Z'))).toBe(false);
  });

  test('does not delay an exchange the user ordered', () => {
    const ordered = conversion(1, FX, 64.1, 'external_reference');
    expect(isAwaitingPurchase(ordered, new Date('2026-12-15T12:01:00Z'))).toBe(false);
  });
});
