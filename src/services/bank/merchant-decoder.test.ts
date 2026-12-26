// Merchant decoding: what leaves the bot, how Jev's choice becomes the default, what is shown.
import { beforeEach, expect, mock, test } from 'bun:test';
import { makeBankTransaction } from '../../test-utils/fixtures';
import { createMockLogger } from '../../test-utils/mocks/logger';

const logMock = createMockLogger();
mock.module('../../utils/logger.ts', () => ({ createLogger: () => logMock, logger: logMock }));
const lookup = mock(async (_input: { merchantName: string }) => ({
  status: 'researched',
  evidence: { summary: 'Wolt delivers food.', sources: ['https://wolt.com'] },
}));
mock.module('./merchant-lookup', () => ({ getMerchantEvidence: lookup }));
const round = mock(async () => ({
  text: '[{"name":"Wolt","description":"доставка еды"},{"name":"Walter","description":"гриль-ресторан"}]',
}));
mock.module('../ai/streaming', () => ({
  aiStreamRound: round,
  stripThinkingTags: (t: string) => t,
}));
type Ranked = { value: string; probability: number }[];
let ranked: Ranked = [];
const jev = mock(async (_question: { input: object }) =>
  ranked.length
    ? { status: 'decided', choice: ranked[0]?.value, ranked }
    : { status: 'unavailable', reason: 'gateway_http_500' },
);
mock.module('../ai/jev', () => ({ askJev: jev, recordJevUsage: () => {} }));
const realEnv = await import('../../config/env');
mock.module('../../config/env', () => ({ env: { ...realEnv.env, JEV_API_KEY: 'k' } }));

const { database } = await import('../../database');
const { decodeTransactionMerchant, likelyTransactionMerchant, merchantGuessLine } = await import(
  './merchant-decoder'
);
const { decodingKey, publicDescriptor } = await import('./merchant-descriptor');

const tx = makeBankTransaction({ merchant: 'WLT*BGD 2411250915', mcc: 5812 });

beforeEach(() => {
  database.exec('DELETE FROM merchant_decodings');
  database.exec('INSERT OR IGNORE INTO groups(id, telegram_group_id) VALUES (1, -1)');
  for (const m of [lookup, round, jev]) m.mockClear();
  ranked = [
    { value: '0', probability: 0.7 },
    { value: '1', probability: 0.2 },
    { value: 'unknown', probability: 0.1 },
  ];
});

test.each([
  ['BOLT.EU/O/2411250915', 'BOLT.EU/O'],
  ['PAYPAL *SPOTIFY 4029357733', 'PAYPAL *SPOTIFY'],
  ['SHOP 24', 'SHOP 24'],
  ['4111 1111 1111 1111', null],
  ['SHOP ivan@example.com', null],
  ['TRANSACTION IVAN PETROV', null],
  ['RS35 2600 0560 1001 6113 79', null],
])('publicDescriptor(%p) is %p', (raw, expected) => expect(publicDescriptor(raw)).toBe(expected));

test('the likeliest reading becomes the default and is computed once', async () => {
  await decodeTransactionMerchant(tx, 1);
  await decodeTransactionMerchant(tx, 1);
  expect(lookup.mock.calls).toEqual([[{ merchantName: 'WLT*BGD', mcc: 5812 }]] as never);
  expect(jev).toHaveBeenCalledTimes(1);
  const guess = likelyTransactionMerchant(tx, 1);
  expect(guess && merchantGuessLine(guess)).toBe('🔎 Кажется, это <b>Wolt</b> — доставка еды');
});

test('an unlikely reading is stored but not shown', async () => {
  ranked = [
    { value: 'unknown', probability: 0.6 },
    { value: '0', probability: 0.4 },
    { value: '1', probability: 0 },
  ];
  await decodeTransactionMerchant(tx, 1);
  expect(jev).toHaveBeenCalledTimes(1);
  expect(likelyTransactionMerchant(tx, 1)).toBeNull();
});

test('a transfer without an industry code never reaches the web', async () => {
  await decodeTransactionMerchant({ ...tx, mcc: null, merchant: 'IVAN PETROV' }, 1);
  expect(lookup).not.toHaveBeenCalled();
});

test('a transfer is not decoded: the other side may be a person', () => {
  expect(decodingKey('PRENOS MARKO MARKOVIC', 4829)).toBeNull();
});

test('charges of one shop share a key whatever the order number', () => {
  expect(decodingKey('WLT*BGD 2411250915', 5812)).toBe('wlt*bgd|5812');
  expect(decodingKey('WLT*BGD 2512260101', 5812)).toBe('wlt*bgd|5812');
});

test('a failed ranking shows nothing and is not paid for again right away', async () => {
  ranked = [];
  await decodeTransactionMerchant(tx, 1);
  expect(likelyTransactionMerchant(tx, 1)).toBeNull();
  await decodeTransactionMerchant(tx, 1);
  expect(jev).toHaveBeenCalledTimes(1);
});
