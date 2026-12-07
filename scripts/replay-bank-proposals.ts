// Offline chronological bank-proposal replay. Inputs and reports may contain private financial data.
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { z } from 'zod';
import { writePrivateReport } from './write-private-report';
import { SUPPORTED_CURRENCIES } from '../src/config/constants';
import type { BankTransaction } from '../src/database/types';
import { analyzeBankProposals } from '../src/services/bank/subscription-detection';
import type { BankProposalCandidate, BankProposalInput, ConfirmedSubscriptionSeries } from '../src/services/bank/subscription-types';

const currency = z.enum(SUPPORTED_CURRENCIES);
const nullableText = z.string().nullable();
const nullableNumber = z.number().nullable();
const inputSchema = z.object({
  asOf: z.string(), month: z.string(), displayCurrency: currency, timezone: z.string().default('UTC'),
  transactions: z.array(z.object({
    id: z.number(), connection_id: z.number(), external_id: z.string(), account_id: nullableText,
    date: z.string(), time: nullableText, amount: z.number(), sign_type: z.enum(['debit', 'credit', 'reversal']),
    currency: z.string(), merchant: nullableText, merchant_normalized: nullableText, mcc: nullableNumber,
    raw_data: z.string(), invoice_amount: nullableNumber, invoice_currency: nullableText,
    matched_expense_id: nullableNumber, matched_receipt_id: nullableNumber, telegram_message_id: nullableNumber,
    edit_in_progress: z.number(), awaiting_comment: z.number(), prefill_category: nullableText,
    prefill_comment: nullableText, status: z.enum(['pending', 'confirmed', 'skipped', 'skipped_reversal']),
    created_at: z.string(),
  })),
  accounts: z.array(z.object({
    id: z.number(), connection_id: z.number(), account_id: z.string(), title: z.string(),
    balance: z.number(), currency: z.string(), type: nullableText, is_excluded: z.number(), updated_at: z.string(),
  })),
  expenses: z.array(z.object({
    id: z.number(), group_id: z.number(), user_id: z.number(), date: z.string(), category: z.string(),
    comment: z.string(), amount: z.number(), currency, eur_amount: z.number(), receipt_id: nullableNumber,
    receipt_file_id: nullableText, created_at: z.string(),
  })),
  receiptIds: z.array(z.number()).optional(),
  connectionTopics: z.array(z.object({
    connectionId: z.number(), topicId: z.number().nullable(),
  })).optional(),
  paymentFeedback: z.array(z.object({
    connectionId: z.number(), accountId: z.string(), merchantKey: z.string(),
    currency, externalId: z.string(), sourceDate: z.string(), observedAt: z.string(),
    purpose: z.enum(['subscription','manual','one_off','unknown']),
  })).optional(),
  reconciliationHints: z.array(z.object({
    connectionId: z.number(), externalId: z.string(), possibleExpenseIds: z.array(z.number()),
    evidenceAt: z.string(), source: z.string(), resolution: z.literal('new').optional(),
  })).optional(),
  rates: z.array(z.object({
    date: z.string(), currency: z.string(), usdPerUnit: z.number(), source: z.string(),
  })).optional(),
  settlementEvidence: z.array(z.object({
    connectionId: z.number(), externalId: z.string(), currency, amount: z.number(), date: z.string(), source: z.string(),
  })).optional(),
});
const seedSchema = z.object({
  confirmedSeries: z.array(z.object({
    key: z.string(), connectionId: z.number(), accountId: z.string(), merchantKey: z.string(), currency,
    expectedAmount: z.number(), anchorDay: z.number(), intervalMonths: z.union([z.literal(1), z.literal(3), z.literal(6), z.literal(12)]),
    confirmedAt: z.string(), lastTransactionDate: z.string(), sourceExternalId: z.string().optional(),
  })),
});
const labelSchema = z.object({
  connectionId: z.number().int().positive().optional(),
  externalId: z.string(), date: z.string(), label: z.string(),
  expected: z.enum(['recurring', 'recurring_bill', 'ordinary', 'usage', 'unresolved', 'hold']),
  certainty: z.enum(['receipt', 'ledger', 'bank_pattern', 'public_price', 'unresolved']),
  source: z.string(), observedAt: z.string(), series: z.string().optional(),
});
const labelsSchema = z.object({ labels: z.array(labelSchema) });
type Label = z.infer<typeof labelSchema>;

