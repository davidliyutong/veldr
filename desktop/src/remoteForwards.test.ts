import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter, once } from 'node:events';
import { mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { RemoteForwardsChangedEvent } from '@workspace/desktop-contract';
import { FORWARD_CAPABILITY, RemoteForwardsManager, type RemoteForwardsOptions } from './remoteForwards';
import { COMMIT_LOCK_NAME } from '../../backend/shared/host/filelock';
import { hooks } from '../../backend/shared/host/userfile';
import { preferredLocalPort } from './remoteForwards/loopback';
import {
  fileRemoteForwardStore,
  MAX_SAVED_REMOTE_FORWARDS,
  type RemoteForwardStore,
  type SavedRemoteForward,
} from './remoteForwards/saved';

test('only auto forwards keep the idle timer armed', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  const { mgr } = manager({ idleMs: () => 50 });
  const target = { m: 'local', port: 4000 };
  try {
    mgr.startReaper();
    assert.equal(mgr.hasReapTimer, false);
    assert.ok((await mgr.set('hub-1', { m: 'local', port: 3000 })).ok);
    assert.equal(mgr.hasReapTimer, false);

    for (const mode of ['auto', 'manual', 'auto'] as const) {
      assert.ok((await mgr.set('hub-1', { ...target, mode })).ok);
      assert.equal(mgr.hasReapTimer, mode === 'auto');
    }

    t.mock.timers.tick(30);
    assert.ok((await mgr.open('hub-1', target)).ok);
    t.mock.timers.tick(30);
    assert.equal(mgr.list('hub-1').forwards.length, 2);
    t.mock.timers.tick(20);
    assert.equal(mgr.list('hub-1').forwards.length, 2);
    t.mock.timers.tick(1);
    assert.deepEqual(
      mgr.list('hub-1').forwards.map((f) => f.port),
      [3000],
    );
    assert.equal(mgr.hasReapTimer, false);

    assert.ok((await mgr.open('hub-1', target)).ok);
    assert.ok(mgr.stop('hub-1', target.m, target.port));
    assert.equal(mgr.hasReapTimer, false);
    assert.ok((await mgr.open('hub-1', target)).ok);
    mgr.onHubRevoked('hub-1');
    assert.equal(mgr.hasReapTimer, false);
    assert.ok((await mgr.open('hub-1', target)).ok);
    mgr.closeAll();
    mgr.startReaper();
    assert.equal(mgr.hasReapTimer, false);
    assert.equal(mgr.list('hub-1').available, false);
  } finally {
    mgr.closeAll();
  }
});

function memoryStore(init: SavedRemoteForward[] = []): RemoteForwardStore & { recs: SavedRemoteForward[] } {
  const st = {
    recs: init,
    load: () => st.recs,
    save: (all: SavedRemoteForward[]) => {
      st.recs = all.map((r) => ({ ...r }));
    },
  };
  return st;
}

/** The computer's loopback as the test says it is: the ports of `taken` are
 * another program's. */
function loopback() {
  const taken = new Set<number>();
  let next = 20_000;
  let binds = 0;
  return {
    taken,
    binds: () => binds,
    listen: async (pref: number, opts?: { strict?: boolean }) => {
      if (opts?.strict && taken.has(pref)) throw Object.assign(new Error(`local port ${pref} is already in use`), { code: 'port_in_use' });
      binds++;
      return { local: !taken.has(pref) && pref >= 1024 ? pref : next++, servers: [] };
    },
  };
}

