import { afterAll, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import * as hostid from '#shared/host/hostid.ts';
import { HubLocked, hubLockPath, lockHub } from './hublock.ts';

const dirs: string[] = [];
const settingsFile = () => {
  const d = fs.mkdtempSync(join(tmpdir(), 'hublock-'));
  dirs.push(d);
  return join(d, 'ns', 'settings.json');
};
afterAll(() => {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});

describe('the hub lock', () => {
  test('one hub of a namespace on a host: a second is refused until the first lets go', () => {
    const s = settingsFile();
    const first = lockHub(s);
    expect(fs.existsSync(hubLockPath(s))).toBe(true);
    if (process.platform !== 'win32') expect(fs.statSync(hubLockPath(s)).mode & 0o777).toBe(0o600);
    expect(() => lockHub(s)).toThrow(HubLocked);
    first.release();
    first.release();
    const again = lockHub(s);
    again.release();
  });

  // A hub of an earlier release, started when the host had another name,
  // holds the lock of that name: a hub of this build must not start
  // beside it.
  test.skipIf(hostid.keySuffix() === '')('a lock this machine holds under another host name refuses the hub too', () => {
    const s = settingsFile();
    fs.mkdirSync(dirname(s), { recursive: true });
    const old = join(dirname(s), `hub-mac${hostid.keySuffix()}.lock`);
    fs.writeFileSync(old, '');
    const other = new DatabaseSync(old, { timeout: 0 });
    other.exec('PRAGMA locking_mode = EXCLUSIVE');
    other.exec('BEGIN EXCLUSIVE');
    try {
      expect(() => lockHub(s)).toThrow(HubLocked);
    } finally {
      other.close();
    }
    const mine = lockHub(s);
    // The existing lock is adopted, and both host-id and current legacy locks
    // are held so neither old nor new releases can start alongside it.
    expect(hubLockPath(s)).toBe(old);
    const locks = fs
      .readdirSync(dirname(s))
      .filter((n) => n.endsWith('.lock'))
      .sort();
    const expected = [...new Set([basename(old), `hub-${hostid.id()}.lock`, `hub-${hostid.key()}.lock`])].sort();
    expect(locks).toEqual(expected);
    mine.release();
  });

  test.skipIf(hostid.keySuffix() === '')('starting a new hub first also blocks an earlier-release hub on the legacy key lock', () => {
    const s = settingsFile();
    const mine = lockHub(s);
    const legacyPath = join(dirname(s), `hub-${hostid.key()}.lock`);
    const idPath = join(dirname(s), `hub-${hostid.id()}.lock`);
    expect(fs.existsSync(legacyPath)).toBe(true);
    expect(fs.existsSync(idPath)).toBe(true);
    for (const p of [legacyPath, idPath]) {
      const probe = new DatabaseSync(p, { timeout: 0 });
      try {
        probe.exec('PRAGMA locking_mode = EXCLUSIVE');
        expect(() => probe.exec('BEGIN EXCLUSIVE')).toThrow(/busy|locked/i);
      } finally {
        probe.close();
      }
    }
    mine.release();
    // After release, an earlier-release hub can take the legacy lock, and then
    // starting a new hub is refused.
    const oldHub = new DatabaseSync(legacyPath, { timeout: 0 });
    try {
      oldHub.exec('PRAGMA locking_mode = EXCLUSIVE');
      oldHub.exec('BEGIN EXCLUSIVE');
      expect(() => lockHub(s)).toThrow(HubLocked);
    } finally {
      oldHub.close();
    }
  });

  test('hubs of two namespaces do not meet', () => {
    const a = lockHub(settingsFile());
    const b = lockHub(settingsFile());
    a.release();
    b.release();
  });

  test('a lock path that is no regular file is refused', () => {
    const s = settingsFile();
    fs.mkdirSync(hubLockPath(s), { recursive: true });
    expect(() => lockHub(s)).toThrow(/not a regular file/);
  });
});