type LabelBinding = Label & {
  transaction: BankTransaction | null;
  identityStatus: 'qualified' | 'legacy_unique' | 'missing' | 'ambiguous';
};

function bindLabels(input: BankProposalInput, labels: Label[]): LabelBinding[] {
  return labels.map((label) => {
    const matches = input.transactions.filter((tx) =>
      tx.external_id === label.externalId &&
      (label.connectionId === undefined || tx.connection_id === label.connectionId));
    if (matches.length !== 1) {
      return { ...label, transaction: null,
        identityStatus: matches.length === 0 ? 'missing' : 'ambiguous' };
    }
    return { ...label, transaction: matches[0] ?? null,
      identityStatus: label.connectionId === undefined ? 'legacy_unique' : 'qualified' };
  });
}

function labelCoverage(labels: LabelBinding[]) {
  const count = (status: LabelBinding['identityStatus']) =>
    labels.filter((label) => label.identityStatus === status).length;
  const issues = labels.filter((label) => label.transaction === null)
    .map(({ transaction: _transaction, ...label }) => label);
  const legacyUnqualified = labels.filter((label) => label.connectionId === undefined).length;
  return {
    total: labels.length,
    resolved: labels.length - issues.length,
    complete: issues.length === 0,
    missing: count('missing'),
    ambiguous: count('ambiguous'),
    qualifiedResolved: count('qualified'),
    legacyUnqualified,
    legacyUniquelyResolved: count('legacy_unique'),
    limitations: legacyUnqualified > 0
      ? ['Unqualified labels resolve only when the external ID is unique in the supplied input; identity outside that input is unknown.']
      : [],
    issues,
  };
}

function argument(name: string): string | undefined {
  const position = process.argv.indexOf(name);
  return position >= 0 ? process.argv[position + 1] : undefined;
}
function summary(candidates: BankProposalCandidate[], input: BankProposalInput, labels: Label[]) {
  const proposed = new Set(candidates.flatMap((candidate) => candidate.transactionIds));
  const labelled = bindLabels(input, labels);
  const knownPositives = labelled.filter((label) => label.expected === 'recurring' &&
    ['receipt', 'ledger'].includes(label.certainty));
  const knownNegatives = labelled.filter((label) => label.expected === 'ordinary' &&
    ['receipt', 'ledger'].includes(label.certainty));
  const isDetected = (label: LabelBinding) => label.transaction !== null && proposed.has(label.transaction.id);
  const detected = knownPositives.filter(isDetected);
  const falsePositives = knownNegatives.filter(isDetected);
  const knownUsage = labelled.filter(label => label.expected === 'usage' && ['receipt','ledger'].includes(label.certainty));
  const proposalLabels = candidates.map((candidate) => ({
    candidate,
    labels: labelled.filter((label) => label.transaction && candidate.transactionIds.includes(label.transaction.id))
      .map(({ transaction, ...label }) => ({ ...label, transactionId: transaction?.id })),
  }));
  return {
    proposed: candidates.length, knownPositiveCount: knownPositives.length, knownNegativeCount: knownNegatives.length,
    detectedKnownPositives: detected.length, missedKnownPositives: knownPositives.length - detected.length,
    unresolvedKnownPositiveCount: knownPositives.filter((label) => label.transaction === null).length,
    unresolvedKnownNegativeCount: knownNegatives.filter((label) => label.transaction === null).length,
    labelCoverage: labelCoverage(labelled),
    knownFalsePositives: falsePositives.length,
    knownUsageCount: knownUsage.length,
    knownUsageProposed: knownUsage.filter(isDetected).length,
    unresolvedProposalCount: proposalLabels.filter((item) => !item.labels.some((label) =>
      ['receipt', 'ledger'].includes(label.certainty) && ['recurring', 'ordinary'].includes(label.expected))).length,
    misses: knownPositives.filter((label) => !isDetected(label)).map(({ transaction, ...label }) => ({
      ...label, transactionId: transaction?.id,
    })),
    proposalLabels,
  };
}
function replay(input: BankProposalInput, minimumOccurrences: 2 | 3, seeds: ConfirmedSubscriptionSeries[] = []): BankProposalCandidate[] {
  const dates = [...new Set(input.transactions.map((tx) => tx.date))].filter((date) => date <= input.asOf).sort();
  const found: BankProposalCandidate[] = [];
  for (const asOf of dates) {
    const result = analyzeBankProposals({
      ...input, asOf, month: asOf.slice(0, 7), minimumOccurrences,
      confirmedSeries: seeds.filter((seed) => seed.confirmedAt.slice(0, 10) <= asOf), expenses: [], reconciliationHints: [], receiptIds: [],
      transactions: input.transactions.filter((tx) => tx.date <= asOf).map((tx) => ({
        ...tx, matched_expense_id: null, matched_receipt_id: null, status: 'pending',
      })),
      rates: (input.rates ?? []).filter((rate) => rate.date <= asOf),
      settlementEvidence: (input.settlementEvidence ?? []).filter((evidence) => evidence.date <= asOf),
    });
    found.push(...result.subscriptions.filter((candidate) => candidate.date === asOf));
  }
  return found;
}