function manager({
  lo,
  connected,
  caps,
  deviceId,
  retryDelaysMs = [],
  ...options
}: Pick<RemoteForwardsOptions, 'listen' | 'store' | 'now' | 'idleMs' | 'maxForwards' | 'retryDelaysMs'> & {
  lo?: ReturnType<typeof loopback>;
  connected?: () => boolean;
  caps?: () => string[];
  deviceId?: () => string;
}) {
  const events: RemoteForwardsChangedEvent[] = [];
  const waiters = new Set<() => void>();
  const wait = (ok: () => boolean): Promise<void> => {
    if (ok()) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const check = () => {
        if (!ok()) return;
        waiters.delete(check);
        resolve();
      };
      waiters.add(check);
    });
  };
  const newSession = () => ({
    get caps() {
      return caps?.() ?? [FORWARD_CAPABILITY];
    },
    openStream: () => assert.fail('an idle test listener cannot open a forward stream'),
  });
  let peer = newSession();
  const mgr = new RemoteForwardsManager({
    sessions: { snapshot: () => ((connected?.() ?? true) ? { state: 'connected', session: peer } : { state: 'connecting' }) },
    getDeviceId: () => deviceId?.() ?? 'dev-1',
    listen: (lo ?? loopback()).listen,
    retryDelaysMs,
    ...options,
    onChanged: (ev) => {
      events.push(ev);
      for (const fn of [...waiters]) fn();
    },
  });
  return { mgr, events, session: () => peer, replaceSession: () => (peer = newSession()), wait };
}

const saved = (port: number, o: Partial<SavedRemoteForward> = {}): SavedRemoteForward => ({
  hubId: 'hub-1',
  deviceId: 'dev-1',
  m: 'box',
  port,
  local: port,
  created: '2026-01-02T03:04:05.000Z',
  ...o,
});

test('manual forwards are kept, auto forwards never, and a stop forgets', async () => {
  const store = memoryStore();
  const { mgr } = manager({ store });
  try {
    assert.equal((await mgr.open('hub-1', { m: 'box', port: 3000 })).ok, true);
    assert.equal(store.recs.length, 0);
    const made = await mgr.set('hub-1', { m: 'box', port: 4000, label: ' API ' });
    assert.equal(made.ok, true);
    assert.deepEqual(
      store.recs.map((r) => [r.hubId, r.deviceId, r.m, r.port, r.local, r.label]),
      [['hub-1', 'dev-1', 'box', 4000, 4000, 'API']],
    );
    // Kept until stopped: now kept; ended when unused again: not kept.
    await mgr.set('hub-1', { m: 'box', port: 3000, mode: 'manual' });
    assert.deepEqual(
      store.recs.map((r) => r.port).sort((a, b) => a - b),
      [3000, 4000],
    );
    await mgr.set('hub-1', { m: 'box', port: 3000, mode: 'auto' });
    assert.deepEqual(
      store.recs.map((r) => r.port),
      [4000],
    );
    // Its changes are kept.
    await mgr.set('hub-1', { m: 'box', port: 4000, local: 4100, label: null });
    assert.deepEqual(
      store.recs.map((r) => [r.local, r.label]),
      [[4100, undefined]],
    );
    assert.equal(mgr.stop('hub-1', 'box', 4000), true);
    assert.deepEqual(store.recs, []);
  } finally {
    mgr.closeAll();
  }
});

test('kept forwards come back once their Hub is connected, on the local port they had', async () => {
  const store = memoryStore([saved(4000, { local: 4100, label: 'API' }), saved(80, { local: 10080 }), saved(5000, { hubId: 'hub-2' })]);
  let connected = false;
  const lo = loopback();
  const { mgr, events, session, wait } = manager({ store, lo, connected: () => connected });
  try {
    // The app started: nothing listens before the Hub's connection.
    assert.equal(lo.binds(), 0);
    const waitingList = mgr.list('hub-1');
    assert.deepEqual(waitingList.forwards, []);
    assert.deepEqual(
      waitingList.unrestored?.map((u) => [u.port, u.local, u.error, u.retrying]),
      [
        [80, 10080, 'disconnected', true],
        [4000, 4100, 'disconnected', true],
      ],
    );
    connected = true;
    mgr.onHubReconnected('hub-1', session());
    await wait(() => mgr.list('hub-1').forwards.length === 2);
    assert.deepEqual(
      mgr.list('hub-1').forwards.map((f) => [f.port, f.local, f.mode, f.label, f.created]),
      [
        [80, 10080, 'manual', undefined, '2026-01-02T03:04:05.000Z'],
        [4000, 4100, 'manual', 'API', '2026-01-02T03:04:05.000Z'],
      ],
    );
    assert.equal(mgr.list('hub-1').unrestored, undefined);
    assert.ok(events.some((e) => e.hubId === 'hub-1' && e.forwards.length === 2));
    // Another Hub's forward waits for its own connection.
    assert.deepEqual(mgr.list('hub-2').forwards, []);
    assert.equal(store.recs.length, 3);
  } finally {
    mgr.closeAll();
  }
  // Quitting the app keeps them.
  assert.equal(store.recs.length, 3);
});

