// Exercises real offline validation CLIs with synthetic data and private temporary outputs.
import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { BankTransaction } from '../database/types';
import { analyzeBankProposals } from '../services/bank/subscription-detection';
import { account, tx } from '../services/bank/subscription-test-fixtures';
import type { BankProposalCandidate, BankProposalInput } from '../services/bank/subscription-types';
import { createMockLogger } from '../test-utils/mocks/logger';

const log = createMockLogger();
mock.module('../utils/logger', () => ({ createLogger: () => log, logger: log }));
const { createTestDb } = await import('../test-utils/db');
const root = resolve(import.meta.dir, '../..');
const directories: string[] = [];
const childEnv = {
  PATH: process.env['PATH'] ?? '',
  NODE_ENV: 'test',
  BOT_TOKEN: 'synthetic-bot-token',
  GOOGLE_CLIENT_ID: 'synthetic-client-id',
  GOOGLE_CLIENT_SECRET: 'synthetic-client-secret',
  GOOGLE_REDIRECT_URI: 'http://localhost/callback',
  ANTHROPIC_API_KEY: 'synthetic-zai-key',
  AI_BASE_URL: 'https://example.invalid',
  AI_MODEL: 'synthetic-model',
  AI_FAST_MODEL: 'synthetic-fast',
  HF_TOKEN: 'synthetic-hf-token',
  HF_BASE_URL: 'https://example.invalid',
  HF_MODEL: 'synthetic-hf',
  HF_FAST_MODEL: 'synthetic-hf-fast',
  HF_VISION_MODEL: 'synthetic-hf-vision',
};
beforeEach(() => {
  log.error.mockClear();
  log.warn.mockClear();
});
afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
  expect(log.error).not.toHaveBeenCalled();
  expect(log.warn).not.toHaveBeenCalled();
});
function directory(): string {
  const path = mkdtempSync(join(tmpdir(), 'finbot-validation-cli-'));
  directories.push(path);
  return path;
}
interface Label {
  externalId: string;
  date: string;
  label: string;
  expected: 'recurring';
  certainty: 'receipt';
  source: string;
  observedAt: string;
  connectionId?: number;
}
const label = (overrides: Partial<Label> = {}): Label => ({
  externalId: 'shared-bank-id',
  date: '2026-11-03',
  label: 'Synthetic subscription',
  expected: 'recurring',
  certainty: 'receipt',
  source: 'Synthetic receipt',
  observedAt: '2026-11-03',
  ...overrides,
});
interface Coverage {
  complete: boolean;
  total: number;
  resolved: number;
  missing: number;
  ambiguous: number;
  qualifiedResolved: number;
  legacyUnqualified: number;
  legacyUniquelyResolved: number;
  limitations: string[];
}
interface Summary {
  knownPositiveCount: number;
  detectedKnownPositives: number;
  missedKnownPositives: number;
  unresolvedKnownPositiveCount: number;
  labelCoverage: Coverage;
  misses: { externalId: string; identityStatus: string; transactionId?: number }[];
  proposalLabels: {
    candidate: BankProposalCandidate;
    labels: { connectionId?: number; transactionId: number }[];
  }[];
}
interface ReplayReport {
  minimumThree: Summary;
  current: { subscriptions: BankProposalCandidate[] };
  evaluationCohort: { minimumThree: Summary };
}
function replay(
  transactions: BankTransaction[],
  labels: Label[],
  overrides: Partial<BankProposalInput> = {},
): ReplayReport {
  const cwd = directory();
  const input = {
    asOf: '2026-11-03',
    month: '2026-11',
    displayCurrency: 'USD',
    transactions,
    accounts: [account, { ...account, id: 2, connection_id: 2, account_id: 'card-b' }],
    expenses: [],
    ...overrides,
  };
  const inputPath = join(cwd, 'input.json');
  const labelsPath = join(cwd, 'labels.json');
  const outputPath = join(cwd, 'report.json');
  writeFileSync(inputPath, JSON.stringify(input));
  writeFileSync(labelsPath, JSON.stringify({ labels }));
  const result = spawnSync(
    process.execPath,
    [
      join(root, 'scripts/replay-bank-proposals.ts'),
      '--input',
      inputPath,
      '--labels',
      labelsPath,
      '--output',
      outputPath,
    ],
    { cwd, env: childEnv, encoding: 'utf8', timeout: 15_000 },
  );
  expect(result.status).toBe(0);
  expect(result.stderr).toBe('');
  return JSON.parse(readFileSync(outputPath, 'utf8')) as ReplayReport;
}
test.each([
  ['America/Los_Angeles', '2026-03-04T02:00:00Z', true],
  ['Asia/Tokyo', '2026-03-03T15:30:00Z', false],
  [undefined, '2026-03-04T02:00:00Z', false],
] as const)('the replay CLI preserves the %s feedback calendar and defaults omitted timezone to UTC', (timezone, observedAt, visible) => {
  const input: BankProposalInput = {
    transactions: [tx(1, '2026-03-03', 20)],
    accounts: [account],
    expenses: [],
    asOf: '2026-03-03',
    month: '2026-03',
    displayCurrency: 'USD',
    ...(timezone === undefined ? {} : { timezone }),
    paymentFeedback: [
      {
        connectionId: 1,
        accountId: 'card-a',
        merchantKey: 'example software',
        currency: 'USD',
        externalId: 'bank-1',
        sourceDate: '2026-03-03',
        observedAt,
        purpose: 'manual',
      },
    ],
  };
  const runtime = analyzeBankProposals(input);
  expect(runtime.subscriptions.some((candidate) => candidate.kind === 'manual_payment')).toBe(
    visible,
  );
  const report = replay(input.transactions, [], input);
  expect(report.current.subscriptions).toEqual(runtime.subscriptions);
  expect(report.minimumThree.proposalLabels.map(({ candidate }) => candidate)).toEqual(
    runtime.subscriptions,
  );
});

