// Focused file privacy regressions use synthetic content in disposable directories.
import { afterEach, describe, expect, it } from 'bun:test';
import { closeSync, fchmodSync, fstatSync, lstatSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writePrivateReport } from './write-private-report';

const directories: string[] = [];
function directory(): string {
  const path = mkdtempSync(join(tmpdir(), 'finbot-private-report-test-'));
  directories.push(path);
  return path;
}
function publicFixture(path: string, text: string): void {
  const descriptor = openSync(path, 'wx', 0o644);
  try {
    writeFileSync(descriptor, text);
    fchmodSync(descriptor, 0o644);
  } finally {
    closeSync(descriptor);
  }
}
function snapshot(path: string) {
  const descriptor = openSync(path, 'r');
  try {
    return { info: fstatSync(descriptor), text: readFileSync(descriptor, 'utf8') };
  } finally {
    closeSync(descriptor);
  }
}
afterEach(() => {
  for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true });
});

describe('private report output', () => {
  it('replaces an existing public-mode inode with a new private inode', () => {
    const dir = directory();
    const destination = join(dir, 'report.json');
    publicFixture(destination, 'old synthetic report');
    const oldInode = snapshot(destination).info.ino;
    writePrivateReport(destination, '{"synthetic":true}');
    const report = snapshot(destination);
    expect(report.info.mode & 0o777).toBe(0o600);
    expect(report.info.ino).not.toBe(oldInode);
    expect(report.text).toBe('{"synthetic":true}');
    expect(readdirSync(dir)).toEqual(['report.json']);
  });

  it('rejects a destination symlink without modifying its target', () => {
    const dir = directory();
    const target = join(dir, 'target.json');
    const destination = join(dir, 'report.json');
    publicFixture(target, 'unchanged synthetic target');
    symlinkSync(target, destination);
    expect(() => writePrivateReport(destination, 'private content')).toThrow('symbolic link');
    const preserved = snapshot(target);
    expect(preserved.text).toBe('unchanged synthetic target');
    expect(preserved.info.mode & 0o777).toBe(0o644);
    expect(lstatSync(destination).isSymbolicLink()).toBe(true);
  });

  it('creates a new private report with no temporary leftovers', () => {
    const dir = directory();
    const destination = join(dir, 'new.json');
    writePrivateReport(destination, '{"count":1}');
    const report = snapshot(destination);
    expect(report.info.mode & 0o777).toBe(0o600);
    expect(report.text).toBe('{"count":1}');
    expect(readdirSync(dir)).toEqual(['new.json']);
  });
});
