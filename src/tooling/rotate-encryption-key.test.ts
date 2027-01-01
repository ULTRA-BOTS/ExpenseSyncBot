// Exercise the operator CLI against real SQLite files without loading the bot environment.

import { Database } from 'bun:sqlite';
import { afterEach, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decryptToken, encryptToken } from '../services/google/token-encryption';

const oldKey = randomBytes(32).toString('hex');
const newKey = randomBytes(32).toString('hex');
const foreignKey = randomBytes(32).toString('hex');
const googlePlaintext = randomBytes(16).toString('hex');
const bankPlaintext = JSON.stringify({ label: 'ქართული' });
const script = join(import.meta.dir, '../../scripts/rotate-encryption-key.ts');
let directory: string | undefined;
let db: Database | undefined;

afterEach(() => {
  db?.close();
  if (directory) rmSync(directory, { recursive: true });
});

function fixture(bankKey = oldKey) {
  const dir = mkdtempSync(join(tmpdir(), 'key-rotation-'));
  directory = dir;
  const path = join(dir, 'fixture.db');
  const database = new Database(path, { create: true });
  db = database;
  database.exec(`
    CREATE TABLE groups (id INTEGER PRIMARY KEY, google_refresh_token TEXT);
    CREATE TABLE bank_credentials (connection_id INTEGER PRIMARY KEY, encrypted_data TEXT NOT NULL);
    INSERT INTO groups (id) VALUES (2);
  `);
  const google = encryptToken(googlePlaintext, oldKey);
  const bank = encryptToken(bankPlaintext, bankKey);
  database.run('INSERT INTO groups VALUES (1, ?)', [google]);
  database.run('INSERT INTO bank_credentials VALUES (1, ?)', [bank]);
  return { dir, path, database, google, bank };
}

function run(path: string, flags: string[] = [], env = true) {
  return Bun.spawnSync({
    cmd: [
      process.execPath,
      '--no-env-file',
      script,
      '--db',
      path,
      '--expect-google',
      '1',
      '--expect-bank',
      '1',
      ...flags,
    ],
    env: env ? { OLD_ENCRYPTION_KEY: oldKey, NEW_ENCRYPTION_KEY: newKey } : {},
    stdout: 'pipe',
    stderr: 'pipe',
  });
}

function stored(database: Database) {
  return {
    google:
      database
        .query<{ value: string }, []>(
          'SELECT google_refresh_token AS value FROM groups WHERE id = 1',
        )
        .get()?.value ?? '',
    bank:
      database
        .query<{ value: string }, []>('SELECT encrypted_data AS value FROM bank_credentials')
        .get()?.value ?? '',
  };
}

test('rotates both kinds of data and reports only counts', () => {
  const { path, database } = fixture();
  const result = run(path);
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  expect(JSON.parse(result.stdout.toString())).toEqual({
    google: 1,
    bank: 1,
    rotated: 2,
    alreadyCurrent: 0,
  });
  expect(result.stderr.toString()).toBe('');
  const values = stored(database);
  expect(decryptToken(values.google, newKey)).toBe(googlePlaintext);
  expect(decryptToken(values.bank, newKey)).toBe(bankPlaintext);
  expect(() => decryptToken(values.google, oldKey)).toThrow();
  expect(() => decryptToken(values.bank, oldKey)).toThrow();
});

test('a foreign value refuses the run and preserves both ciphertexts', () => {
  const { path, database, google, bank } = fixture(foreignKey);
  const result = run(path);
  expect(result.exitCode, result.stderr.toString()).toBe(3);
  expect(result.stdout.toString()).toBe('');
  expect(stored(database)).toEqual({ google, bank });
});

test('a second run recognizes current values without writing them again', () => {
  const { path, database } = fixture();
  const first = run(path);
  expect(first.exitCode, first.stderr.toString()).toBe(0);
  const rotated = stored(database);
  const second = run(path);
  expect(second.exitCode, second.stderr.toString()).toBe(0);
  expect(JSON.parse(second.stdout.toString())).toEqual({
    google: 1,
    bank: 1,
    rotated: 0,
    alreadyCurrent: 2,
  });
  expect(stored(database)).toEqual(rotated);
});

test('rotates old values without touching values already under the new key', () => {
  const { path, database, bank } = fixture(newKey);
  const result = run(path);
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  expect(JSON.parse(result.stdout.toString())).toEqual({
    google: 1,
    bank: 1,
    rotated: 1,
    alreadyCurrent: 1,
  });
  expect(stored(database).bank).toBe(bank);
  expect(decryptToken(stored(database).google, newKey)).toBe(googlePlaintext);
});

test('refuses a legacy plaintext token without mutating the database', () => {
  const { path, database, bank } = fixture();
  database.run('UPDATE groups SET google_refresh_token = ? WHERE id = 1', [googlePlaintext]);
  const result = run(path);
  expect(result.exitCode, result.stderr.toString()).toBe(3);
  expect(result.stdout.toString()).toBe('');
  expect(stored(database)).toEqual({ google: googlePlaintext, bank });
});

test('an abort after the Google update rolls back that update', () => {
  const { path, database, google, bank } = fixture();
  database.run(`
    CREATE TRIGGER abort_bank_write BEFORE UPDATE ON bank_credentials
    BEGIN SELECT RAISE(ABORT, 'injected storage failure'); END;
  `);
  const result = run(path);
  expect(result.exitCode, result.stderr.toString()).toBe(1);
  expect(result.stderr.toString()).toBe('Could not rotate the database.\n');
  expect(result.stdout.toString()).toBe('');
  expect(stored(database)).toEqual({ google, bank });
});

test('an incorrect per-column count refuses the run even when the total is right', () => {
  const { path, database, google } = fixture();
  database.run('UPDATE groups SET google_refresh_token = ? WHERE id = 2', [
    encryptToken(googlePlaintext, oldKey),
  ]);
  database.run('DELETE FROM bank_credentials');
  const result = run(path);
  expect(result.exitCode, result.stderr.toString()).toBe(3);
  expect(result.stdout.toString()).toBe('');
  expect(stored(database)).toEqual({ google, bank: '' });
});

test('dry-run validates both values without writing and accepts private key files only', () => {
  const { dir, path, database, google, bank } = fixture();
  const oldFile = join(dir, 'old');
  const newFile = join(dir, 'new');
  writeFileSync(oldFile, `${oldKey}\n`, { mode: 0o600 });
  writeFileSync(newFile, `${newKey}\n`, { mode: 0o600 });
  const flags = ['--dry-run', '--old-key-file', oldFile, '--new-key-file', newFile];
  const result = run(path, flags, false);
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  expect(JSON.parse(result.stdout.toString())).toEqual({
    google: 1,
    bank: 1,
    rotated: 2,
    alreadyCurrent: 0,
  });
  expect(stored(database)).toEqual({ google, bank });
  chmodSync(newFile, 0o644);
  const invalid = run(path, flags, false);
  expect(invalid.exitCode, invalid.stderr.toString()).toBe(2);
  expect(invalid.stdout.toString()).toBe('');
  chmodSync(newFile, 0o600);
  const conflicting = run(path, flags);
  expect(conflicting.exitCode, conflicting.stderr.toString()).toBe(2);
  expect(conflicting.stdout.toString()).toBe('');
  writeFileSync(newFile, `${oldKey.toUpperCase()}\n`);
  const identical = run(path, flags, false);
  expect(identical.exitCode, identical.stderr.toString()).toBe(2);
  expect(identical.stdout.toString()).toBe('');
  expect(stored(database)).toEqual({ google, bank });
});
