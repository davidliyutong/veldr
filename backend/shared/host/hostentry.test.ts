import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import { basename, join } from 'node:path';
import { tempDir } from '#shared/testdata/tempdir.ts';
import { forgetHostEntries, machineEntries, resolveHostEntry, type Machine } from './hostentry.ts';
import * as hostid from './hostid.ts';

// A Mac whose name the network changed: one machine id, two host names.
const MACHINE_ID = '4C4C4544-0042-4A10-8052-B4C04F4D5731';
const machineNamed = (host: string, id: string = MACHINE_ID): Machine => ({
  key: hostid.keyOf(host, id),
  fileKey: id ? hostid.idOf(host, id) : hostid.keyOf(host, id),
  suffix: hostid.keySuffixOf(id),
});
const atHome = machineNamed('mac');
const onTheRoad = machineNamed('annas-mbp-28.local');

const touch = (p: string, at: number, dir = false) => {
  if (dir) fs.mkdirSync(p, { recursive: true });
  else fs.writeFileSync(p, '');
  fs.utimesSync(p, at / 1000, at / 1000);
};
const T0 = Date.UTC(2026, 0, 1);
const DAY = 24 * 3600 * 1000;

afterEach(() => forgetHostEntries());

describe('what was keyed by the host name', () => {
  test('a host’s key changes with its name, its id and its key’s suffix do not', () => {
    expect(atHome.key).not.toBe(onTheRoad.key);
    expect(atHome.key).toBe('mac' + atHome.suffix);
    expect(onTheRoad.key).toBe('annas-mbp-28.local' + onTheRoad.suffix);
    expect(atHome.fileKey).toBe(onTheRoad.fileKey);
    expect(atHome.suffix).toBe(onTheRoad.suffix);
    expect(atHome.suffix).toMatch(/^-[0-9a-f]{8}$/);
    expect(atHome.fileKey).toMatch(/^[0-9a-f]{8}$/);
  });
});

