// Financial representation regressions are synthetic; no private bank amounts are used.
import { describe, expect, it } from 'bun:test';
import { account, analyze, expense, tx } from './subscription-test-fixtures';

describe('bank proposal financial representations', () => {
  it('flags an existing manual expense in actual bank settlement currency for review', () => {
    const payment = tx(1, '2026-03-05', 20, {
      currency: 'EUR',
      invoice_amount: 24,
      invoice_currency: 'USD',
    });
    const result = analyze([payment], {
      expenses: [
        { ...expense(101, 20, '2026-03-06', 'Example Software renewal'), currency: 'EUR' },
      ],
    });
    expect(result.monthly[0]).toMatchObject({
      amount: 24,
      currency: 'USD',
      eurAmount: 20,
      reviewRequired: true,
      possibleExpenseIds: [101],
      transactionIds: [1],
      matchedTransactionIds: [],
    });
  });

  it('flags manual EUR amounts from exact linked bank conversion evidence', () => {
    const result = analyze(
      [
        tx(1, '2026-03-05', 2300, {
          currency: 'RSD',
          invoice_amount: 24,
          invoice_currency: 'USD',
        }),
      ],
      {
        settlementEvidence: [
          {
            connectionId: 1,
            externalId: 'bank-1',
            currency: 'EUR',
            amount: 20,
            date: '2026-03-05',
            source: 'synthetic purchase link',
          },
        ],
        expenses: [
          { ...expense(102, 20, '2026-03-06', 'Example Software renewal'), currency: 'EUR' },
        ],
      },
    );
    expect(result.monthly[0]).toMatchObject({
      eurAmount: 20,
      reviewRequired: true,
      possibleExpenseIds: [102],
      possibleMatches: [{ transactionId: 1, expenseIds: [102] }],
    });
  });

  it('qualifies each monthly residual source by its connection as well as external ID', () => {
    const first = tx(1, '2026-03-05', 24, { external_id: 'shared-external' });
    const second = tx(2, '2026-03-05', 24, { external_id: 'shared-external', connection_id: 2 });
    const accounts = [account, { ...account, id: 2, connection_id: 2 }];
    const firstKey = analyze([first], { accounts }).monthly[0]?.key;
    const secondKey = analyze([second], { accounts }).monthly[0]?.key;
    expect(firstKey).not.toBe(secondKey);
    expect(analyze([first, second], { accounts }).monthly[0]?.key).toBe(
      analyze([second, first], { accounts }).monthly[0]?.key,
    );
  });

  it('retains native three-decimal amounts after a partial refund', () => {
    const result = analyze(
      [
        tx(1, '2026-03-05', 10.123, { currency: 'OMR' }),
        tx(2, '2026-03-12', 3.111, {
          currency: 'OMR',
          sign_type: 'credit',
          raw_data: '{"hold":false,"refund_of_external_id":"bank-1"}',
        }),
      ],
      {
        rates: ['2026-03-05', '2026-03-12'].flatMap((date) => [
          { date, currency: 'OMR', usdPerUnit: 2.6, source: 'synthetic quote' },
          { date, currency: 'EUR', usdPerUnit: 1.1, source: 'synthetic quote' },
        ]),
      },
    );
    expect(result.monthly[0]).toMatchObject({
      amount: 7.012,
      currency: 'OMR',
      nativeAmounts: [{ currency: 'OMR', amount: 7.012 }],
      usdAmount: 18.23,
      eurAmount: 16.57,
      refundTransactionIds: [2],
    });
  });

  it('recognizes a one-baisa price change rather than rounding it into an unchanged renewal', () => {
    const result = analyze([
      tx(1, '2026-01-03', 10.123, { currency: 'OMR' }),
      tx(2, '2026-02-03', 10.123, { currency: 'OMR' }),
      tx(3, '2026-03-03', 10.123, { currency: 'OMR' }),
      tx(4, '2026-04-03', 10.124, { currency: 'OMR' }),
    ]);
    expect(result.subscriptions.at(-1)).toMatchObject({
      kind: 'amount_change',
      amount: 10.124,
      expectedAmount: 10.123,
    });
  });

  it('does not treat a different three-decimal manual amount as an exact money match', () => {
    const payment = tx(1, '2026-03-05', 10.123, { currency: 'OMR' });
    const result = analyze([payment], {
      expenses: [
        { ...expense(101, 10.123, '2026-03-05', 'Example Software'), currency: 'OMR' },
        { ...expense(102, 10.124, '2026-03-05', 'Example Software'), currency: 'OMR' },
      ],
    });
    expect(result.monthly[0]?.possibleExpenseIds).toEqual([101]);
  });

  it('subtracts actual EUR refunds rather than prorating the original purchase FX', () => {
    const result = analyze([
      tx(1, '2026-03-05', 100, { currency: 'EUR', invoice_amount: 120, invoice_currency: 'USD' }),
      tx(2, '2026-03-12', 55, {
        currency: 'EUR',
        invoice_amount: 60,
        invoice_currency: 'USD',
        sign_type: 'credit',
        raw_data: '{"hold":false,"refund_of_external_id":"bank-1"}',
      }),
    ]);
    expect(result.monthly[0]).toMatchObject({
      amount: 60,
      currency: 'USD',
      usdAmount: 60,
      eurAmount: 45,
      refundTransactionIds: [2],
    });
  });

  it('uses exact linked settlement values for both the purchase and its refund', () => {
    const result = analyze(
      [
        tx(1, '2026-03-05', 12000, {
          currency: 'RSD',
          invoice_amount: 120,
          invoice_currency: 'USD',
        }),
        tx(2, '2026-03-12', 6600, {
          currency: 'RSD',
          invoice_amount: 60,
          invoice_currency: 'USD',
          sign_type: 'credit',
          raw_data: '{"hold":false,"refund_of_external_id":"bank-1"}',
        }),
      ],
      {
        settlementEvidence: [
          {
            connectionId: 1,
            externalId: 'bank-1',
            currency: 'EUR',
            amount: 100,
            date: '2026-03-05',
            source: 'synthetic debit link',
          },
          {
            connectionId: 1,
            externalId: 'bank-2',
            currency: 'EUR',
            amount: 55,
            date: '2026-03-12',
            source: 'synthetic refund link',
          },
        ],
      },
    );
    expect(result.monthly[0]).toMatchObject({ amount: 60, usdAmount: 60, eurAmount: 45 });
  });

  it('does not invent refund settlement from the original purchase ratio when FX is absent', () => {
    const result = analyze([
      tx(1, '2026-03-05', 100, { currency: 'EUR', invoice_amount: 120, invoice_currency: 'USD' }),
      tx(2, '2026-03-12', 60, {
        sign_type: 'credit',
        raw_data: '{"hold":false,"refund_of_external_id":"bank-1"}',
      }),
    ]);
    expect(result.monthly[0]).toMatchObject({
      amount: 60,
      usdAmount: 60,
      eurAmount: null,
      reviewRequired: true,
    });
  });

  it('uses the separate refund date for fallback conversion', () => {
    const result = analyze(
      [
        tx(1, '2026-03-05', 40, { currency: 'GBP' }),
        tx(2, '2026-03-12', 10, {
          currency: 'GBP',
          sign_type: 'credit',
          raw_data: '{"hold":false,"refund_of_external_id":"bank-1"}',
        }),
      ],
      {
        rates: [
          { date: '2026-03-05', currency: 'GBP', usdPerUnit: 1.25, source: 'synthetic quote' },
          { date: '2026-03-05', currency: 'EUR', usdPerUnit: 1.25, source: 'synthetic quote' },
          { date: '2026-03-12', currency: 'GBP', usdPerUnit: 1.2, source: 'synthetic quote' },
          { date: '2026-03-12', currency: 'EUR', usdPerUnit: 1, source: 'synthetic quote' },
        ],
      },
    );
    expect(result.monthly[0]).toMatchObject({ amount: 30, usdAmount: 38, eurAmount: 28 });
  });

  it('applies an explicitly referenced refund even without a merchant description', () => {
    const result = analyze([
      tx(1, '2026-03-05', 40),
      tx(2, '2026-03-12', 15, {
        sign_type: 'credit',
        merchant: null,
        merchant_normalized: null,
        raw_data: '{"hold":false,"refund_of_external_id":"bank-1"}',
      }),
    ]);
    expect(result.monthly[0]).toMatchObject({
      amount: 25,
      usdAmount: 25,
      transactionIds: [1],
      refundTransactionIds: [2],
    });
  });

  it('blocks the explicitly referenced debit when the refund original currency cannot be established', () => {
    const result = analyze([
      tx(1, '2026-03-05', 100, { currency: 'EUR', invoice_amount: 120, invoice_currency: 'USD' }),
      tx(2, '2026-03-12', 55, {
        currency: 'EUR',
        sign_type: 'credit',
        merchant: null,
        raw_data: '{"hold":false,"refund_of_external_id":"bank-1"}',
      }),
    ]);
    expect(result.monthly).toEqual([]);
    expect(result.diagnostics).toContainEqual({ code: 'ambiguous_refund', transactionIds: [2] });
  });
  it('uses a complete raw invoice pair when top-level invoice fields are partial', () => {
    const result = analyze([
      tx(1, '2026-03-05', 20, {
        currency: 'EUR',
        invoice_amount: null,
        invoice_currency: 'USD',
        raw_data: '{"hold":false,"invoice_sum":3000,"invoice_currency":"RSD"}',
      }),
    ]);
    expect(result.monthly[0]).toMatchObject({
      amount: 3000,
      currency: 'RSD',
      eurAmount: 20,
      usdAmount: null,
    });
  });

  it('does not combine a raw invoice currency with a bank settlement amount', () => {
    const result = analyze([
      tx(1, '2026-03-05', 20, {
        currency: 'EUR',
        invoice_amount: null,
        invoice_currency: null,
        raw_data: '{"hold":false,"invoice_currency":"RSD"}',
      }),
    ]);
    expect(result.monthly[0]).toMatchObject({ amount: 20, currency: 'EUR', eurAmount: 20 });
  });

  it('retains the gross subscription price separately from a refunded expense residual', () => {
    const result = analyze([
      tx(1, '2026-03-05', 120, { merchant: 'Example Software SUBSCRIPTION' }),
      tx(2, '2026-03-12', 60, {
        sign_type: 'credit',
        merchant: null,
        raw_data: '{"hold":false,"refund_of_external_id":"bank-1"}',
      }),
    ]);
    expect(result.subscriptions[0]).toMatchObject({
      grossAmount: 120,
      amount: 60,
      currency: 'USD',
      refundTransactionIds: [2],
    });
  });
});