test('a kept forward whose local port was taken is listed, never made on another port, and tried a bounded number of times', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const store = memoryStore([saved(4000, { label: 'API' })]);
  const lo = loopback();
  lo.taken.add(4000);
  const { mgr, session, wait } = manager({ store, lo, retryDelaysMs: [5, 5] });
  try {
    mgr.onHubReconnected('hub-1', session());
    await wait(() => mgr.list('hub-1').unrestored?.[0]?.attempts === 1);
    t.mock.timers.tick(5);
    await wait(() => mgr.list('hub-1').unrestored?.[0]?.attempts === 2);
    t.mock.timers.tick(5);
    await wait(() => {
      const u = mgr.list('hub-1').unrestored?.[0];
      return u?.attempts === 3 && !u.retrying;
    });
    assert.deepEqual(mgr.list('hub-1').forwards, []);
    assert.deepEqual(
      mgr.list('hub-1').unrestored?.map((u) => [u.port, u.local, u.label, u.error]),
      [[4000, 4000, 'API', 'port_in_use']],
    );
    assert.equal(lo.binds(), 0);
    t.mock.timers.tick(10_000);
    await new Promise((r) => setImmediate(r));
    assert.equal(mgr.list('hub-1').unrestored?.[0]?.attempts, 3);

    // Retry by the user, and a pane asking, are on that port too.
    assert.deepEqual(await mgr.set('hub-1', { m: 'box', port: 4000 }), {
      ok: false,
      error: 'port_in_use',
      message: 'local port 4000 is already in use',
    });
    assert.equal((await mgr.open('hub-1', { m: 'box', port: 4000 })).ok, false);
    assert.equal(lo.binds(), 0);

    // Another local port is the user's to name: made there, and kept so.
    const moved = await mgr.set('hub-1', { m: 'box', port: 4000, local: 4001 });
    assert.equal(moved.ok && moved.forward.local, 4001);
    assert.equal(moved.ok && moved.forward.label, 'API');
    assert.equal(mgr.list('hub-1').unrestored, undefined);
    assert.equal(store.recs[0]?.local, 4001);
  } finally {
    mgr.closeAll();
  }
});

test('disconnect cancels a retry and only the current session can restore or resume the listener', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const store = memoryStore([saved(4000)]);
  const lo = loopback();
  lo.taken.add(4000);
  const { mgr, session, replaceSession, wait } = manager({ store, lo, retryDelaysMs: [5] });
  t.after(() => mgr.closeAll());
  const first = session();
  mgr.onHubReconnected('hub-1', first);
  await wait(() => mgr.list('hub-1').unrestored?.[0]?.error === 'port_in_use');
  mgr.onHubDisconnected('hub-1');
  lo.taken.delete(4000);
  const next = replaceSession();
  mgr.onHubReconnected('hub-1', first);
  t.mock.timers.tick(5);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(lo.binds(), 0);
  assert.deepEqual(
    mgr.list('hub-1').unrestored?.map((u) => [u.error, u.retrying]),
    [['disconnected', true]],
  );
  mgr.onHubReconnected('hub-1', next);
  await wait(() => mgr.list('hub-1').forwards.length === 1);
  mgr.onHubDisconnected('hub-1');
  assert.equal(mgr.onHubReconnected('hub-1', first), 0);
  assert.equal(mgr.onHubReconnected('hub-1', next), 1);
  assert.equal(lo.binds(), 1);
});

