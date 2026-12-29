import type { Database } from 'bun:sqlite';
import type { EsbTbcResultV1 } from '../../services/bank/tbc-incomplete-result';

function storedCoverageAccounts(row: { account_id: string | null; raw_data: string }): Set<string> {
  const accounts = new Set<string>(row.account_id ? [row.account_id] : []);
  let raw: unknown;
  try {
    raw = JSON.parse(row.raw_data);
  } catch {
    raw = null;
  }
  if (
    raw &&
    typeof raw === 'object' &&
    'own_transfer' in raw &&
    raw.own_transfer &&
    typeof raw.own_transfer === 'object'
  ) {
    const transfer = raw.own_transfer as {
      from?: { accountId?: unknown };
      to?: { accountId?: unknown };
    };
    for (const leg of [transfer.from, transfer.to]) {
      if (typeof leg?.accountId === 'string') accounts.add(leg.accountId);
    }
  }
  return accounts;
}

export class BankTbcIncompleteRepository {
  constructor(private db: Database) {}

  openLegacyIds(connectionId: number): string[] {
    return this.db
      .query<{ legacy_candidate_id: string }, [number]>(
        'SELECT legacy_candidate_id FROM bank_tbc_incomplete_identities WHERE connection_id=? ORDER BY legacy_candidate_id',
      )
      .all(connectionId)
      .map((row) => row.legacy_candidate_id);
  }

  earliestDate(connectionId: number): string | null {
    return (
      this.db
        .query<{ from_date: string | null }, [number]>(
          'SELECT MIN(from_date) AS from_date FROM bank_tbc_incomplete_coverage WHERE connection_id=?',
        )
        .get(connectionId)?.from_date ?? null
    );
  }

  protect(connectionId: number, result: EsbTbcResultV1, now: string): void {
    const insert = this.db.query(
      'INSERT OR IGNORE INTO bank_tbc_incomplete_identities(connection_id,legacy_candidate_id,first_seen_at) VALUES (?,?,?)',
    );
    for (const item of result.unresolved) insert.run(connectionId, item.legacyCandidateId, now);
  }

  persistEvidence(connectionId: number, result: EsbTbcResultV1, now: string): void {
    const observation = this.db.query(`
      INSERT OR IGNORE INTO bank_tbc_unresolved_observations
      (connection_id,observation_key,legacy_candidate_id,account_id,amount,currency,financial_date,source_identity,source_json,first_seen_at)
      VALUES (?,?,?,?,?,?,?,?,?,?)
    `);
    const coverage = this.db.query(`
      INSERT INTO bank_tbc_incomplete_coverage(connection_id,legacy_candidate_id,account_id,from_date,to_date)
      VALUES (?,?,?,?,?)
      ON CONFLICT(connection_id,legacy_candidate_id,account_id) DO UPDATE SET
        from_date=MIN(from_date,excluded.from_date), to_date=MAX(to_date,excluded.to_date)
    `);
    for (const item of result.unresolved) {
      observation.run(
        connectionId,
        item.observationKey,
        item.legacyCandidateId,
        item.accountId,
        item.amount,
        item.currency,
        item.date,
        item.sourceIdentity,
        item.source,
        now,
      );
      coverage.run(connectionId, item.legacyCandidateId, item.accountId, item.date, item.date);
    }
    for (const legacyId of new Set(result.unresolved.map((item) => item.legacyCandidateId))) {
      this.preserveStoredCoverage(connectionId, legacyId);
    }
  }

  // A stored candidate is not an alias: retain its existing account/date as affected coverage too.
  // This records uncertainty without changing any of its financial fields.
  private preserveStoredCoverage(connectionId: number, legacyId: string): void {
    const rows = this.db
      .query<
        { account_id: string | null; date: string; raw_data: string },
        [number, string, string, string]
      >(`
      SELECT account_id,date,raw_data FROM bank_transactions WHERE connection_id=? AND (
        external_id=? OR CASE WHEN json_valid(raw_data) THEN
          json_extract(raw_data,'$.own_transfer.from.externalId')=? OR
          json_extract(raw_data,'$.own_transfer.to.externalId')=? ELSE 0 END
      )
    `)
      .all(connectionId, legacyId, legacyId, legacyId);
    for (const row of rows) {
      const accounts = storedCoverageAccounts(row);
      const date = new Date(row.date);
      if (!Number.isFinite(date.getTime())) continue;
      for (const accountId of accounts) {
        this.db
          .query(`
          INSERT INTO bank_tbc_incomplete_coverage(connection_id,legacy_candidate_id,account_id,from_date,to_date)
          VALUES (?,?,?,?,?) ON CONFLICT(connection_id,legacy_candidate_id,account_id) DO UPDATE SET
            from_date=MIN(from_date,excluded.from_date),to_date=MAX(to_date,excluded.to_date)
        `)
          .run(connectionId, legacyId, accountId, date.toISOString(), date.toISOString());
      }
    }
  }

  affectedAccounts(groupId: number, fromDate: string, toDate: string): Set<string> {
    return new Set(
      this.db
        .query<{ connection_id: number; account_id: string }, [number, string, string]>(`
      SELECT DISTINCT coverage.connection_id,coverage.account_id FROM bank_tbc_incomplete_coverage coverage
      JOIN bank_connections connection ON connection.id=coverage.connection_id WHERE connection.group_id=? AND coverage.from_date<=? AND coverage.to_date>=?
    `)
        .all(groupId, toDate, fromDate)
        .map((row) => `${row.connection_id}:${row.account_id}`),
    );
  }

  protectedTransactionIds(groupId: number): Set<number> {
    return new Set(
      this.db
        .query<{ id: number }, [number]>(`
      SELECT bt.id FROM bank_transactions bt JOIN bank_connections bc ON bc.id=bt.connection_id
      WHERE bc.group_id=? AND bt.id IN (SELECT id FROM bank_tbc_protected_transactions)
    `)
        .all(groupId)
        .map((row) => row.id),
    );
  }
}
