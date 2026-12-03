// Exercises the storage admission and configuration migration code with offline fixtures.
import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

test('storage guards and targeted migration preserve safe lifecycle invariants', () => {
  const result = spawnSync('python3', [join(import.meta.dir, 'odroid-storage.cases.py')], {
    encoding: 'utf8',
    timeout: 30_000,
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
  });
  expect(result.stdout + result.stderr).toContain('OK');
  expect(result.status).toBe(0);
});