const inputPath = argument('--input');
const outputPath = argument('--output');
const labelsPath = argument('--labels');
const seedsPath = argument('--seeds');
if (!inputPath || !outputPath) {
  throw new Error('Usage: bun scripts/replay-bank-proposals.ts --input private.json --labels private-labels.json --output private-report.json');
}
if (resolve(outputPath).startsWith(resolve(import.meta.dir, '..') + '/')) {
  throw new Error('Private replay output must be outside the repository.');
}
const inputText = readFileSync(inputPath, 'utf8');
const parsedInput = inputSchema.parse(JSON.parse(inputText));
const input: BankProposalInput = {
  ...parsedInput,
  receiptIds: parsedInput.receiptIds ?? [],
  paymentFeedback: parsedInput.paymentFeedback ?? [],
  connectionTopics: parsedInput.connectionTopics ?? [],
  rates: parsedInput.rates ?? [],
  settlementEvidence: parsedInput.settlementEvidence ?? [],
  reconciliationHints: (parsedInput.reconciliationHints ?? []).map(({ resolution, ...hint }) => ({
    ...hint,
    ...(resolution === undefined ? {} : { resolution }),
  })),
};
const labelsText = labelsPath ? readFileSync(labelsPath, 'utf8') : '';
const labels = labelsText ? labelsSchema.parse(JSON.parse(labelsText)).labels : [];
const seedsText = seedsPath ? readFileSync(seedsPath, 'utf8') : '';
const parsedSeeds = seedsText ? seedSchema.parse(JSON.parse(seedsText)).confirmedSeries : [];
const seeds: ConfirmedSubscriptionSeries[] = parsedSeeds.map(({ sourceExternalId, ...seed }) => ({
  ...seed,
  ...(sourceExternalId === undefined ? {} : { sourceExternalId }),
}));
const assisted = seeds.length > 0 ? replay(input, 3, seeds) : [];
const two = replay(input, 2);
const three = replay(input, 3);
const current = analyzeBankProposals({ ...input, minimumOccurrences: 3 });
const linked = new Set(input.transactions.filter((tx) => tx.matched_expense_id !== null || tx.matched_receipt_id !== null)
  .map((tx) => tx.id));
const duplicateMatches = current.monthly.flatMap((candidate) => candidate.transactionIds.filter((id) => linked.has(id)));
const cohortDates = labels.map((label) => label.date).sort();
const cohortFrom = cohortDates[0] ?? input.asOf;
const cohortTo = cohortDates.at(-1) ?? input.asOf;
const inCohort = (candidates: BankProposalCandidate[]) => candidates.filter((candidate) =>
  candidate.date >= cohortFrom && candidate.date <= cohortTo);
