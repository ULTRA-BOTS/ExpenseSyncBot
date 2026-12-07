// Synthetic purpose feedback and confirmed-series precedence regression tests.
import { expect, test } from 'bun:test';
import { analyze, series, tx } from './subscription-test-fixtures';
import type { BankPaymentFeedback } from './subscription-types';

const manual: BankPaymentFeedback = {
  connectionId: 1,
  accountId: 'card-a',
  merchantKey: 'mobile topup',
  currency: 'USD',
  externalId: 'bank-1',
  sourceDate: '2026-01-03',
  observedAt: '2026-01-04T10:00:00Z',
  purpose: 'manual',
};

test.each([
  ['America/Los_Angeles', '2026-03-04T02:00:00Z', '2026-03-03', true],
  ['Asia/Tokyo', '2026-03-03T15:30:00Z', '2026-03-03', false],
] as const)('purpose observation follows the %s calendar at a UTC day boundary', (timezone, observedAt, asOf, visible) => {
  const feedback = {
    ...manual,
    merchantKey: 'example software',
    sourceDate: '2026-03-03',
    observedAt,
  };
  const result = analyze([tx(1, '2026-03-03', 20)], {
    asOf,
    month: '2026-03',
    timezone,
    paymentFeedback: [feedback],
  });
  expect(result.subscriptions.some((item) => item.kind === 'manual_payment')).toBe(visible);
});

test('a scoped top-up answer can apply from the next local day after UTC midnight', () => {
  const result = analyze([tx(1, '2026-03-03', 20), tx(2, '2026-03-04', 30)], {
    asOf: '2026-03-04',
    month: '2026-03',
    timezone: 'America/Los_Angeles',
    paymentFeedback: [
      {
        ...manual,
        merchantKey: 'example software',
        sourceDate: '2026-03-03',
        observedAt: '2026-03-04T02:00:00Z',
      },
    ],
  });
  expect(result.subscriptions.find((item) => item.transactionIds.includes(2))?.kind).toBe(
    'manual_payment',
  );
});
test('explicit manual top-ups remain expenses without being learned as subscription schedules', () => {
  const transactions = [
    tx(1, '2026-01-03', 12, { merchant: 'Mobile Topup', mcc: 4814 }),
    tx(2, '2026-02-17', 18, { merchant: 'Mobile Topup', mcc: 4814 }),
    tx(3, '2026-03-24', 21, { merchant: 'Mobile Topup', mcc: 4814 }),
    tx(4, '2026-03-25', 25, { merchant: 'Mobile Topup other', mcc: 4814 }),
  ];
  const result = analyze(transactions, { paymentFeedback: [manual] });
  expect(result.subscriptions.map((c) => [c.kind, c.transactionIds])).toEqual([
    ['manual_payment', [1]],
    ['manual_payment', [2]],
    ['manual_payment', [3]],
  ]);
  expect(result.monthly.find((c) => c.transactionIds.includes(3))?.amount).toBe(21);
  expect(result.subscriptions.every((c) => !c.purposeQuestion)).toBe(true);
});
test('manual scope does not leak across accounts, descriptors or dates before user confirmation', () => {
  const transactions = [
    tx(1, '2026-01-03', 12, { merchant: 'Mobile Topup', mcc: 4814 }),
    tx(2, '2026-02-17', 18, { merchant: 'Mobile Topup', mcc: 4814 }),
  ];
  const future = { ...manual, observedAt: '2026-03-01' };
  expect(
    analyze(transactions, { paymentFeedback: [future], asOf: '2026-02-20', month: '2026-02' })
      .subscriptions,
  ).toEqual([]);
  expect(
    analyze(transactions, { paymentFeedback: [{ ...manual, accountId: 'card-b' }] }).subscriptions,
  ).toEqual([]);
});
test('one-off decisions only apply to one payment; they do not suppress the merchant month-end total', () => {
  const transactions = [tx(1, '2026-03-01', 22), tx(2, '2026-03-23', 24)];
  const answer: BankPaymentFeedback = {
    ...manual,
    merchantKey: 'example software',
    sourceDate: '2026-03-01',
    observedAt: '2026-03-02',
    purpose: 'one_off',
  };
  const result = analyze(transactions, { paymentFeedback: [answer] });
  expect(result.subscriptions.map((c) => [c.kind, c.transactionIds])).toEqual([['one_off', [1]]]);
  expect(result.monthly[0]?.amount).toBe(46);
});
test('known subscription purpose supports the next regular charge without inventing a contract link', () => {
  const transactions = [tx(1, '2026-01-03'), tx(2, '2026-02-03')];
  const result = analyze(transactions, {
    paymentFeedback: [{ ...manual, merchantKey: 'example software', purpose: 'subscription' }],
  });
  expect(result.subscriptions.find((c) => c.transactionIds.includes(2))).toMatchObject({
    kind: 'subscription',
    recurrenceSource: 'calendar',
    purposeQuestion: true,
  });
});
test('a missed monthly cycle does not erase fixed-price evidence; off-phase purchases do not qualify', () => {
  const transactions = [tx(1, '2026-01-03'), tx(2, '2026-03-03'), tx(3, '2026-04-03')];
  const result = analyze(transactions);
  expect(result.subscriptions.find((c) => c.transactionIds.includes(3))).toMatchObject({
    kind: 'subscription',
    purposeQuestion: true,
  });
  const noisy = analyze([...transactions, tx(4, '2026-02-17')]);
  expect(noisy.subscriptions.some((c) => c.transactionIds.includes(3))).toBe(false);
});