function booked(id: number, connectionId = 1): BankTransaction {
  return tx(id, '2026-11-03', 20, {
    connection_id: connectionId,
    account_id: connectionId === 1 ? 'card-a' : 'card-b',
    external_id: 'shared-bank-id',
    merchant: 'Synthetic SUBSCRIPTION',
  });
}

test('missing positive labels remain recall opportunities and mark incomplete evidence', () => {
  const report = replay([], [label()]);
  for (const summary of [report.minimumThree, report.evaluationCohort.minimumThree]) {
    expect(summary.knownPositiveCount).toBe(1);
    expect(summary.detectedKnownPositives).toBe(0);
    expect(summary.missedKnownPositives).toBe(1);
    expect(summary.unresolvedKnownPositiveCount).toBe(1);
    expect(summary.labelCoverage).toMatchObject({ complete: false, missing: 1, resolved: 0 });
    expect(summary.misses).toContainEqual(
      expect.objectContaining({
        externalId: 'shared-bank-id',
        identityStatus: 'missing',
      }),
    );
  }
});

test('an unqualified label cannot choose one of two connections sharing an external ID', () => {
  const summary = replay([booked(1), booked(2, 2)], [label()]).minimumThree;
  expect(summary.knownPositiveCount).toBe(1);
  expect(summary.detectedKnownPositives).toBe(0);
  expect(summary.missedKnownPositives).toBe(1);
  expect(summary.labelCoverage).toMatchObject({ complete: false, ambiguous: 1, resolved: 0 });
  expect(summary.proposalLabels.every((proposal) => proposal.labels.length === 0)).toBe(true);
});

