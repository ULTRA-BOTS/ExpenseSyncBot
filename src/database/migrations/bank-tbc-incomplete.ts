import type { Migration } from './types';

export const bankTbcIncompleteMigration: Migration = {
  name: '062_bank_tbc_incomplete_results',
  up(db) {
    db.exec(`
      ALTER TABLE bank_connections ADD COLUMN sync_incomplete INTEGER NOT NULL DEFAULT 0 CHECK(sync_incomplete IN (0,1));
      CREATE TABLE bank_tbc_incomplete_identities (
        connection_id INTEGER NOT NULL REFERENCES bank_connections(id),
        legacy_candidate_id TEXT NOT NULL, first_seen_at TEXT NOT NULL,
        PRIMARY KEY(connection_id, legacy_candidate_id)
      );
      CREATE TABLE bank_tbc_unresolved_observations (
        connection_id INTEGER NOT NULL, observation_key TEXT NOT NULL,
        legacy_candidate_id TEXT NOT NULL, account_id TEXT NOT NULL,
        amount REAL NOT NULL, currency TEXT NOT NULL, financial_date TEXT NOT NULL,
        source_identity TEXT NOT NULL, source_json TEXT NOT NULL CHECK(json_valid(source_json)),
        first_seen_at TEXT NOT NULL, PRIMARY KEY(connection_id, observation_key),
        FOREIGN KEY(connection_id, legacy_candidate_id)
          REFERENCES bank_tbc_incomplete_identities(connection_id, legacy_candidate_id)
      );
      CREATE TABLE bank_tbc_incomplete_coverage (
        connection_id INTEGER NOT NULL, legacy_candidate_id TEXT NOT NULL, account_id TEXT NOT NULL,
        from_date TEXT NOT NULL, to_date TEXT NOT NULL,
        PRIMARY KEY(connection_id, legacy_candidate_id, account_id),
        FOREIGN KEY(connection_id, legacy_candidate_id)
          REFERENCES bank_tbc_incomplete_identities(connection_id, legacy_candidate_id)
      );
      CREATE VIEW bank_tbc_protected_transactions AS
        SELECT bt.id FROM bank_transactions bt JOIN bank_tbc_incomplete_identities unresolved
        ON unresolved.connection_id = bt.connection_id AND (
          unresolved.legacy_candidate_id = bt.external_id OR
          CASE WHEN json_valid(bt.raw_data) THEN unresolved.legacy_candidate_id IN (
            json_extract(bt.raw_data,'$.own_transfer.from.externalId'),
            json_extract(bt.raw_data,'$.own_transfer.to.externalId')
          ) ELSE 0 END
        );
      CREATE VIEW bank_tbc_protected_proposals AS
        SELECT proposal.id, proposal.batch_id FROM bank_proposal_items proposal
        WHERE EXISTS (
          SELECT 1 FROM json_each(proposal.payload_json) field, json_each(CASE WHEN field.type='array' THEN field.value ELSE '[]' END) member
          JOIN bank_tbc_protected_transactions protected ON protected.id = member.value
          WHERE field.key IN ('transactionIds','matchedTransactionIds','evidenceTransactionIds','refundTransactionIds')
        );
      CREATE TRIGGER bank_tbc_protect_insert BEFORE INSERT ON bank_transactions
      WHEN EXISTS (SELECT 1 FROM bank_tbc_incomplete_identities WHERE connection_id=NEW.connection_id AND (legacy_candidate_id=NEW.external_id OR
        CASE WHEN json_valid(NEW.raw_data) THEN legacy_candidate_id IN (
          json_extract(NEW.raw_data,'$.own_transfer.from.externalId'), json_extract(NEW.raw_data,'$.own_transfer.to.externalId')
        ) ELSE 0 END))
      BEGIN SELECT RAISE(ABORT, 'Unresolved TBC legacy identity is protected'); END;
      CREATE TRIGGER bank_tbc_protect_update BEFORE UPDATE ON bank_transactions
      WHEN OLD.id IN (SELECT id FROM bank_tbc_protected_transactions)
        OR EXISTS (SELECT 1 FROM bank_tbc_incomplete_identities WHERE connection_id=NEW.connection_id AND (legacy_candidate_id=NEW.external_id OR
        CASE WHEN json_valid(NEW.raw_data) THEN legacy_candidate_id IN (
          json_extract(NEW.raw_data,'$.own_transfer.from.externalId'), json_extract(NEW.raw_data,'$.own_transfer.to.externalId')
        ) ELSE 0 END))
      BEGIN SELECT RAISE(ABORT, 'Unresolved TBC legacy identity is protected'); END;
      CREATE TRIGGER bank_tbc_protect_delete BEFORE DELETE ON bank_transactions
      WHEN OLD.id IN (SELECT id FROM bank_tbc_protected_transactions)
      BEGIN SELECT RAISE(ABORT, 'Unresolved TBC legacy identity is protected'); END;
      CREATE TRIGGER bank_tbc_protect_proposal_update BEFORE UPDATE ON bank_proposal_items
      WHEN OLD.id IN (SELECT id FROM bank_tbc_protected_proposals)
      BEGIN SELECT RAISE(ABORT, 'Unresolved TBC proposal is protected'); END;
      CREATE TRIGGER bank_tbc_protect_proposal_delete BEFORE DELETE ON bank_proposal_items
      WHEN OLD.id IN (SELECT id FROM bank_tbc_protected_proposals)
      BEGIN SELECT RAISE(ABORT, 'Unresolved TBC proposal is protected'); END;
    `);
  },
};