test.each([
  ['2026-01-31', '2026-03-31', '2026-05-01'],
  ['2025-10-31', '2025-12-31', '2026-02-01'],
  ['2025-12-01', '2026-02-01', '2026-02-28'],
  ['2025-11-30', '2026-01-30', '2026-03-01'],
])('a missed cycle keeps its nominal calendar when booking crosses a month boundary: %s, %s, %s', (first, previous, current) => {
  const result = analyze([tx(1, first), tx(2, previous), tx(3, current)], {
    asOf: current,
    month: current.slice(0, 7),
  });
  const candidate = result.subscriptions.find((item) => item.transactionIds.includes(3));
  expect(candidate).toMatchObject({
    kind: 'subscription',
    recurrenceSource: 'calendar',
    purposeQuestion: true,
    evidenceTransactionIds: [1, 2, 3],
  });
  expect(candidate?.seriesKey).toBeUndefined();
});

test.each([
  '2026-02-15',
  '2026-03-30',
])('a rolled gapped calendar still rejects an extra equal-price purchase on %s', (extra) => {
  const result = analyze(
    [tx(1, '2026-01-31'), tx(2, '2026-03-31'), tx(3, '2026-05-01'), tx(4, extra)],
    { asOf: '2026-05-01', month: '2026-05' },
  );
  expect(result.subscriptions.some((item) => item.transactionIds.includes(3))).toBe(false);
});

test('a rolled gapped calendar does not extend the three-day booking tolerance', () => {
  const result = analyze([tx(1, '2026-01-31'), tx(2, '2026-03-31'), tx(3, '2026-05-04')], {
    asOf: '2026-05-04',
    month: '2026-05',
  });
  expect(result.subscriptions.some((item) => item.transactionIds.includes(3))).toBe(false);
});

test('generic provider metadata asks about plausible plan changes, not cheap API refills', () => {
  const transactions = [
    tx(1, '2026-01-03', 100, { merchant: 'ACME SOFTWARE SUB' }),
    tx(2, '2026-02-03', 100, { merchant: 'ACME SOFTWARE SUB' }),
    tx(3, '2026-02-15', 10, { merchant: 'ACME' }),
    tx(4, '2026-02-16', 10, { merchant: 'ACME' }),
    tx(5, '2026-02-17', 160, { merchant: 'ACME' }),
  ];
  const result = analyze(transactions);
  expect(
    result.subscriptions.some((c) => c.transactionIds.includes(3) || c.transactionIds.includes(4)),
  ).toBe(false);
  expect(result.subscriptions.find((c) => c.transactionIds.includes(5))).toMatchObject({
    kind: 'possible_subscription',
    purposeQuestion: true,
  });
  expect(result.subscriptions.find((c) => c.transactionIds.includes(5))?.seriesKey).toBeUndefined();
});
test('a period suffix on a digital service is an explicit question, not an asserted contract', () => {
  const result = analyze([tx(1, '2026-03-05', 21, { merchant: 'Example service 01M', mcc: 5818 })]);
  expect(result.subscriptions[0]).toMatchObject({
    kind: 'possible_subscription',
    purposeQuestion: true,
  });
  expect(result.subscriptions[0]?.intervalMonths).toBeUndefined();
});

