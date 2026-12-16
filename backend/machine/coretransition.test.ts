import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import { closeSync, mkdirSync, lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeDirs, dirsOf } from '#shared/host/hostdirs.ts';
import { CHAT_HOST_NAME, HIDDEN_LABEL, HIDDEN_CHAT_HOST } from '#shared/proto/agentproto/index.ts';
import { tempDir } from '#shared/testdata/tempdir.ts';
import { TerminalCore } from './core.ts';
import { holdNodeLease, withDrainedNodes } from './corelease.ts';
import { migrateTerminalCore } from './coremigration.ts';
import { TermcoreStore, termcoreDbPath } from './termcore/store.ts';
import { FakeCore } from './testdata/fakehc.ts';
import { dialUnix, listenUnix } from './sockets.ts';

function isolatedCore() {
  const dirs = dirsOf(join(tempDir('/tmp/hct-'), '.state'));
  makeDirs(dirs);
  return new TerminalCore('it', dirs, { ptyHolderBin: process.execPath });
}

test('an accepting core with an invalid hello still owns its socket', async () => {
  const core = isolatedCore();
  const original = await listenUnix(core.socket, (c) => c.end('invalid\n'));
  try {
    expect(await core.hello()).toBeNull();
    await expect(core.internal.start()).rejects.toThrow();
    expect(lstatSync(core.socket, { bigint: true }).ino).toBe(original.ino);
    (await dialUnix(core.socket)).destroy();
  } finally {
    original.server.close();
    await core.close();
  }
});

test('an unexpected object at the core path survives a start', async () => {
  const core = isolatedCore();
  writeFileSync(core.socket, 'unowned');
  try {
    await expect(core.internal.start()).rejects.toThrow();
    expect(readFileSync(core.socket, 'utf8')).toBe('unowned');
  } finally {
    await core.close();
  }
});

test('an abandoned socket is recoverable and a late publisher cannot replace a live socket', async () => {
  const core = isolatedCore();
  const leftover = await listenUnix(core.socket, (c) => c.destroy());
  await new Promise<void>((resolve) => leftover.server.close(() => resolve()));
  try {
    await core.internal.start();
    const ino = lstatSync(core.socket, { bigint: true }).ino;
    await expect(listenUnix(core.socket, (c) => c.destroy(), 'exclusive')).rejects.toThrow();
    expect(lstatSync(core.socket, { bigint: true }).ino).toBe(ino);
    expect(await core.hello()).toBeTruthy();
    await core.internal.restart();
    expect(await core.hello()).toBeTruthy();
  } finally {
    await core.close();
  }
});

test('an earlier hub cannot select the legacy core on an empty packaged machine', async () => {
  const dirs = dirsOf(join(tempDir('/tmp/hct-'), '.state'));
  makeDirs(dirs);
  const packaged = new TerminalCore('it', dirs, { carryPtyHolder: () => ({ digest: 'a'.repeat(64), gz: Buffer.alloc(0) }) });
  expect(await packaged.choose('herdr-core')).toEqual({ kind: 'internal', running: false });
});

test('both serving and draining nodes block the exclusive transition and contention releases earlier locks', async () => {
  const dirs = dirsOf(join(tempDir('/tmp/hct-'), '.state'));
  makeDirs(dirs);
  const serving = holdNodeLease(dirs.run);
  const draining = holdNodeLease(dirs.run);
  try {
    await expect(migrateTerminalCore('it', dirs)).rejects.toThrow('busy');
  } finally {
    closeSync(serving);
  }
  try {
    await expect(migrateTerminalCore('it', dirs)).rejects.toThrow('busy');
  } finally {
    closeSync(draining);
  }
  await withDrainedNodes(dirs.run, async () => {
    expect(() => holdNodeLease(dirs.run)).toThrow('busy');
    await expect(migrateTerminalCore('it', dirs)).rejects.toThrow('busy');
  });
  await expect(withDrainedNodes(dirs.run, async () => true)).resolves.toBe(true);
});

test('an incomplete or moving source, a live chat host and a failed commit all leave the old server reachable', async () => {
  const dirs = dirsOf(join(tempDir('/tmp/hct-'), '.state'));
  makeDirs(dirs);
  const exe = Buffer.from('#!/bin/sh\nexit 91\n');
  const options = {
    env: {},
    carryPtyHolder: () => ({ digest: createHash('sha256').update(exe).digest('hex'), gz: gzipSync(exe) }),
    carryHC: () => ({ digest: createHash('sha256').update(exe).digest('hex'), gz: Buffer.alloc(0) }),
  };
  const core = new TerminalCore('it', dirs, options);
  mkdirSync(core.herdr.dir, { recursive: true, mode: 0o700 });
  writeFileSync(core.herdr.bin, exe, { mode: 0o700 });
  const old = new FakeCore();
  const migrate = () => migrateTerminalCore('it', dirs, options);
  const path = termcoreDbPath(dirs.base);
  await old.listen(core.socket);
  try {
    old.terminals.set('t1', { address: 't1', name: CHAT_HOST_NAME, labels: { [HIDDEN_LABEL]: HIDDEN_CHAT_HOST }, state: 'live', argv: [] });
    await expect(migrate()).rejects.toThrow('not drained');
    old.terminals.clear();
    old.fail.set('doc.get', 'unavailable');
    await expect(migrate()).rejects.toThrow();
    old.fail.clear();
    old.doc = { version: 8, value: { version: 100, workspaces: [] } };
    await expect(migrate()).rejects.toThrow('unknown legacy layout');
    let root: unknown = { terminal: 't915' };
    for (let i = 1; i <= 65; i++) root = { split: 'vertical', children: [{ terminal: 't' + i }, root] };
    old.doc = { version: 8, value: { version: 1, tabs: [{ root }] } };
    await expect(migrate()).rejects.toThrow('invalid legacy layout');
    expect((await core.hello())?.core.id).toBe('x');
    const layout = { version: 2, workspaces: [] };
    old.doc = { version: 8, value: layout };
    await expect(migrateTerminalCore('it', dirs, { ...options, carryHC: () => null })).rejects.toThrow('does not match');
    await expect(migrateTerminalCore('it', dirs, { ...options, carryPtyHolder: () => null })).rejects.toThrow('missing verified');
    TermcoreStore.open(path).close();
    const db = new DatabaseSync(path);
    try {
      db.exec("CREATE TRIGGER full BEFORE INSERT ON docs BEGIN SELECT RAISE(ABORT,'no space'); END");
      await expect(migrate()).rejects.toThrow('no space');
      expect(db.prepare("SELECT key FROM meta WHERE key='legacy_import_v1'").get()).toBeUndefined();
      db.exec('DROP TRIGGER full');
    } finally {
      db.close();
    }
    let reads = 0;
    Object.defineProperty(old, 'doc', { get: () => ({ version: ++reads === 3 ? 9 : 8, value: layout }) });
    await expect(migrate()).rejects.toThrow('changed before stop');
    expect((await core.hello())?.core.id).toBe('x');
    const checked = TermcoreStore.open(path);
    try {
      expect(checked.getDoc('layout').version).toBe(1);
    } finally {
      checked.close();
    }
    reads = 1;
    await expect(migrate()).rejects.toThrow('changed before import');
    expect((await core.hello())?.core.id).toBe('x');
  } finally {
    old.close();
  }
});