test('a qualified label matches only its connection and never falls back to the first ID', () => {
  const ordinary = booked(2, 2);
  ordinary.merchant = 'Synthetic groceries';
  ordinary.mcc = 5411;
  const summary = replay([booked(1), ordinary], [label({ connectionId: 2 })]).minimumThree;
  expect(summary.detectedKnownPositives).toBe(0);
  expect(summary.missedKnownPositives).toBe(1);
  expect(summary.labelCoverage).toMatchObject({ complete: true, qualifiedResolved: 1 });
  expect(summary.misses[0]?.transactionId).toBe(2);
});

test('a missing qualified connection is unresolved despite another connection having that ID', () => {
  const summary = replay([booked(1)], [label({ connectionId: 2 })]).minimumThree;
  expect(summary.detectedKnownPositives).toBe(0);
  expect(summary.labelCoverage).toMatchObject({ complete: false, missing: 1 });
});

test('legacy labels still resolve unique input IDs and expose their limited identity scope', () => {
  const summary = replay([booked(1)], [label()]).minimumThree;
  expect(summary.detectedKnownPositives).toBe(1);
  expect(summary.labelCoverage).toMatchObject({
    complete: true,
    total: 1,
    resolved: 1,
    legacyUnqualified: 1,
    legacyUniquelyResolved: 1,
  });
  expect(summary.labelCoverage.limitations.length).toBeGreaterThan(0);
});

test('qualified labels identify the right proposed transaction when external IDs collide', () => {
  const summary = replay([booked(1), booked(2, 2)], [label({ connectionId: 2 })]).minimumThree;
  expect(summary.detectedKnownPositives).toBe(1);
  expect(summary.labelCoverage).toMatchObject({ complete: true, qualifiedResolved: 1 });
  const attached = summary.proposalLabels.flatMap((proposal) => proposal.labels);
  expect(attached).toEqual([expect.objectContaining({ connectionId: 2, transactionId: 2 })]);
});

function enable(historyThrough: string): {
  status: number | null;
  stderr: string;
  enabled: number;
} {
  const cwd = directory();
  const dbPath = join(cwd, 'expenses.db');
  const reportPath = join(cwd, 'validation.json');
  const fixture = createTestDb();
  try {
    fixture.exec('INSERT INTO groups(id, telegram_group_id) VALUES (1, -1001)');
    fixture.exec(
      "INSERT INTO bank_proposal_settings(group_id, enabled, timezone) VALUES (1, 0, 'UTC')",
    );
    writeFileSync(dbPath, fixture.serialize());
  } finally {
    fixture.close();
  }
  writeFileSync(
    reportPath,
    JSON.stringify({
      version: 1,
      groupId: 1,
      rolloutGate: 'pass',
      validatedAt: '2020-03-01T12:00:00Z',
      historyThrough,
    }),
  );
  const result = spawnSync(
    process.execPath,
    [
      join(root, 'scripts/set-bank-proposals-mode.ts'),
      '--database',
      dbPath,
      '--group',
      '1',
      '--enable',
      '--validation-report',
      reportPath,
    ],
    { cwd, env: childEnv, encoding: 'utf8', timeout: 15_000 },
  );
  const db = new Database(dbPath, { readonly: true });
  try {
    const settings = db
      .query<{ enabled: number }, []>(
        'SELECT enabled FROM bank_proposal_settings WHERE group_id = 1',
      )
      .get();
    expect(settings).not.toBeNull();
    return { status: result.status, stderr: result.stderr, enabled: settings?.enabled ?? -1 };
  } finally {
    db.close();
  }
}

for (const date of ['2020-99-99', '2020-02-30', '2021-02-29']) {
  test(`invalid historyThrough ${date} cannot enable proposal notifications`, () => {
    const result = enable(date);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Validation report does not permit enabling this group');
    expect(result.enabled).toBe(0);
  });
}
test('a real past leap date is accepted by the mode CLI', () => {
  const result = enable('2020-02-29');
  expect(result.status).toBe(0);
  expect(result.stderr).toBe('');
  expect(result.enabled).toBe(1);
});
