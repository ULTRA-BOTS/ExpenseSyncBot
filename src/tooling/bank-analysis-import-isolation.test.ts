// Execute isolated Bun processes so analysis tools cannot inherit test mocks or bot credentials.
import { afterEach, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTestDb } from '../test-utils/db';

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});
function scratch(): string {
  const directory = mkdtempSync('/tmp/finbot-import-isolation-');
  directories.push(directory);
  return directory;
}
async function runIsolated(directory: string, args: string[]) {
  const unintendedDatabase = join(directory, 'unexpected-application.db');
  const child = Bun.spawn([process.execPath, '--no-env-file', ...args], {
    cwd: directory,
    env: { NODE_ENV: 'production', LOG_LEVEL: 'silent', DATABASE_PATH: unintendedDatabase },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { exitCode, stdout, stderr, unintendedDatabase };
}
function digest(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}
test('standalone currency analysis needs no bot credentials and opens no application database', async () => {
  const directory = scratch();
  const moduleUrl = new URL('../services/currency/converter.ts', import.meta.url).href;
  const result = await runIsolated(directory, [
    '-e',
    `const { convertCurrency } = await import(${JSON.stringify(moduleUrl)}); process.stdout.write(JSON.stringify({ amount: convertCurrency(100, 'USD', 'EUR') }) + '\\n');`,
  ]);
  expect(result.exitCode).toBe(0);
  expect(result.stderr).toBe('');
  expect(JSON.parse(result.stdout)).toEqual({ amount: 93 });
  expect(existsSync(result.unintendedDatabase)).toBe(false);
}, 10000);
test('built operator CLI reads its explicit snapshot without credentials, migrations or financial output', async () => {
  const directory = scratch();
  const db = createTestDb();
  db.exec(`INSERT INTO groups(id,telegram_group_id,bank_cards_enabled) VALUES(1,-1001,1);
    INSERT INTO bank_connections(id,group_id,bank_name,display_name,status)
      VALUES(1,1,'synthetic-bank','Secret-fixture-only','active');`);
  const databasePath = join(directory, 'snapshot.db');
  writeFileSync(databasePath, db.serialize(), { mode: 0o600 });
  db.close();
  const before = digest(databasePath);
  const script = fileURLToPath(
    new URL('../../scripts/operator-finbot-348-preflight.ts', import.meta.url),
  );
  const manifest = {
    baseHead: 'synthetic-reviewed-head',
    baseTree: 'synthetic-reviewed-tree',
    sourceClean: true,
    implementationSha256: digest(script),
  };
  const build = await Bun.build({
    entrypoints: [script],
    outdir: directory,
    target: 'bun',
    format: 'esm',
    splitting: false,
    minify: true,
    naming: 'preflight.mjs',
    define: { FINBOT_BUILD_MANIFEST: JSON.stringify(manifest) },
  });
  expect(build.success).toBe(true);
  expect(build.outputs).toHaveLength(1);
  const bundlePath = build.outputs[0]?.path;
  if (!bundlePath) throw new Error('Missing standalone inspector bundle');
  const result = await runIsolated(directory, [bundlePath, '--database', databasePath]);
  expect(result.exitCode).toBe(0);
  expect(result.stderr).toBe('');
  expect(existsSync(result.unintendedDatabase)).toBe(false);
  expect(digest(databasePath)).toBe(before);
  expect(result.stdout).not.toContain('Secret-fixture-only');
  expect(result.stdout).not.toContain('synthetic-bank');
  const reportPath = result.stdout.match(
    /REPORT (\/tmp\/finbot-348-preflight-[^\s]+\/report\.json)/,
  )?.[1];
  expect(reportPath).toBeDefined();
  if (!reportPath) throw new Error('Missing aggregate report path');
  directories.push(dirname(reportPath));
  const reportDescriptor = openSync(reportPath, 'r');
  try {
    expect(fstatSync(reportDescriptor).mode & 0o777).toBe(0o600);
    const report = JSON.parse(readFileSync(reportDescriptor, 'utf8'));
    expect(report.mode).toBe('read_only_stored_snapshot');
    expect(report.rolloutGate).toBe('not_evaluated');
    expect(report.groups).toHaveLength(1);
    expect(report.groups[0]).toMatchObject({ legacyCardsEnabled: true, proposalsEnabled: false });
    expect(report.sourceManifest).toEqual(manifest);
    expect(report.bundleSha256).toBe(digest(bundlePath));
  } finally {
    closeSync(reportDescriptor);
  }
  expect(statSync(dirname(reportPath)).mode & 0o777).toBe(0o700);
  expect(statSync(join(dirname(reportPath), 'run.log')).mode & 0o777).toBe(0o600);
}, 10000);
