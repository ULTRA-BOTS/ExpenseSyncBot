// Inspect stored bank evidence with SQLite query_only; no migrations, provider calls or rollout.
import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { appendFileSync, chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { z } from 'zod';
import { isSupportedCurrency, SUPPORTED_CURRENCIES } from '../src/config/constants';
import { BankProposalsRepository } from '../src/database/repositories/bank-proposals.repository';
import type { BankAccount, BankTransaction, Expense } from '../src/database/types';
import { analyzeBankProposals } from '../src/services/bank/subscription-detection';
import type { BankFxObservation, BankProposalInput, BankSettlementEvidence } from '../src/services/bank/subscription-types';

interface BuildManifest {
  baseHead: string;
  baseTree: string;
  sourceClean: boolean;
  implementationSha256: string;
}
declare const FINBOT_BUILD_MANIFEST: BuildManifest | undefined;
interface GroupRow { id: number; default_currency: string; active_topic_id: number | null; bank_cards_enabled: number }
const rawMetadata = z.object({
  date: z.string().optional(),
  id: z.string().optional(),
  account: z.string().optional(),
  hold: z.boolean().optional(),
  booking_status: z.string().optional(),
  own_transfer: z.unknown().optional(),
});
const linkedConversion = z.object({
  own_transfer: z.object({
    kind: z.literal('card_conversion'),
    purchaseMovementId: z.string().min(1),
    date: z.string(),
    from: z.object({amount: z.number().positive(),currency: z.enum(SUPPORTED_CURRENCIES)}),
  }),
});
function calendarDate(now: Date, timezone: string) {
  return new Intl.DateTimeFormat('en-CA',{timeZone:timezone,year:'numeric',month:'2-digit',day:'2-digit'}).format(now);
}
function previousMonth(date: string) {
  return new Date(Date.UTC(Number(date.slice(0,4)),Number(date.slice(5,7))-2,1)).toISOString().slice(0,7);
}
function settlementEvidence(transactions: BankTransaction[]): BankSettlementEvidence[] {
  const result: BankSettlementEvidence[]=[];
  for(const tx of transactions) {
    try {
      const parsed=linkedConversion.safeParse(JSON.parse(tx.raw_data));
      if(!parsed.success) continue;
      const transfer=parsed.data.own_transfer;
      result.push({connectionId:tx.connection_id,externalId:transfer.purchaseMovementId,
        currency:transfer.from.currency,amount:transfer.from.amount,date:tx.date,source:'bank-linked-card-conversion'});
    } catch { /* Invalid optional metadata is counted separately. */ }
  }
  return result;
}

function emptyMetadataSummary() {
  return { invalidJson: 0, invalidMetadata: 0, held: 0, unknownSettlement: 0, ownTransfers: 0,
    rawDatePrefixDiffersFromStoredDate: 0, bankDayDiffersFromStoredDate: 0,
    datesWithExplicitTimezone: 0, datesWithoutExplicitTimezone: 0,
    rawExternalIdMismatch: 0, rawAccountMismatch: 0 };
}
type MetadataCounts = ReturnType<typeof emptyMetadataSummary>;
type RawMetadata = z.infer<typeof rawMetadata>;

function parsedMetadata(tx: BankTransaction, result: MetadataCounts): RawMetadata | undefined {
  try {
    const parsed = rawMetadata.safeParse(JSON.parse(tx.raw_data));
    if (parsed.success) return parsed.data;
    result.invalidMetadata++;
  } catch { result.invalidJson++; }
  return undefined;
}

function countDateMetadata(tx: BankTransaction, raw: RawMetadata, result: MetadataCounts, timezone: string): void {
  if (!raw.date) {
    result.datesWithoutExplicitTimezone++;
    return;
  }
  if (raw.date.split('T')[0] !== tx.date) result.rawDatePrefixDiffersFromStoredDate++;
  if (!/(Z|[+-]\d{2}:\d{2})$/.test(raw.date) || !Number.isFinite(Date.parse(raw.date))) {
    result.datesWithoutExplicitTimezone++;
    return;
  }
  result.datesWithExplicitTimezone++;
  if (calendarDate(new Date(raw.date), timezone) !== tx.date) result.bankDayDiffersFromStoredDate++;
}

function countTransactionMetadata(tx: BankTransaction, result: MetadataCounts, timezone: string): void {
  const raw = parsedMetadata(tx, result);
  if (!raw) return;
  if (raw.own_transfer) {
    result.ownTransfers++;
    return;
  }
  if (raw.hold === true) result.held++;
  else if (raw.hold !== false && raw.booking_status !== 'booked') result.unknownSettlement++;
  if (raw.id !== undefined && raw.id !== tx.external_id) result.rawExternalIdMismatch++;
  if (raw.account !== undefined && raw.account !== tx.account_id) result.rawAccountMismatch++;
  countDateMetadata(tx, raw, result, timezone);
}

function metadataSummary(transactions: BankTransaction[], comparisonTimezone: string) {
  const result = emptyMetadataSummary();
  for (const tx of transactions) countTransactionMetadata(tx, result, comparisonTimezone);
  return result;
}

function sourceCounts(input: BankProposalInput, expenseCount: number, validMatched: Set<number>) {
  const { transactions, accounts, expenses, receiptIds = [], rates = [] } = input;
  const dates = transactions.map(tx => tx.date).sort();
  return {transactions:transactions.length,accounts:accounts.length,expenses:expenses.length,
          expenseRowsTruncated:expenseCount-expenses.length,receipts:receiptIds.length,
          firstStoredBankDate:dates[0]??null,lastStoredBankDate:dates.at(-1)??null,
          validMatchedSources:validMatched.size,
          danglingMatchedSources:transactions.filter(tx=>(tx.matched_expense_id!==null||tx.matched_receipt_id!==null)&&!validMatched.has(tx.id)).length,
          withoutEligibleAccount:transactions.filter(tx=>!accounts.some(account=>account.connection_id===tx.connection_id&&account.account_id===tx.account_id)).length,
          confirmedSeries:input.confirmedSeries?.length??0,paymentFeedback:input.paymentFeedback?.length??0,
          reconciliationHints:input.reconciliationHints?.length??0,datedFxRates:rates.length};
}

export function inspectBankProposalDatabase(db: Database, now=new Date(), comparisonTimezone='Asia/Tbilisi') {
  calendarDate(now,comparisonTimezone);
  db.exec('PRAGMA query_only=ON');
  db.exec('PRAGMA busy_timeout=2000');
  return db.transaction(()=>{
    const tables=new Set(db.query<{name:string},[]>("SELECT name FROM sqlite_master WHERE type='table'").all().map(row=>row.name));
    const required=['groups','bank_connections','bank_accounts','bank_transactions','expenses','receipts'];
    if(required.some(name=>!tables.has(name))) throw new Error('required_schema_missing');
    const featureTables=['bank_proposal_settings','bank_subscription_series','bank_payment_feedback','bank_reconciliation_hints','bank_fx_rates'];
    const migrationPresent=featureTables.every(name=>tables.has(name));
    const repo=new BankProposalsRepository(db);
    const groups=db.query<GroupRow,[]>(`
      SELECT g.id,g.default_currency,g.active_topic_id,g.bank_cards_enabled FROM groups g
      WHERE EXISTS (SELECT 1 FROM bank_connections c WHERE c.group_id=g.id) ORDER BY g.id
    `).all();
    const reports=groups.map((group,index)=>{
      if(!isSupportedCurrency(group.default_currency)) throw new Error('unsupported_group_currency');
      const settings=tables.has('bank_proposal_settings')
        ? db.query<{timezone:string;enabled:number},[number]>('SELECT timezone,enabled FROM bank_proposal_settings WHERE group_id=?').get(group.id)
        : null;
      const asOf=calendarDate(now,settings?.timezone??'Europe/Belgrade');
      const month=previousMonth(asOf);
      const transactions=db.query<BankTransaction,[number]>(`
        SELECT t.* FROM bank_transactions t JOIN bank_connections c ON c.id=t.connection_id
        WHERE c.group_id=? ORDER BY t.date DESC,t.created_at DESC
      `).all(group.id);
      const accounts=db.query<BankAccount,[number]>(`
        SELECT a.* FROM bank_accounts a JOIN bank_connections c ON c.id=a.connection_id
        WHERE c.group_id=? AND c.status='active' AND a.is_excluded=0 ORDER BY a.title
      `).all(group.id);
      const expenses=db.query<Expense,[number]>(`
        SELECT * FROM expenses WHERE group_id=? ORDER BY date DESC,created_at DESC LIMIT 100000
      `).all(group.id);
      const expenseCount=db.query<{total:number},[number]>('SELECT COUNT(*) AS total FROM expenses WHERE group_id=?').get(group.id)?.total??0;
      const receiptIds=db.query<{id:number},[number]>('SELECT id FROM receipts WHERE group_id=?').all(group.id).map(row=>row.id);
      const connectionTopics=db.query<{connectionId:number;topicId:number|null},[number]>(`
        SELECT id AS connectionId,panel_message_thread_id AS topicId FROM bank_connections WHERE group_id=?
      `).all(group.id).map(row=>({...row,topicId:row.topicId??group.active_topic_id}));
      const rates=tables.has('bank_fx_rates')
        ? db.query<BankFxObservation,[]>('SELECT rate_date AS date,currency,usd_per_unit AS usdPerUnit,source FROM bank_fx_rates').all()
        : [];
      const input: BankProposalInput={transactions,accounts,expenses,receiptIds,connectionTopics,
        asOf,month,timezone:settings?.timezone??'Europe/Belgrade',displayCurrency:group.default_currency,rates,settlementEvidence:settlementEvidence(transactions),
        confirmedSeries:tables.has('bank_subscription_series')?repo.confirmedSeries(group.id):[],
        paymentFeedback:tables.has('bank_payment_feedback')?repo.paymentFeedback(group.id):[],
        reconciliationHints:tables.has('bank_reconciliation_hints')?repo.reconciliationHints(group.id):[]};
      const result=analyzeBankProposals(input);
      const validMatched=new Set(transactions.filter(tx=>
        (tx.matched_expense_id!==null && expenses.some(expense=>expense.id===tx.matched_expense_id)) ||
        (tx.matched_receipt_id!==null && receiptIds.includes(tx.matched_receipt_id))).map(tx=>tx.id));
      const kindCounts: {[kind:string]:number}={};
      const diagnosticCounts: {[code:string]:number}={};
      for(const candidate of result.subscriptions) kindCounts[candidate.kind]=(kindCounts[candidate.kind]??0)+1;
      for(const diagnostic of result.diagnostics) diagnosticCounts[diagnostic.code]=(diagnosticCounts[diagnostic.code]??0)+1;
      return {
        groupOrdinal:index+1,asOf,month,migrationPresent,proposalsEnabled:settings?.enabled===1,
        legacyCardsEnabled:Boolean(group.bank_cards_enabled),
        timezone:settings?.timezone??'Europe/Belgrade',
        counts: sourceCounts(input, expenseCount, validMatched),
        metadata:metadataSummary(transactions,comparisonTimezone),
        analysis:{subscriptions:result.subscriptions.length,subscriptionKinds:kindCounts,
          purposeQuestions:result.subscriptions.filter(candidate=>candidate.purposeQuestion).length,
          monthlyMerchants:result.monthly.length,
          monthlyReviewRequired:result.monthly.filter(candidate=>candidate.reviewRequired).length,
          monthlyActionable:result.monthly.filter(candidate=>!candidate.reviewRequired).length,
          matchedSourcesInMonthlyTotal:result.monthly.flatMap(candidate=>candidate.transactionIds).filter(id=>validMatched.has(id)).length,
          diagnostics:diagnosticCounts},
      };
    });
    return {version:1,generatedAt:now.toISOString(),mode:'read_only_stored_snapshot',
      rolloutGate:'not_evaluated',comparisonTimezone,
      limitations:[
        'This is current stored data, not an arrival-time replay or a labelled precision/recall benchmark.',
        'Date comparison is diagnostic only; stored dates and source IDs remain unchanged.',
        'No missing history, payment-purpose feedback, exchange rate or reviewed seed is invented.',
        'No migrations, expenses, messages, mode changes or external API calls are performed.',
      ],groups:reports};
  })();
}
function runCli(): void {
  const directory=mkdtempSync('/tmp/finbot-348-preflight-');
  chmodSync(directory,0o700);
  const logPath=join(directory,'run.log');
  writeFileSync(logPath,'',{flag:'wx',mode:0o600});
  const log=(stage:string)=> {
    const line=`${new Date().toISOString()} ${stage}\n`;
    appendFileSync(logPath,line);
    process.stdout.write(line);
  };
  log(`START read-only Finbot preflight; log=${logPath}`);
  let db: Database|undefined;
  try {
    const index=process.argv.indexOf('--database');
    const databasePath=index<0?undefined:process.argv[index+1];
    if(!databasePath || !isAbsolute(databasePath) || process.argv.includes('--apply')) throw new Error('invalid_arguments');
    log('STAGE open existing SQLite database readonly');
    db=new Database(databasePath,{readonly:true,strict:true});
    const report=inspectBankProposalDatabase(db);
    const bundlePath=process.argv[1];
    const bundleSha256=bundlePath?createHash('sha256').update(readFileSync(bundlePath)).digest('hex'):null;
    const manifest=typeof FINBOT_BUILD_MANIFEST==='undefined'?null:FINBOT_BUILD_MANIFEST;
    const output=JSON.stringify({...report,bundleSha256,sourceManifest:manifest},null,2);
    const reportPath=join(directory,'report.json');
    writeFileSync(reportPath,output+'\n',{flag:'wx',mode:0o600});
    log('STAGE completed aggregate analysis; no rollout verdict is issued');
    log(`REPORT ${reportPath}`);
    appendFileSync(logPath,output+'\n');
    process.stdout.write(output+'\n');
    log(`DONE exit=0; log=${logPath}`);
  } catch(error) {
    const known=['required_schema_missing','unsupported_group_currency','invalid_arguments'];
    const reason=error instanceof Error && known.includes(error.message)?error.message:'preflight_failed';
    log(`FAILED reason=${reason}; exit=1; log=${logPath}`);
    process.exitCode=1;
  } finally { db?.close(); }
}
if(import.meta.main) runCli();