test('feedback ordering uses real timestamps rather than timezone offset text', () => {
  const transactions = [
    tx(1, '2026-01-03', 12, { merchant: 'Mobile Topup' }),
    tx(2, '2026-02-03', 14, { merchant: 'Mobile Topup' }),
    tx(3, '2026-04-03', 16, { merchant: 'Mobile Topup' }),
  ];
  const result = analyze(transactions, {
    paymentFeedback: [
      { ...manual, observedAt: '2026-03-01T12:00:00Z' },
      {
        ...manual,
        externalId: 'bank-2',
        sourceDate: '2026-02-03',
        observedAt: '2026-03-01T13:00:00+02:00',
        purpose: 'subscription',
      },
    ],
  });
  expect(result.subscriptions.find((c) => c.transactionIds.includes(3))?.kind).toBe(
    'manual_payment',
  );
});
test('gapped monthly detection cannot borrow an annual subscription payment', () => {
  const result = analyze([tx(1, '2026-01-03'), tx(2, '2026-03-03'), tx(3, '2026-04-03')], {
    confirmedSeries: [
      {
        ...series,
        intervalMonths: 12,
        lastTransactionDate: '2026-01-03',
        sourceExternalId: 'bank-1',
      },
    ],
  });
  expect(
    result.subscriptions.some((c) => c.transactionIds.includes(3) && c.kind === 'subscription'),
  ).toBe(false);
});

const providerTopUp: BankPaymentFeedback = {
  ...manual,
  merchantKey: 'example software',
  sourceDate: '2026-02-17',
  observedAt: '2026-02-18T10:00:00Z',
};

test('an inherited manual answer preserves confirmed monthly renewals and their continuation', () => {
  const result = analyze([tx(1, '2026-02-17', 12), tx(2, '2026-03-03'), tx(3, '2026-04-03')], {
    paymentFeedback: [providerTopUp],
    confirmedSeries: [series],
  });
  expect(result.subscriptions.find((c) => c.transactionIds.includes(1))?.kind).toBe(
    'manual_payment',
  );
  for (const id of [2, 3]) {
    expect(result.subscriptions.find((c) => c.transactionIds.includes(id))).toMatchObject({
      kind: 'subscription',
      seriesKey: series.key,
      recurrenceSource: 'confirmed',
      purposeQuestion: false,
    });
  }
});

test('an exact manual answer still overrides a coinciding confirmed renewal', () => {
  const result = analyze([tx(2, '2026-03-03')], {
    confirmedSeries: [series],
    paymentFeedback: [
      providerTopUp,
      {
        ...providerTopUp,
        externalId: 'bank-2',
        sourceDate: '2026-03-03',
        observedAt: '2026-03-04T10:00:00Z',
      },
    ],
  });
  expect(result.subscriptions[0]).toMatchObject({
    kind: 'manual_payment',
    purposeQuestion: false,
  });
  expect(result.subscriptions[0]?.seriesKey).toBeUndefined();
});

test('ordinary future top-ups stay manual outside a confirmed billing window', () => {
  const result = analyze([tx(2, '2026-03-17', 18)], {
    confirmedSeries: [series],
    paymentFeedback: [providerTopUp],
  });
  expect(result.subscriptions[0]).toMatchObject({
    kind: 'manual_payment',
    purposeQuestion: false,
  });
  expect(result.subscriptions[0]?.seriesKey).toBeUndefined();
});

test('an inherited manual answer cannot conceal a changed price on a confirmed billing date', () => {
  const result = analyze([tx(2, '2026-03-03', 18)], {
    confirmedSeries: [series],
    paymentFeedback: [providerTopUp],
  });
  expect(result.subscriptions[0]).toMatchObject({
    kind: 'amount_change',
    seriesKey: series.key,
    expectedAmount: 24,
    amount: 18,
    purposeQuestion: true,
  });
});