test('stopping a kept forward that is not made forgets it', async () => {
  const store = memoryStore([saved(4000)]);
  const { mgr, events } = manager({ store, connected: () => false });
  try {
    assert.equal(mgr.stop('hub-1', 'box', 4000), true);
    assert.deepEqual(store.recs, []);
    assert.equal(mgr.list('hub-1').unrestored, undefined);
    assert.deepEqual(events.at(-1)?.stopped, [{ m: 'box', port: 4000 }]);
    assert.equal(mgr.stop('hub-1', 'box', 4000), false);
  } finally {
    mgr.closeAll();
  }
});

test('a disabled forward is kept, never made again by itself, and enabled once on the local port it had', async () => {
  const store = memoryStore([saved(5000, { disabled: true })]);
  const lo = loopback();
  const { mgr, events, session } = manager({ store, lo });
  const ports = () => store.recs.map((r) => [r.port, r.disabled]).sort(([a], [b]) => Number(a) - Number(b));
  try {
    assert.ok((await mgr.set('hub-1', { m: 'box', port: 4000, local: 4100, label: 'API' })).ok);
    assert.equal(mgr.disable('hub-1', 'box', 4000), true);
    assert.deepEqual(events.at(-1)?.stopped, [{ m: 'box', port: 4000 }]);
    const list = mgr.list('hub-1');
    assert.deepEqual([list.forwards, list.unrestored], [[], undefined]);
    assert.deepEqual(
      list.disabled?.map((d) => [d.port, d.local, d.label]),
      [
        [4000, 4100, 'API'],
        [5000, 5000, undefined],
      ],
    );
    assert.deepEqual(ports(), [
      [4000, true],
      [5000, true],
    ]);
    // The Hub's connection makes none of them.
    const binds = lo.binds();
    mgr.onHubReconnected('hub-1', session());
    assert.equal(lo.binds(), binds);

    // Enabling is one try on the port it had: taken, it stays disabled.
    lo.taken.add(4100);
    const refused = await mgr.set('hub-1', { m: 'box', port: 4000 });
    assert.deepEqual(refused.ok ? undefined : refused.error, 'port_in_use');
    assert.equal(mgr.list('hub-1').disabled?.length, 2);
    lo.taken.delete(4100);
    const made = await mgr.set('hub-1', { m: 'box', port: 4000 });
    assert.deepEqual(made.ok ? [made.forward.local, made.forward.mode, made.forward.label] : made, [4100, 'manual', 'API']);
    assert.deepEqual(
      mgr.list('hub-1').disabled?.map((d) => d.port),
      [5000],
    );
    assert.deepEqual(ports(), [
      [4000, undefined],
      [5000, true],
    ]);

    // Stopping a disabled one forgets it.
    assert.equal(mgr.stop('hub-1', 'box', 5000), true);
    assert.deepEqual(ports(), [[4000, undefined]]);
  } finally {
    mgr.closeAll();
  }
});

test('the windows hear of a Hub’s disabled forwards going with its pairing', () => {
  const store = memoryStore([saved(5000, { disabled: true })]);
  const { mgr, events } = manager({ store, connected: () => false });
  try {
    assert.deepEqual(
      mgr.list('hub-1').disabled?.map((d) => d.port),
      [5000],
    );
    mgr.onHubRevoked('hub-1');
    assert.deepEqual(store.recs, []);
    assert.deepEqual(events.at(-1)?.stopped, [{ m: 'box', port: 5000 }]);
    assert.equal(events.at(-1)?.disabled, undefined);
  } finally {
    mgr.closeAll();
  }
});

