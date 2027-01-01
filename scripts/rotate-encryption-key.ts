// Offline SQLite maintenance CLI. The bot and bank worker must not write during rotation.
// Both credential columns use the same authenticated ciphertext format and are rotated together.
import { Database } from 'bun:sqlite';
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { decryptToken, encryptToken } from '../src/services/google/token-encryption';
import { printLine } from './lib/print-line';

const usage = `Usage: bun --no-env-file scripts/rotate-encryption-key.ts
  --db PATH --expect-google COUNT --expect-bank COUNT [--dry-run]
  [--old-key-file PATH] [--new-key-file PATH]

Supply each key via its mode-0600 file or OLD_ENCRYPTION_KEY / NEW_ENCRYPTION_KEY.
Dry-run verifies the rotation without writing. Output: Google, bank, rotated (or
would rotate), and already current counts. Exit status: 1 storage error, 2 invalid
arguments or keys, 3 unexpected count or unreadable credential.`;

class RotationError extends Error {
  constructor(readonly status: 2 | 3, message: string) {
    super(message);
  }
}

function readKeyFile(path: string): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || (info.mode & 0o7777) !== 0o600) throw new Error('Key file is not private');
    const buffer = Buffer.alloc(67);
    const count = readSync(fd, buffer);
    return buffer.toString('utf8', 0, count).replace(/\r?\n$/, '');
  } finally {
    closeSync(fd);
  }
}

function getKey(path: string | undefined, env: string | undefined): string {
  let key: string | undefined;
  try {
    if (path !== undefined && env !== undefined) throw new Error('Multiple key sources');
    key = path === undefined ? env : readKeyFile(path);
  } catch {
    throw new RotationError(2, 'Use one key source per key; key files must be regular files with mode 0600.');
  }
  if (!key || !/^[a-fA-F0-9]{64}$/.test(key) || key.length !== 64) {
    throw new RotationError(2, 'Each key must be a 64-character hexadecimal string.');
  }
  return key.toLowerCase();
}

function expectedCount(value: string | undefined): number {
  if (value === undefined || !/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new RotationError(2, 'Provide both expected counts as nonnegative integers.');
  }
  return Number(value);
}

function authenticate(value: string, key: string): string | undefined {
  try {
    return decryptToken(value, key);
  } catch {
    return undefined;
  }
}

function rotateValue(row: CredentialRow, oldKey: string, newKey: string): string | undefined {
  const { value } = row;
  // Reject noncanonical hex before Buffer.from can silently truncate malformed input.
  if (typeof value !== 'string' || !/^[a-f0-9]{24}:[a-f0-9]{32}:(?:[a-f0-9]{2})+$/i.test(value) || /\s/.test(value)) {
    throw new RotationError(3, 'A stored credential has an invalid ciphertext format.');
  }
  const plaintext = authenticate(value, oldKey);
  if (plaintext === undefined) {
    if (authenticate(value, newKey) !== undefined) return undefined;
    throw new RotationError(3, 'A stored credential did not open with either key.');
  }
  const encrypted = encryptToken(plaintext, newKey);
  if (decryptToken(encrypted, newKey) !== plaintext) {
    throw new RotationError(3, 'A rotated credential failed its round-trip check.');
  }
  return encrypted;
}

interface CredentialRow {
  id: number;
  value: string;
}

interface Rotation {
  path: string;
  dryRun: boolean;
  google: number;
  bank: number;
  oldKey: string;
  newKey: string;
}

function rotate({ path, dryRun, google, bank, oldKey, newKey }: Rotation) {
  const db = new Database(path, dryRun ? { readonly: true } : { readwrite: true, create: false });
  try {
    const transaction = db.transaction(() => {
      const googleRows = db.query<CredentialRow, []>(
        'SELECT id, google_refresh_token AS value FROM groups WHERE google_refresh_token IS NOT NULL ORDER BY id',
      ).all();
      const bankRows = db.query<CredentialRow, []>(
        'SELECT connection_id AS id, encrypted_data AS value FROM bank_credentials ORDER BY connection_id',
      ).all();
      if (googleRows.length !== google || bankRows.length !== bank) {
        throw new RotationError(3, 'The number of stored credentials differs from the expected counts.');
      }

      const columns = [
        { rows: googleRows, sql: 'UPDATE groups SET google_refresh_token = ? WHERE id = ?' },
        { rows: bankRows, sql: 'UPDATE bank_credentials SET encrypted_data = ? WHERE connection_id = ?' },
      ];
      let rotated = 0;
      for (const { rows, sql } of columns) {
        const update = dryRun ? undefined : db.query<never, [string, number]>(sql);
        for (const row of rows) {
          const encrypted = rotateValue(row, oldKey, newKey);
          if (encrypted === undefined) continue;
          if (update && update.run(encrypted, row.id).changes !== 1) throw new Error('Credential update failed');
          rotated++;
        }
      }
      return { google, bank, rotated, alreadyCurrent: google + bank - rotated };
    });
    return dryRun ? transaction.deferred() : transaction.immediate();
  } finally {
    db.close();
  }
}

function main() {
  const { values } = parseArgs({
    options: {
      help: { type: 'boolean' },
      db: { type: 'string' },
      'expect-google': { type: 'string' },
      'expect-bank': { type: 'string' },
      'dry-run': { type: 'boolean' },
      'old-key-file': { type: 'string' },
      'new-key-file': { type: 'string' },
    },
    allowPositionals: false,
  });
  if (values.help) {
    printLine(usage);
    return;
  }
  if (!values.db || values.db === ':memory:') throw new RotationError(2, 'Specify an existing SQLite database with --db.');
  const oldKey = getKey(values['old-key-file'], process.env['OLD_ENCRYPTION_KEY']);
  const newKey = getKey(values['new-key-file'], process.env['NEW_ENCRYPTION_KEY']);
  if (oldKey === newKey) throw new RotationError(2, 'The two keys must differ.');
  printLine(JSON.stringify(rotate({
    path: values.db,
    dryRun: values['dry-run'] ?? false,
    google: expectedCount(values['expect-google']),
    bank: expectedCount(values['expect-bank']),
    oldKey,
    newKey,
  })));
}

try {
  main();
} catch (error) {
  // SQLite and argument parser messages can contain data. Emit only fixed diagnostics.
  if (error instanceof RotationError) {
    process.exitCode = error.status;
    console.error(error.message);
  } else if (error instanceof TypeError && 'code' in error && typeof error.code === 'string' && error.code.startsWith('ERR_PARSE_ARGS_')) {
    process.exitCode = 2;
    console.error(usage);
  } else {
    process.exitCode = 1;
    console.error('Could not rotate the database.');
  }
}