describe('reviewed refund identity and net reconciliation', () => {
  it('nets an explicit same-connection refund paid to another owned account', () => {
    const result = analyze(
      [
        tx(1, '2026-03-05', 100),
        tx(2, '2026-03-06', 40, {
          account_id: 'card-b',
          sign_type: 'credit',
          raw_data: '{"hold":false,"refund_of_external_id":"bank-1"}',
        }),
      ],
      { accounts: [account, { ...account, id: 2, account_id: 'card-b' }] },
    );
    expect(result.monthly[0]).toMatchObject({
      amount: 60,
      transactionIds: [1],
      refundTransactionIds: [2],
    });
  });

  it('does not resolve an external ID on a different connection as a refund target', () => {
    const result = analyze(
      [
        tx(1, '2026-03-05', 100),
        tx(2, '2026-03-06', 40, {
          connection_id: 2,
          sign_type: 'credit',
          raw_data: '{"hold":false,"refund_of_external_id":"bank-1"}',
        }),
      ],
      { accounts: [account, { ...account, id: 2, connection_id: 2 }] },
    );
    expect(result.monthly[0]).toMatchObject({
      amount: 100,
      transactionIds: [1],
      refundTransactionIds: [],
    });
  });

  it('requires reconciliation for already recorded native net and gross amounts', () => {
    const result = analyze(
      [
        tx(1, '2026-03-05', 100),
        tx(2, '2026-03-06', 40, {
          sign_type: 'credit',
          raw_data: '{"hold":false,"refund_of_external_id":"bank-1"}',
        }),
      ],
      {
        expenses: [
          expense(101, 60, '2026-03-05', 'Example Software'),
          expense(102, 100, '2026-03-05', 'Example Software'),
        ],
      },
    );
    expect(result.monthly[0]).toMatchObject({
      amount: 60,
      reviewRequired: true,
      possibleExpenseIds: [101, 102],
    });
  });

  it('compares net bank settlement amounts using the actual refund settlement', () => {
    const result = analyze(
      [
        tx(1, '2026-03-05', 100, { currency: 'EUR', invoice_amount: 120, invoice_currency: 'USD' }),
        tx(2, '2026-03-06', 55, {
          currency: 'EUR',
          invoice_amount: 60,
          invoice_currency: 'USD',
          sign_type: 'credit',
          raw_data: '{"hold":false,"refund_of_external_id":"bank-1"}',
        }),
      ],
      { expenses: [{ ...expense(101, 45, '2026-03-05', 'Example Software'), currency: 'EUR' }] },
    );
    expect(result.monthly[0]).toMatchObject({
      amount: 60,
      eurAmount: 45,
      reviewRequired: true,
      possibleExpenseIds: [101],
    });
  });

  it('holds an explicitly referenced debit when a booked refund cannot be valued', () => {
    const result = analyze([
      tx(1, '2026-03-05', 1200000, {
        currency: 'UZS',
        invoice_amount: 100,
        invoice_currency: 'USD',
      }),
      tx(2, '2026-03-06', 480000, {
        currency: 'UZS',
        sign_type: 'credit',
        merchant: null,
        raw_data: '{"hold":false,"refund_of_external_id":"bank-1"}',
      }),
    ]);
    expect(result.monthly).toEqual([]);
    expect(result.subscriptions).toEqual([]);
    expect(result.diagnostics).toContainEqual({
      code: 'unsupported_currency',
      transactionIds: [2],
    });
    expect(result.diagnostics).toContainEqual({ code: 'ambiguous_refund', transactionIds: [2] });
  });

  it('holds an unresolved refund sharing an approved alias without joining raw recurrence scopes', () => {
    const result = analyze(
      [
        tx(1, '2026-03-05', 30, {
          merchant: 'Example purchase processing',
          merchant_normalized: 'Approved Example',
        }),
        tx(2, '2026-03-06', 20, {
          merchant: 'Example refund processing',
          merchant_normalized: 'Approved Example',
          sign_type: 'credit',
        }),
      ],
      {
        rates: [{ date: '2026-03-05', currency: 'EUR', usdPerUnit: 1, source: 'synthetic quote' }],
      },
    );
    expect(result.monthly).toEqual([]);
    expect(result.diagnostics).toContainEqual({ code: 'ambiguous_refund', transactionIds: [2] });
  });

  it('does not let a different connection approved alias block unrelated spending', () => {
    const result = analyze(
      [
        tx(1, '2026-03-05', 30, {
          merchant: 'Example purchase processing',
          merchant_normalized: 'Approved Example',
        }),
        tx(2, '2026-03-06', 20, {
          connection_id: 2,
          merchant: 'Example refund processing',
          merchant_normalized: 'Approved Example',
          sign_type: 'credit',
        }),
      ],
      {
        accounts: [account, { ...account, id: 2, connection_id: 2 }],
        rates: [{ date: '2026-03-05', currency: 'EUR', usdPerUnit: 1, source: 'synthetic quote' }],
      },
    );
    expect(result.monthly[0]).toMatchObject({
      transactionIds: [1],
      amount: 30,
      reviewRequired: false,
    });
  });
});

describe('explicit refund references with inverted stored calendar dates', () => {
  it.each([
    {
      name: 'valued refund',
      currency: 'USD',
      amount: 40,
      invoice_amount: null,
      invoice_currency: null,
      refundAmount: 15,
    },
    {
      name: 'unvalued refund',
      currency: 'UZS',
      amount: 1200000,
      invoice_amount: 40,
      invoice_currency: 'USD',
      refundAmount: 450000,
    },
  ])('holds the exact referenced debit for $name instead of losing the identity', ({
    currency,
    amount,
    invoice_amount,
    invoice_currency,
    refundAmount,
  }) => {
    const result = analyze([
      tx(1, '2026-03-06', amount, {
        currency,
        invoice_amount,
        invoice_currency,
        merchant: 'Example Software SUBSCRIPTION',
      }),
      tx(2, '2026-03-05', refundAmount, {
        currency,
        sign_type: 'credit',
        merchant: null,
        raw_data: '{"hold":false,"refund_of_external_id":"bank-1"}',
      }),
    ]);
    expect(result.subscriptions).toEqual([]);
    expect(result.monthly).toEqual([]);
    expect(result.diagnostics).toContainEqual({ code: 'ambiguous_refund', transactionIds: [2] });
  });
});