test('kept forwards are for the same Hub and device identity only', async () => {
  // Another device identity: forgotten when the Hub connects, never made.
  let store = memoryStore([saved(4000, { deviceId: 'dev-old' }), saved(4001)]);
  let lo = loopback();
  let t = manager({ store, lo });
  try {
    assert.deepEqual(
      t.mgr.list('hub-1').unrestored?.map((u) => u.port),
      [4001],
    );
    t.mgr.onHubReconnected('hub-1', t.session());
    await t.wait(() => t.mgr.list('hub-1').forwards.length === 1);
    assert.deepEqual(
      store.recs.map((r) => [r.deviceId, r.port]),
      [['dev-1', 4001]],
    );
    assert.equal(lo.binds(), 1);
    // The device revoked: its forwards end and none is kept.
    t.mgr.onHubRevoked('hub-1');
    assert.deepEqual(store.recs, []);
    assert.deepEqual(t.mgr.list('hub-1').forwards, []);
  } finally {
    t.mgr.closeAll();
  }

  // The Hub removed while its forwards wait: forgotten; another Hub's stay.
  store = memoryStore([saved(4000), saved(5000, { hubId: 'hub-2' })]);
  lo = loopback();
  t = manager({ store, lo, connected: () => false });
  try {
    t.mgr.onHubRemoved('hub-1');
    assert.deepEqual(
      store.recs.map((r) => r.hubId),
      ['hub-2'],
    );
    assert.equal(lo.binds(), 0);
  } finally {
    t.mgr.closeAll();
  }

  // A Hub that no longer serves forwards: listed with why, kept, not made.
  store = memoryStore([saved(4000)]);
  lo = loopback();
  t = manager({ store, lo, caps: () => [] });
  try {
    t.mgr.onHubReconnected('hub-1', t.session());
    assert.deepEqual(
      t.mgr.list('hub-1').unrestored?.map((u) => [u.port, u.error, u.retrying]),
      [[4000, 'upgrade_required', false]],
    );
    assert.equal(lo.binds(), 0);
    assert.equal(store.recs.length, 1);
  } finally {
    t.mgr.closeAll();
  }
});

test('late binds cannot recreate a stopped or revoked forward', async () => {
  for (const end of ['stop', 'revoked', 'removed', 'new device', 'new session', 'stop during restore', 'quit during restore']) {
    const gate = new EventEmitter();
    const started = once(gate, 'binding');
    const released = once(gate, 'release');

    let opens = 0;
    let closes = 0;
    const listener = {
      close: () => {
        closes++;
      },
      accept: async () => null,
    };
    let device = 'dev-1';
    const restoring = end.endsWith('during restore');
    const store = memoryStore(restoring ? [saved(4000)] : []);
    const { mgr, session, replaceSession } = manager({
      store,
      deviceId: () => device,
      listen: async (port) => {
        opens++;
        gate.emit('binding');
        await released;
        return { local: port, servers: [listener] };
      },
    });
    try {
      const add = () => mgr.set('hub-1', { m: 'box', port: 4000 });
      const pending = restoring ? [] : [add(), add()];
      if (restoring) mgr.onHubReconnected('hub-1', session());
      await started;
      if (end === 'revoked') mgr.onHubRevoked('hub-1');
      else if (end === 'removed') mgr.onHubRemoved('hub-1');
      else if (end === 'new session') mgr.onHubReconnected('hub-1', replaceSession());
      else if (end === 'quit during restore') {
        mgr.closeAll();
        mgr.onHubRemoved('hub-1');
        assert.equal(mgr.stop('hub-1', 'box', 4000), false);
      } else if (end === 'new device') {
        device = 'dev-2';
        mgr.onHubReconnected('hub-1', session());
      } else assert.ok(mgr.stop('hub-1', 'box', 4000));
      gate.emit('release');
      for (const result of await Promise.all(pending)) assert.equal(result.ok, false, end);
      if (restoring) await new Promise<void>((resolve) => setImmediate(resolve));
      assert.deepEqual([opens, closes], [1, 1], end);
      assert.deepEqual(mgr.list('hub-1').forwards, [], end);
      assert.deepEqual(store.recs, end === 'quit during restore' ? [saved(4000)] : [], end);
    } finally {
      mgr.closeAll();
    }
  }
});

