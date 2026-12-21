// The kept port forwards: what is kept and what is not, restoring them on
// the local port they had and for the machine they were kept for, the
// tries of one that cannot be made and their bound, and the records' ends;
// the table of the hub's database.
import { afterEach, expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { statSync } from 'node:fs';
import type { Server } from 'node:net';
import { join } from 'node:path';
import { Fail } from '../../../../backend/kernel/fail.ts';
import { waitFor } from '../../../../backend/kernel/testing.ts';
import { openShared } from '../../../../backend/shared/store/index.ts';
import { tempDir } from '../../../../backend/shared/testdata/tempdir.ts';
import { Forwards, MAX_FORWARDS, type Forward, type ForwardsOptions, type ForwardStore, type SavedForward } from '../forwards.ts';
import { SavedForwards } from '../saved.ts';

const open: Forwards[] = [];
afterEach(() => {
  for (const f of open.splice(0)) f.close();
});

/** A store in memory, as the hub's database keeps them. */
function memoryStore(init: SavedForward[] = []): ForwardStore & { recs: Map<string, SavedForward> } {
  const recs = new Map(init.map((r) => [`${r.m}\n${r.port}`, r]));
  return {
    recs,
    list: () => [...recs.values()],
    put: (f) => void recs.set(`${f.m}\n${f.port}`, f),
    remove: (m, port) => void recs.delete(`${m}\n${port}`),
    removeMachine: (m) => {
      for (const [k, r] of recs) if (r.m === m) recs.delete(k);
    },
  };
}

/** The host's loopback as the test says it is: the ports of taken are
 * another program's; a port not asked strictly is given elsewhere. */
function loopback() {
  const taken = new Set<number>();
  const servers: Array<EventEmitter & { close(): void }> = [];
  let next = 40_000;
  return {
    taken,
    servers,
    listen: (async (pref, opts) => {
      if (opts?.strict && taken.has(pref)) throw new Fail('port_in_use', 409, `local port ${pref} is already in use`);
      const s = Object.assign(new EventEmitter(), { close() {} });
      servers.push(s);
      return { servers: [s as unknown as Server], local: !taken.has(pref) && pref >= 1024 ? pref : next++ };
    }) satisfies NonNullable<ForwardsOptions['listen']>,
  };
}

function forwards(o: Partial<ForwardsOptions> & { store: ForwardStore }) {
  const restored: Forward[] = [];
  const logs: string[] = [];
  const revs: number[] = [];
  const f = new Forwards({
    dial: async () => {
      throw new Error('no machine in this test');
    },
    logger: (l) => void logs.push(l),
    identity: () => 'u@x',
    onRestored: (x) => void restored.push(x),
    onChange: (rev) => void revs.push(rev),
    ...o,
  });
  open.push(f);
  return { f, restored, logs, revs };
}

const rec = (port: number, o: Partial<SavedForward> = {}): SavedForward => ({
  m: 'x',
  port,
  local: port,
  created: '2026-01-02T03:04:05Z',
  target: 'u@x',
  ...o,
});

// Manual forwards are kept as they are; auto forwards never, and a stop
// forgets.
test('what is kept', async () => {
  const store = memoryStore();
  const lo = loopback();
  const { f } = forwards({ store, listen: lo.listen });

  await f.ensure('x', 3000);
  expect(store.recs.size).toBe(0);

  const made = await f.set('x', 4000, { label: ' API ' });
  expect(store.list()).toEqual([{ m: 'x', port: 4000, local: 4000, label: 'API', created: made.created, target: 'u@x' }]);

  // Kept until stopped: now kept; ended when unused again: not kept.
  await f.set('x', 3000, { mode: 'manual' });
  expect(store.list().map((r) => r.port)).toEqual([4000, 3000]);
  await f.set('x', 3000, { mode: 'auto' });
  expect(store.list().map((r) => r.port)).toEqual([4000]);

  // Its changes are kept: another local port, another label.
  await f.set('x', 4000, { local: 4100, label: null });
  expect(store.list()).toEqual([{ m: 'x', port: 4000, local: 4100, created: made.created, target: 'u@x' }]);

  // The feature turned off and the hub stopping end it; it stays kept.
  f.reap(0, true);
  expect([f.list().length, store.recs.size]).toEqual([0, 1]);
  f.restore();
  await waitFor('made again', () => f.list().length === 1);
  expect(f.stop('x', 4000)).toBe(true);
  expect(store.recs.size).toBe(0);
});

// A kept forward is made again on the local port it had, with its label
// and when it was made.
test('restore', async () => {
  const store = memoryStore([rec(4000, { local: 4100, label: 'API' }), rec(80, { local: 10080 })]);
  const lo = loopback();
  const { f, restored } = forwards({ store, listen: lo.listen });
  expect(f.list()).toEqual([]);
  f.restore();
  await waitFor('made again', () => f.list().length === 2);
  expect(f.list().map((x) => [x.port, x.local, x.mode, x.label, x.created])).toEqual([
    [80, 10080, 'manual', undefined, '2026-01-02T03:04:05Z'],
    [4000, 4100, 'manual', 'API', '2026-01-02T03:04:05Z'],
  ]);
  expect(f.unrestored()).toEqual([]);
  expect(restored.map((x) => x.port).sort((a, b) => a - b)).toEqual([80, 4000]);
  // Once: what is made is not made again.
  f.restore();
  expect(restored.length).toBe(2);
});

// A local port another program took: the forward is not made on another,
// stays listed with why, is tried a bounded number of times and again when
// its machine connects.
test('a forward that cannot be made again', async () => {
  const store = memoryStore([rec(4000, { label: 'API' })]);
  const lo = loopback();
  lo.taken.add(4000);
  const { f, revs } = forwards({ store, listen: lo.listen, retryDelaysMs: [0, 0] });
  f.restore();
  await waitFor('the tries to end', () => f.unrestored()[0]?.attempts === 3 && !f.unrestored()[0]!.retrying);
  expect(f.list()).toEqual([]);
  expect(f.unrestored()).toEqual([
    {
      m: 'x',
      port: 4000,
      local: 4000,
      mode: 'manual',
      label: 'API',
      created: '2026-01-02T03:04:05Z',
      error: 'port_in_use',
      detail: 'local port 4000 is already in use',
      attempts: 3,
      retrying: false,
    },
  ]);
  // Each failure is told to the pages; the record stays.
  expect(revs.length).toBe(3);
  expect(store.recs.size).toBe(1);
  await new Promise((r) => setTimeout(r, 0));
  expect(f.unrestored()[0]!.attempts).toBe(3);

  // The user asks: still on that port only, and the failure is theirs.
  await expect(f.set('x', 4000, {})).rejects.toMatchObject({ code: 'port_in_use', status: 409 });
  await expect(f.ensure('x', 4000)).rejects.toMatchObject({ code: 'port_in_use' });
  expect(f.list()).toEqual([]);
  expect(f.unrestored().length).toBe(1);

  // The machine connects once the port is free.
  lo.taken.delete(4000);
  f.retry('other');
  expect(f.list()).toEqual([]);
  f.retry('x');
  await waitFor('made again', () => f.list().length === 1);
  expect([f.list()[0]!.local, f.unrestored().length]).toEqual([4000, 0]);
});

// The user names another local port for one that cannot be made: made
// there, and kept so.
test('another local port for a kept forward is the user’s to name', async () => {
  const store = memoryStore([rec(4000, { label: 'API' })]);
  const lo = loopback();
  lo.taken.add(4000);
  const { f } = forwards({ store, listen: lo.listen, retryDelaysMs: [] });
  f.restore();
  await waitFor('the try', () => f.unrestored()[0]?.error === 'port_in_use');
  const made = await f.set('x', 4000, { local: 4001 });
  expect([made.local, made.label, made.mode, made.created]).toEqual([4001, 'API', 'manual', '2026-01-02T03:04:05Z']);
  expect(f.unrestored()).toEqual([]);
  expect(store.list()[0]!.local).toBe(4001);
});

// A machine of the same id with another target, or that is not there, gets
// no forward of a record.
test('only for the machine it was kept for', async () => {
  const store = memoryStore([rec(4000), rec(5000, { m: 'gone' })]);
  const lo = loopback();
  const targets: Record<string, string | undefined> = { x: 'u@elsewhere' };
  const { f } = forwards({ store, listen: lo.listen, identity: (m) => targets[m], retryDelaysMs: [0] });
  f.restore();
  await waitFor('the tries to end', () => f.unrestored().every((u) => u.error && !u.retrying));
  expect(f.unrestored().map((u) => [u.m, u.error, u.attempts])).toEqual([
    ['gone', 'unknown_machine', 2],
    ['x', 'machine_changed', 1],
  ]);
  expect(f.list()).toEqual([]);
  expect(lo.servers.length).toBe(0);
  // The user forwards the port of the machine as it is now: kept for it.
  await f.set('x', 4000, {});
  expect(store.list().find((r) => r.m === 'x')!.target).toBe('u@elsewhere');
  // A machine removed takes its records, made or not.
  f.forget('gone');
  f.forget('x');
  expect([f.list().length, f.unrestored().length, store.recs.size]).toEqual([0, 0, 0]);
});

test('only for the machine of the host keys it had, when both sides know them', async () => {
  const A = 'SHA256:' + 'a'.repeat(43);
  const B = 'SHA256:' + 'b'.repeat(43);
  const C = 'SHA256:' + 'c'.repeat(43);
  const store = memoryStore([rec(4000, { hostKeys: [A, B] }), rec(5000, { m: 'old' }), rec(6000, { m: 'new', hostKeys: [A] })]);
  const lo = loopback();
  const keys: Record<string, string[] | undefined> = { x: [C], old: [C], new: undefined };
  const { f } = forwards({ store, listen: lo.listen, identity: () => 'u@x', hostKeys: (m) => keys[m], retryDelaysMs: [0] });
  f.restore();
  await waitFor('the tries to end', () => f.unrestored().every((u) => u.error && !u.retrying) && f.list().length === 2);
  // x has none of its keys: another machine behind the target. A record
  // kept without keys, or a node that tells none, goes by the target.
  expect(f.unrestored().map((u) => [u.m, u.error])).toEqual([['x', 'machine_changed']]);
  expect(
    f
      .list()
      .map((l) => l.m)
      .sort(),
  ).toEqual(['new', 'old']);
  // Made again for the machine as it is now, its keys are kept.
  await f.set('x', 4000, {});
  expect(store.list().find((r) => r.m === 'x')!.hostKeys).toEqual([C]);
});

// Stopping a kept forward that is not made forgets it, and ends its tries.
test('stopping one that is not made', async () => {
  const store = memoryStore([rec(4000)]);
  const lo = loopback();
  lo.taken.add(4000);
  const stopped: unknown[] = [];
  const { f } = forwards({ store, listen: lo.listen, retryDelaysMs: [10_000], onChange: (_rev, s) => void stopped.push(s) });
  f.restore();
  await waitFor('the try', () => f.unrestored()[0]?.error === 'port_in_use');
  expect(f.unrestored()[0]!.retrying).toBe(true);
  expect(f.stop('x', 4000)).toBe(true);
  expect([f.unrestored().length, store.recs.size]).toEqual([0, 0]);
  expect(stopped.at(-1)).toEqual([{ m: 'x', port: 4000 }]);
  expect(f.stop('x', 4000)).toBe(false);
});

// Disabling one that is not made ends its tries; enabling is one try, which
// leaves it disabled when it fails; stopping forgets it. Disabled ones have
// their place among the bound.
test('disabled', async () => {
  const store = memoryStore([rec(4000), rec(4001, { disabled: true })]);
  const lo = loopback();
  lo.taken.add(4000).add(4001);
  const { f } = forwards({ store, listen: lo.listen, retryDelaysMs: [10_000], maxForwards: 3 });
  f.restore();
  await waitFor('the try', () => f.unrestored()[0]?.error === 'port_in_use');
  expect(f.disabled().map((d) => d.port)).toEqual([4001]);
  expect(f.disable('x', 4000)).toBe(true);
  expect([f.unrestored(), f.disabled().map((d) => d.port)]).toEqual([[], [4000, 4001]]);
  expect(store.recs.get('x\n4000')!.disabled).toBe(true);

  await expect(f.set('x', 4001, {})).rejects.toMatchObject({ code: 'port_in_use' });
  expect([f.list(), f.unrestored(), f.disabled().length]).toEqual([[], [], 2]);
  await f.ensure('x', 5000);
  await expect(f.ensure('x', 5001)).rejects.toMatchObject({ code: 'too_many' });

  expect(f.stop('x', 4001)).toBe(true);
  expect([f.disabled().map((d) => d.port), [...store.recs.keys()]]).toEqual([[4000], ['x\n4000']]);
});

// Disabled forwards filling the bound are enabled together: each keeps its
// own place, also while another is being made.
test('enabled together at the bound', async () => {
  const store = memoryStore([rec(4000, { disabled: true }), rec(4001, { disabled: true }), rec(4002, { disabled: true })]);
  const lo = loopback();
  const { f } = forwards({ store, listen: lo.listen, maxForwards: 3 });
  f.restore();
  const made = await Promise.all([f.set('x', 4000, {}), f.set('x', 4001, {})]);
  expect(made.map((x) => x.local)).toEqual([4000, 4001]);
  expect([f.list().length, f.disabled().length]).toEqual([2, 1]);
});

// The kept forwards that are not made have their place among the bound.
test('bound', async () => {
  const store = memoryStore([rec(4000), rec(4001)]);
  const lo = loopback();
  lo.taken.add(4000).add(4001);
  const { f } = forwards({ store, listen: lo.listen, retryDelaysMs: [], maxForwards: 3 });
  f.restore();
  await waitFor('the tries', () => f.unrestored().every((u) => u.error === 'port_in_use'));
  await f.ensure('x', 5000);
  await expect(f.ensure('x', 5001)).rejects.toMatchObject({ code: 'too_many' });
});

// A kept forward whose listener failed for good stays listed and is made
// again; one that is not kept ends.
test('a listener that failed', async () => {
  const store = memoryStore();
  const lo = loopback();
  const { f, logs } = forwards({ store, listen: lo.listen, retryDelaysMs: [0] });
  await f.set('x', 4000, {});
  await f.ensure('x', 5000);
  const broken = Object.assign(new Error('accept EINVAL'), { code: 'EINVAL' });
  for (const s of f.entry('x', 5000)!.servers) s.emit('error', broken);
  expect(f.list().map((x) => x.port)).toEqual([4000]);
  expect(f.unrestored()).toEqual([]);
  f.entry('x', 4000)!.servers[0]!.emit('error', broken);
  expect(f.list()).toEqual([]);
  expect(f.unrestored().map((u) => [u.port, u.error, u.retrying])).toEqual([[4000, 'listen', true]]);
  expect(logs.join('\n')).toContain('the forward of port 4000 of x ended: accept EINVAL');
  await waitFor('made again', () => f.list().length === 1);
  expect(store.recs.size).toBe(1);
});

// Without a store nothing is kept and nothing made again.
test('no store', async () => {
  const lo = loopback();
  const f = new Forwards({ dial: async () => Promise.reject(new Error('none')), logger: () => {}, listen: lo.listen });
  open.push(f);
  await f.set('x', 4000, {});
  f.restore();
  expect(f.unrestored()).toEqual([]);
});

// The table: a row for a machine's port, private to the user; rows that
// are no forward are not read.
test('the table of the hub’s database', () => {
  const file = join(tempDir('fwd-'), 'hub.db');
  const logs: string[] = [];
  const s = new SavedForwards(file, (l) => void logs.push(l));
  expect(s.list()).toEqual([]);
  s.put(rec(4000, { label: 'API' }));
  s.put(rec(80, { local: 10080 }));
  s.put(rec(9000, { m: 'y', target: 'u@y' }));
  s.put(rec(4000, { local: 4100 }));
  expect(new SavedForwards(file, () => {}).list()).toEqual([
    rec(80, { local: 10080 }),
    rec(4000, { local: 4100 }),
    rec(9000, { m: 'y', target: 'u@y' }),
  ]);
  if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600);

  s.remove('x', 80);
  s.removeMachine('y');
  expect(s.list()).toEqual([rec(4000, { local: 4100 })]);

  // Written by another program: a port that is none, a privileged local
  // port, a label with control characters; and more rows than forwards.
  const db = openShared(file);
  try {
    const ins = 'INSERT INTO browser_forwards (machine, port, local, label, target, created) VALUES (?, ?, ?, ?, ?, ?)';
    db.run(ins, 'x', 70000, 4000, null, 'u@x', 'then');
    db.run(ins, 'x', 22, 22, null, 'u@x', 'then');
    db.run(ins, 'x', 5000, 5000, ' a\u0000b ', 'u@x', 'then');
    for (let i = 0; i < MAX_FORWARDS + 4; i++) db.run(ins, 'z', 6000 + i, 6000 + i, null, 'u@z', 'then');
  } finally {
    db.close();
  }
  const read = s.list();
  expect(read.length).toBe(MAX_FORWARDS);
  expect(read.filter((r) => r.m === 'x').map((r) => [r.port, r.label])).toEqual([
    [4000, undefined],
    [5000, 'ab'],
  ]);
  expect(logs).toEqual([]);

  // Host keys kept with a forward, and read back only as fingerprints.
  const key = 'SHA256:' + 'k'.repeat(43);
  s.put(rec(7000, { hostKeys: [key] }));
  expect(s.list().find((r) => r.port === 7000)!.hostKeys).toEqual([key]);
  const db2 = openShared(file);
  try {
    db2.run('UPDATE browser_forwards SET host_keys = ? WHERE port = 7000', JSON.stringify(['nope', key, 7]));
    db2.run('UPDATE browser_forwards SET host_keys = ? WHERE port = 4000', 'not json');
  } finally {
    db2.close();
  }
  expect(s.list().find((r) => r.port === 7000)!.hostKeys).toEqual([key]);
  expect(s.list().find((r) => r.port === 4000)!.hostKeys).toBeUndefined();

  // Disabled, and enabled again.
  s.put(rec(7000, { hostKeys: [key], disabled: true }));
  expect(s.list().find((r) => r.port === 7000)!.disabled).toBe(true);
  s.put(rec(7000, { hostKeys: [key] }));
  expect(s.list().find((r) => r.port === 7000)!.disabled).toBeUndefined();

  // A hub without a settings file keeps nothing.
  const none = new SavedForwards('', () => {});
  none.put(rec(1));
  expect(none.list()).toEqual([]);
});