const implementationFiles = ['subscription-types.ts', 'subscription-data.ts', 'subscription-detection.ts', 'payment-purpose.ts'];
const implementationHash = createHash('sha256');
for (const filename of implementationFiles) {
  implementationHash.update(filename);
  implementationHash.update(readFileSync(resolve(import.meta.dir, '../src/services/bank', filename)));
}
const report = {
  version: 1,
  inputSha256: createHash('sha256').update(inputText).digest('hex'),
  labelsSha256: createHash('sha256').update(labelsText).digest('hex'),
  evidenceSeedsSha256: createHash('sha256').update(seedsText).digest('hex'),
  implementationSha256: implementationHash.digest('hex'),
  evaluationSha256: createHash('sha256').update(readFileSync(import.meta.path)).digest('hex'),
  methodology: {
    discovery: 'Forward-only by bank date, no receipts, no future transactions, no confirmed-series seeds, no current expense links.',
    truth: 'Labels are evaluation-only; receipt/ledger positives, ordinary negatives, and unresolved patterns are reported separately.',
    currentResidual: 'Uses final supplied expenses and source links as of input.asOf; this is not historical recording behavior.',
    limitations: [
      'Final settled bank snapshots cannot reproduce the actual arrival time of holds, bookings or bank API synchronization.',
      'All known subscription charges are recall opportunities, including cold starts and changed descriptors.',
      'Unlabelled proposals are unresolved, not counted as correct.',
      'Missing or ambiguous labelled sources remain in the recall denominator and make label coverage incomplete.',
      'Unqualified legacy labels bind only to external IDs unique within the supplied input, not globally across unknown connections.',
      'This dataset cannot establish performance on absent providers, other banks, annual or weekly schedules.',
    ],
  },
  counts: { transactions: input.transactions.length, accounts: input.accounts.length, expenses: input.expenses.length, labels: labels.length },
  minimumTwo: summary(two, input, labels),
  minimumThree: summary(three, input, labels),
  evidenceAssisted: { seeds: seeds.length, ...summary(assisted, input, labels) },
  evaluationCohort: {
    from: cohortFrom, to: cohortTo,
    minimumTwo: summary(inCohort(two), input, labels),
    minimumThree: summary(inCohort(three), input, labels),
    evidenceAssisted: summary(inCohort(assisted), input, labels),
    outsideCohortProposalCounts: {
      minimumTwo: two.length - inCohort(two).length,
      minimumThree: three.length - inCohort(three).length,
      evidenceAssisted: assisted.length - inCohort(assisted).length,
    },
  },
  current: {
    asOf: input.asOf, month: input.month, subscriptions: current.subscriptions, monthly: current.monthly,
    diagnostics: current.diagnostics, matchedIdsLeakedIntoMonthly: duplicateMatches,
    reviewRequiredCards: current.monthly.filter((candidate) => candidate.reviewRequired).length,
    actionableCards: current.monthly.filter((candidate) => !candidate.reviewRequired).length,
  },
};
writePrivateReport(outputPath, JSON.stringify(report, null, 2));
process.stdout.write(JSON.stringify({
  reportPath: resolve(outputPath), inputSha256: report.inputSha256, counts: report.counts,
  minimumTwo: { proposed: report.minimumTwo.proposed, detected: report.minimumTwo.detectedKnownPositives,
    expected: report.minimumTwo.knownPositiveCount, falsePositives: report.minimumTwo.knownFalsePositives,
    unresolved: report.minimumTwo.unresolvedProposalCount },
  minimumThree: { proposed: report.minimumThree.proposed, detected: report.minimumThree.detectedKnownPositives,
    expected: report.minimumThree.knownPositiveCount, falsePositives: report.minimumThree.knownFalsePositives,
    unresolved: report.minimumThree.unresolvedProposalCount },
  evidenceAssisted: { seeds: seeds.length, detected: report.evidenceAssisted.detectedKnownPositives,
    expected: report.evidenceAssisted.knownPositiveCount, falsePositives: report.evidenceAssisted.knownFalsePositives,
    unresolved: report.evidenceAssisted.unresolvedProposalCount },
  labelCoverage: {
    complete: report.minimumThree.labelCoverage.complete,
    total: report.minimumThree.labelCoverage.total,
    resolved: report.minimumThree.labelCoverage.resolved,
    missing: report.minimumThree.labelCoverage.missing,
    ambiguous: report.minimumThree.labelCoverage.ambiguous,
    legacyUnqualified: report.minimumThree.labelCoverage.legacyUnqualified,
    legacyUniquelyResolved: report.minimumThree.labelCoverage.legacyUniquelyResolved,
  },
  currentMonthly: current.monthly.length,
  currentReviewCards: report.current.reviewRequiredCards, currentActionableCards: report.current.actionableCards,
  matchedIdsLeakedIntoMonthly: duplicateMatches.length,
}) + '\n');