test('saved and pending forwards each reserve a slot before binding', async (t) => {
  const lo = loopback();
  const { mgr } = manager({
    store: memoryStore([saved(4000, { hubId: 'hub-2' }), saved(4001, { hubId: 'hub-2' })]),
    maxForwards: 3,
    lo,
  });
  t.after(() => mgr.closeAll());
  const open = (port: number) => mgr.open('hub-1', { m: 'box', port });
  const [first, other, same] = await Promise.all([open(5000), open(5001), open(5000)]);
  assert.ok(first.ok && same.ok);
  assert.deepEqual(other, { ok: false, error: 'too_many', message: 'at most 3 forwards allowed' });
  assert.equal(lo.binds(), 1);
});

test('a privileged port is forwarded 10000 above it, as on the hub', async () => {
  assert.deepEqual([80, 443, 1023, 1024, 3000, 0, 70000].map(preferredLocalPort), [10080, 10443, 11023, 1024, 3000, 0, 0]);
});

test('the file of the kept forwards: private, checked when read', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rfwd-'));
  try {
    const file = join(dir, 'sub', 'remote-forwards.json');
    const store = fileRemoteForwardStore(file);
    assert.deepEqual(store.load(), []);
    store.save([saved(4000, { label: 'API' }), saved(80, { local: 10080, disabled: true })]);
    assert.deepEqual(store.load(), [saved(4000, { label: 'API' }), saved(80, { local: 10080, disabled: true })]);
    if (process.platform !== 'win32') {
      assert.equal(statSync(file).mode & 0o777, 0o600);
      assert.equal(statSync(dirname(file)).mode & 0o777, 0o700);
    }
    assert.deepEqual(readdirSync(dirname(file)).sort(), [COMMIT_LOCK_NAME, 'remote-forwards.json']);

    // Written by another program: what is no forward is left out.
    const many = Array.from({ length: MAX_SAVED_REMOTE_FORWARDS + 5 }, (_, i) => saved(6000 + i));
    const text = JSON.stringify({
      version: 1,
      forwards: [
        saved(22, { local: 22 }),
        saved(70000),
        saved(4000, { hubId: '../x' }),
        saved(4000, { m: 'a b' }),
        { ...saved(4000), label: ' a\u0000b ' },
        saved(4000),
        null,
        'x',
        ...many,
      ],
    });
    writeFileSync(file, text);
    const read = store.load();
    assert.equal(read.length, MAX_SAVED_REMOTE_FORWARDS);
    assert.deepEqual([read[0]?.port, read[0]?.label, read[1]?.port], [4000, 'ab', 6000]);
    assert.throws(() => store.save([]));
    assert.equal(readFileSync(file, 'utf8'), text);

    for (const damaged of [
      '{',
      JSON.stringify({ version: 2, forwards: [saved(4000)] }),
      ' '.repeat(300 << 10) + JSON.stringify({ version: 1, forwards: [] }),
    ]) {
      writeFileSync(file, damaged);
      assert.deepEqual(store.load(), []);
      assert.throws(() => store.save([saved(4000)]));
      assert.equal(readFileSync(file, 'utf8'), damaged);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('partial forward lists remain usable but a stop cannot rewrite the source', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'rfwd-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'remote-forwards.json');
  const kept = saved(4000, { local: 4400 });
  for (const forwards of [[kept, null], [kept, saved(4000)], [{ ...kept, future: true }]]) {
    const source = JSON.stringify({ version: 1, forwards });
    writeFileSync(file, source);
    const { mgr } = manager({ store: fileRemoteForwardStore(file) });
    try {
      const restored = await mgr.open('hub-1', { m: 'box', port: 4000 });
      assert.equal(restored.ok && restored.forward.local, 4400);
      assert.ok(mgr.stop('hub-1', 'box', 4000));
      assert.equal(readFileSync(file, 'utf8'), source);
    } finally {
      mgr.closeAll();
    }
  }
});

test('a stale forward writer never overwrites an intervening edit or a same-content replacement', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'rfwd-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'remote-forwards.json');
  const store = fileRemoteForwardStore(file);
  assert.deepEqual(store.load(), []);
  const original = JSON.stringify({ version: 1, forwards: [saved(4000)] });
  writeFileSync(file, original);
  assert.throws(() => store.save([]));
  utimesSync(file, 100, 100);
  store.load();
  const edited = JSON.stringify({ version: 1, forwards: [saved(4001)] });
  writeFileSync(file, edited);
  utimesSync(file, 100, 100);
  assert.throws(() => store.save([]));
  writeFileSync(file, original);
  assert.throws(() => store.save([]), 'restoring bytes cannot revive a rejected writer');

  store.load();
  const sync = hooks.syncFile;
  t.mock.method(hooks, 'syncFile', (fd: number, tmp: string) => {
    sync(fd, tmp);
    writeFileSync(file + '.new', original);
    renameSync(file + '.new', file);
  });
  assert.throws(() => store.save([]));
  assert.equal(readFileSync(file, 'utf8'), original);
  assert.deepEqual(readdirSync(dir).sort(), [COMMIT_LOCK_NAME, 'remote-forwards.json']);
});

test('strict rebind on the same key waits for a retiring bind to close its listener before rebinding', async () => {
  const occupied = new Set<number>();
  const gate = new EventEmitter();
  const firstEntered = once(gate, 'entered');
  const releaseFirst = once(gate, 'release');
  let calls = 0;
  let closedFirst = false;

  const { mgr, session, replaceSession, wait } = manager({
    store: memoryStore([saved(4000, { local: 4000 })]),
    listen: async (port, opts) => {
      calls++;
      if (calls === 1) {
        occupied.add(port);
        gate.emit('entered');
        await releaseFirst;
        return {
          local: port,
          servers: [
            {
              accept: async () => null,
              close: () => {
                closedFirst = true;
                occupied.delete(port);
              },
            },
          ],
        };
      }
      if (opts?.strict && occupied.has(port)) {
        throw Object.assign(new Error(`local port ${port} is already in use`), { code: 'port_in_use' });
      }
      occupied.add(port);
      return {
        local: port,
        servers: [
          {
            accept: async () => null,
            close: () => {
              occupied.delete(port);
            },
          },
        ],
      };
    },
  });
  try {
    // 1. Start restoring saved port 4000 on session 1, then replace session while bind 1 is still in flight.
    mgr.onHubReconnected('hub-1', session());
    await firstEntered;
    mgr.onHubDisconnected('hub-1');
    const next = replaceSession();
    mgr.onHubReconnected('hub-1', next);
    await new Promise<void>((r) => setImmediate(r));
    // Second bind must NOT have started while first is still retiring.
    assert.equal(calls, 1);

    // Release first bind: its cancelled listener closes BEFORE bind 2 calls listen(4000, { strict: true }).
    gate.emit('release');
    await wait(() => mgr.list('hub-1').forwards.length === 1);
    assert.equal(closedFirst, true);
    assert.equal(calls, 2);
    assert.equal(mgr.list('hub-1').unrestored, undefined);
    assert.equal(mgr.list('hub-1').forwards[0]?.local, 4000);
  } finally {
    mgr.closeAll();
  }
});