test('competing confirmed renewals ask instead of inheriting manual purpose or choosing a series', () => {
  const result = analyze([tx(2, '2026-03-04')], {
    confirmedSeries: [
      series,
      { ...series, key: 'confirmed-b', anchorDay: 5, lastTransactionDate: '2026-02-05' },
    ],
    paymentFeedback: [providerTopUp],
  });
  expect(result.subscriptions[0]).toMatchObject({
    kind: 'subscription',
    relatedSeriesKeys: ['confirmed-a', 'confirmed-b'],
    purposeQuestion: true,
  });
  expect(result.subscriptions[0]?.seriesKey).toBeUndefined();
  expect(result.subscriptions[0]?.anchorDay).toBeUndefined();
});

test('a changed price shared by several due subscriptions asks without inventing an off-cycle charge', () => {
  const result = analyze([tx(2, '2026-03-03', 32)], {
    confirmedSeries: [series, { ...series, key: 'confirmed-b', expectedAmount: 40 }],
    paymentFeedback: [providerTopUp],
  });
  expect(result.subscriptions[0]).toMatchObject({
    kind: 'amount_change',
    relatedSeriesKeys: ['confirmed-a', 'confirmed-b'],
    purposeQuestion: true,
  });
  expect(result.subscriptions[0]?.seriesKey).toBeUndefined();
  expect(result.subscriptions[0]?.expectedAmount).toBeUndefined();
});

test('a unique native-price match preserves the correct one of several due subscriptions', () => {
  const result = analyze([tx(2, '2026-03-03', 40)], {
    confirmedSeries: [series, { ...series, key: 'confirmed-b', expectedAmount: 40 }],
    paymentFeedback: [providerTopUp],
  });
  expect(result.subscriptions[0]).toMatchObject({
    kind: 'subscription',
    seriesKey: 'confirmed-b',
    purposeQuestion: false,
  });
});

test('ambiguous known renewals expose concrete existing-series choices without selecting one', () => {
  const result = analyze([tx(2, '2026-03-03', 32)], {
    confirmedSeries: [series, { ...series, key: 'confirmed-b', expectedAmount: 40 }],
  });
  expect(result.subscriptions[0]?.relatedSeriesOptions).toEqual([
    {
      key: 'confirmed-a',
      connectionId: 1,
      accountId: 'card-a',
      merchantKey: 'example software',
      currency: 'USD',
      expectedAmount: 24,
      anchorDay: 3,
      intervalMonths: 1,
      lastTransactionDate: '2026-02-03',
    },
    {
      key: 'confirmed-b',
      connectionId: 1,
      accountId: 'card-a',
      merchantKey: 'example software',
      currency: 'USD',
      expectedAmount: 40,
      anchorDay: 3,
      intervalMonths: 1,
      lastTransactionDate: '2026-02-03',
    },
  ]);
  expect(result.subscriptions[0]?.seriesKey).toBeUndefined();
});
test('learned existing-series choices retain actual identities and calendar evidence', () => {
  const result = analyze([
    tx(1, '2026-01-03'),
    tx(2, '2026-01-17', 49),
    tx(3, '2026-02-03'),
    tx(4, '2026-02-17', 49),
    tx(5, '2026-03-03'),
    tx(6, '2026-03-17', 49),
    tx(7, '2026-03-24', 35),
  ]);
  const extra = result.subscriptions.find((candidate) => candidate.transactionIds.includes(7));
  expect(extra?.kind).toBe('off_cycle');
  expect(
    extra?.relatedSeriesOptions?.map((option) => [
      option.expectedAmount,
      option.anchorDay,
      option.intervalMonths,
      option.lastTransactionDate,
    ]),
  ).toEqual([
    [24, 3, 1, '2026-03-03'],
    [49, 17, 1, '2026-03-17'],
  ]);
  expect(extra?.relatedSeriesOptions?.map((option) => option.key)).toEqual(
    extra?.relatedSeriesKeys,
  );
  expect(extra?.seriesKey).toBeUndefined();
});
