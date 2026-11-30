import { afterAll, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