describe('this host’s entry of a directory', () => {
  test('a fresh directory: the entry is named with the host’s id, whatever its name', () => {
    const dir = tempDir('hostentry-');
    for (const m of [atHome, onTheRoad]) {
      const e = resolveHostEntry(dir, 'hub-', '.db', { machine: m });
      expect(e).toEqual({ path: join(dir, `hub-${atHome.fileKey}.db`), host: atHome.fileKey, exists: false, others: [] });
    }
    // A directory that is not there yet.
    expect(resolveHostEntry(join(dir, 'none'), 'hub-', '.db', { machine: atHome }).exists).toBe(false);
  });

  test('one database of an earlier release: adopted where it is, under every later name', () => {
    const dir = tempDir('hostentry-');
    const old = join(dir, `hub-${atHome.key}.db`);
    touch(old, T0);
    for (const m of [atHome, onTheRoad]) {
      expect(resolveHostEntry(dir, 'hub-', '.db', { machine: m })).toEqual({ path: old, host: atHome.key, exists: true, others: [] });
    }
    // Nothing was renamed, nothing made.
    expect(fs.readdirSync(dir)).toEqual([basename(old)]);
  });

  test('databases of two host names: the one written last, the other untouched and told of', () => {
    const dir = tempDir('hostentry-');
    const home = join(dir, `hub-${atHome.key}.db`);
    const road = join(dir, `hub-${onTheRoad.key}.db`);
    touch(home, T0);
    touch(road, T0 + DAY);
    const before = fs.readdirSync(dir).sort();
    for (const m of [atHome, onTheRoad]) {
      expect(resolveHostEntry(dir, 'hub-', '.db', { machine: m, stamps: ['-wal'] })).toEqual({
        path: road,
        host: onTheRoad.key,
        exists: true,
        others: [basename(home)],
      });
    }
    // A write-ahead log written later counts as its database's time.
    touch(home + '-wal', T0 + 2 * DAY);
    expect(resolveHostEntry(dir, 'hub-', '.db', { machine: onTheRoad, stamps: ['-wal'] }).path).toBe(home);
    fs.rmSync(home + '-wal');
    expect(fs.readdirSync(dir).sort()).toEqual(before);
    expect(fs.statSync(home).mtimeMs).toBe(T0);
    // Equal times: the first by name, every time.
    touch(road, T0);
    const first = [basename(home), basename(road)].sort()[0];
    expect(basename(resolveHostEntry(dir, 'hub-', '.db', { machine: atHome }).path)).toBe(first);
    expect(basename(resolveHostEntry(dir, 'hub-', '.db', { machine: onTheRoad }).path)).toBe(first);
  });

  test('the entry of the id is one candidate among the old ones', () => {
    const dir = tempDir('hostentry-');
    const mine = join(dir, `hub-${atHome.fileKey}.db`);
    const old = join(dir, `hub-${atHome.key}.db`);
    touch(mine, T0 + DAY);
    touch(old, T0);
    expect(resolveHostEntry(dir, 'hub-', '.db', { machine: onTheRoad })).toMatchObject({ path: mine, others: [basename(old)] });
  });

  test('another host’s entries are never adopted, nor other files', () => {
    const dir = tempDir('hostentry-');
    const other = machineNamed('mac', 'another-machine-id');
    touch(join(dir, `hub-${other.key}.db`), T0);
    touch(join(dir, `hub-${other.fileKey}.db`), T0);
    touch(join(dir, `hub-${atHome.key}.lock`), T0);
    touch(join(dir, `chat-${atHome.key}.db`), T0);
    touch(join(dir, 'hub-.db'), T0);
    expect(machineEntries(dir, 'hub-', '.db', { machine: atHome })).toEqual([]);
    expect(resolveHostEntry(dir, 'hub-', '.db', { machine: atHome }).path).toBe(join(dir, `hub-${atHome.fileKey}.db`));
    // What the caller says is another instance's is skipped.
    touch(join(dir, `hub-dev-${atHome.key}.db`), T0);
    expect(machineEntries(dir, 'hub-', '.db', { machine: atHome }).map((f) => f.host)).toEqual([`dev-${atHome.key}`]);
    expect(machineEntries(dir, 'hub-', '.db', { machine: atHome, skip: (h) => h.startsWith('dev-') })).toEqual([]);
  });

  test('a host without a machine id keeps the entry of its name', () => {
    const dir = tempDir('hostentry-');
    const box = machineNamed('box', '');
    expect(box).toEqual({ key: 'box', fileKey: 'box', suffix: '' });
    touch(join(dir, 'hub-other.db'), T0);
    expect(resolveHostEntry(dir, 'hub-', '.db', { machine: box })).toMatchObject({ path: join(dir, 'hub-box.db'), exists: false });
    touch(join(dir, 'hub-box.db'), T0);
    expect(resolveHostEntry(dir, 'hub-', '.db', { machine: box })).toMatchObject({
      path: join(dir, 'hub-box.db'),
      exists: true,
      others: [],
    });
  });

  test('the hosts directory: the directory whose node.log was written last', () => {
    const dir = tempDir('hostentry-');
    touch(join(dir, atHome.key), T0 + DAY, true);
    touch(join(dir, onTheRoad.key), T0, true);
    touch(join(dir, onTheRoad.key, 'node.log'), T0 + 2 * DAY);
    fs.utimesSync(join(dir, onTheRoad.key), T0 / 1000, T0 / 1000);
    expect(resolveHostEntry(dir, '', '', { machine: atHome, stamps: ['/node.log'] })).toMatchObject({
      path: join(dir, onTheRoad.key),
      others: [atHome.key],
    });
  });

  test('a process keeps the entry it found', () => {
    const dir = tempDir('hostentry-');
    const fresh = resolveHostEntry(dir, 'x-', '.db');
    expect(fresh.exists).toBe(false);
    expect(basename(fresh.path)).toBe(`x-${hostid.fileKey()}.db`);
    touch(fresh.path, T0);
    expect(resolveHostEntry(dir, 'x-', '.db')).toMatchObject({ path: fresh.path, exists: true });
    // One that appears later does not move a running process.
    touch(join(dir, `x-${hostid.key()}.db`), T0 + DAY);
    expect(resolveHostEntry(dir, 'x-', '.db').path).toBe(fresh.path);
  });
});
