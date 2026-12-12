import assert from 'node:assert/strict';
import test from 'node:test';
import type { HublinkSession, MuxStream } from '../../backend/shared/proto/hublink/index';
import { mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { RemoteForwardsChangedEvent } from '../../web/src/host/contract';
import { FORWARD_STREAM_CAPABILITY, listenLocalLoopback, RemoteForwardsManager } from './remoteForwards';
import { preferredLocalPort } from './remoteForwards/loopback';
import {
  fileRemoteForwardStore,
  MAX_SAVED_REMOTE_FORWARDS,
  parseSavedRemoteForwards,
  type RemoteForwardStore,
  type SavedRemoteForward,
} from './remoteForwards/saved';

function fakeSession(): HublinkSession {
  return { caps: [FORWARD_STREAM_CAPABILITY] } as unknown as HublinkSession;
}

function fakeListener() {
  let nextPort = 20_000;
  return async (pref: number) => ({
    local: pref >= 1024 ? pref : nextPort++,
    servers: [],
  });
}

test('RemoteForwardsManager disarms reaper at startup with 0 forwards, arms only for auto forwards, and disarms when empty', async () => {
  let nowMs = 1_000_000;
  const session = fakeSession();
  const mgr = new RemoteForwardsManager({
    sessions: {
      snapshot: () => ({ state: 'connected', session }),
      ensureConnected: async () => ({ state: 'connected', session }),
    },
    getDeviceId: () => 'dev-1',
    listen: fakeListener(),
    openForwardStream: () => ({}) as unknown as MuxStream,
    idleMs: () => 60_000,
    now: () => nowMs,
  });

  try {
    // Calling startReaper() at desktop startup with 0 forwards arms NO timer.
    mgr.startReaper();
    assert.equal(mgr.hasReapTimer, false);

    // Manual forward does NOT arm an idle reaper timer.
    const manualRes = await mgr.set('hub-1', { m: 'local', port: 3000, mode: 'manual' });
    assert.equal(manualRes.ok, true);
    assert.equal(mgr.hasReapTimer, false);

    // Auto forward arms the single-shot expiry timer.
    const autoRes = await mgr.open('hub-1', { m: 'local', port: 4000 });
    assert.equal(autoRes.ok, true);
    assert.equal(mgr.hasReapTimer, true);

    // Switching the only auto forward to manual disarms the timer immediately.
    const toManual = await mgr.set('hub-1', { m: 'local', port: 4000, mode: 'manual' });
    assert.equal(toManual.ok, true);
    assert.equal(mgr.hasReapTimer, false);

    // Switching back to auto re-arms; stopping disarms.
    const toAuto = await mgr.set('hub-1', { m: 'local', port: 4000, mode: 'auto' });
    assert.equal(toAuto.ok, true);
    assert.equal(mgr.hasReapTimer, true);
    assert.equal(mgr.stop('hub-1', 'local', 4000), true);
    assert.equal(mgr.hasReapTimer, false);

    // Revoking a hub with an auto forward disarms the timer immediately.
    assert.equal((await mgr.open('hub-1', { m: 'local', port: 5000 })).ok, true);
    assert.equal(mgr.hasReapTimer, true);
    mgr.onHubRevoked('hub-1');
    assert.equal(mgr.hasReapTimer, false);
  } finally {
    mgr.closeAll();
    assert.equal(mgr.hasReapTimer, false);
  }
});

test('RemoteForwardsManager single-shot timer reaps idle auto forward and disarms once empty', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let nowMs = 1_000_000;
  const session = fakeSession();
  const mgr = new RemoteForwardsManager({
    sessions: {
      snapshot: () => ({ state: 'connected', session }),
      ensureConnected: async () => ({ state: 'connected', session }),
    },
    getDeviceId: () => 'dev-1',
    listen: fakeListener(),
    openForwardStream: () => ({}) as unknown as MuxStream,
    idleMs: () => 50,
    now: () => nowMs,
  });
  const advance = (ms: number) => {
    nowMs += ms;
    t.mock.timers.tick(ms);
  };

  try {
    mgr.startReaper();
    assert.equal(mgr.hasReapTimer, false);

    // Open one manual forward and one auto forward.
    assert.equal((await mgr.set('hub-1', { m: 'local', port: 3001, mode: 'manual' })).ok, true);
    assert.equal((await mgr.open('hub-1', { m: 'local', port: 4001 })).ok, true);
    assert.equal(mgr.hasReapTimer, true);

    // Touching the auto forward mid-window reschedules expiry and keeps it alive.
    advance(30);
    assert.equal((await mgr.open('hub-1', { m: 'local', port: 4001 })).ok, true);
    advance(30);
    assert.equal(mgr.list('hub-1').forwards.length, 2);

    // Advance past single-shot expiry; auto forward is reaped, manual stays, timer disarms.
    advance(21);
    assert.deepEqual(
      mgr.list('hub-1').forwards.map((f) => [f.port, f.mode]),
      [[3001, 'manual']],
    );
    assert.equal(mgr.hasReapTimer, false);
  } finally {
    mgr.closeAll();
  }
});

// ---- Kept forwards (remoteForwards/saved.ts) ----

function memoryStore(init: SavedRemoteForward[] = []): RemoteForwardStore & { recs: SavedRemoteForward[]; saves: number } {
  const st = {
    recs: init,
    saves: 0,
    load: () => st.recs,
    save: (all: SavedRemoteForward[]) => {
      st.recs = all.map((r) => ({ ...r }));
      st.saves++;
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

function manager(o: {
  store: RemoteForwardStore;
  lo: ReturnType<typeof loopback>;
  connected?: () => boolean;
  caps?: () => string[];
  deviceId?: () => string;
  retryDelaysMs?: number[];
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
  const session = () => ({ caps: o.caps?.() ?? [FORWARD_STREAM_CAPABILITY] }) as unknown as HublinkSession;
  const snapshot = () =>
    (o.connected?.() ?? true) ? { state: 'connected' as const, session: session() } : { state: 'connecting' as const };
  const mgr = new RemoteForwardsManager({
    sessions: { snapshot, ensureConnected: async () => snapshot() } as unknown as ConstructorParameters<
      typeof RemoteForwardsManager
    >[0]['sessions'],
    getDeviceId: () => o.deviceId?.() ?? 'dev-1',
    listen: o.lo.listen,
    openForwardStream: () => ({}) as unknown as MuxStream,
    onChanged: (ev) => {
      events.push(ev);
      for (const fn of [...waiters]) fn();
    },
    store: o.store,
    retryDelaysMs: o.retryDelaysMs ?? [],
  });
  return { mgr, events, session, wait };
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
  const { mgr } = manager({ store, lo: loopback() });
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
    assert.equal(mgr.hasGrant('hub-1', 'dev-1', 'box', 4000), true);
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

test('the Hub connecting again tries the kept forwards anew', async () => {
  const store = memoryStore([saved(4000)]);
  const lo = loopback();
  lo.taken.add(4000);
  const { mgr, session, wait } = manager({ store, lo });
  try {
    mgr.onHubReconnected('hub-1', session());
    await wait(() => mgr.list('hub-1').unrestored?.[0]?.error === 'port_in_use');
    mgr.onHubDisconnected('hub-1');
    assert.deepEqual(
      mgr.list('hub-1').unrestored?.map((u) => [u.error, u.retrying]),
      [['disconnected', true]],
    );
    lo.taken.delete(4000);
    mgr.onHubReconnected('hub-1', session());
    await wait(() => mgr.list('hub-1').forwards.length === 1);
  } finally {
    mgr.closeAll();
  }
});

test('stopping a kept forward that is not made forgets it', async () => {
  const store = memoryStore([saved(4000)]);
  const { mgr, events } = manager({ store, lo: loopback(), connected: () => false });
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

test('the kept forwards that are not made count among the bound', async () => {
  const small = new RemoteForwardsManager({
    sessions: { snapshot: () => ({ state: 'connected', session: fakeSession() }) } as unknown as ConstructorParameters<
      typeof RemoteForwardsManager
    >[0]['sessions'],
    getDeviceId: () => 'dev-1',
    listen: loopback().listen,
    store: memoryStore([saved(4000, { hubId: 'hub-2' }), saved(4001, { hubId: 'hub-2' })]),
    maxForwards: 3,
  });
  try {
    assert.equal((await small.open('hub-1', { m: 'box', port: 5000 })).ok, true);
    assert.deepEqual(await small.open('hub-1', { m: 'box', port: 5001 }), {
      ok: false,
      error: 'too_many',
      message: 'at most 3 forwards allowed',
    });
  } finally {
    small.closeAll();
  }
});

test('a privileged port is forwarded 10000 above it, as on the hub', async () => {
  assert.deepEqual([80, 443, 1023, 1024, 3000, 0, 70000].map(preferredLocalPort), [10080, 10443, 11023, 1024, 3000, 0, 0]);
  // Never the privileged port itself, whatever is free.
  const l = await listenLocalLoopback(1);
  try {
    assert.ok(l.local >= 1024);
  } finally {
    for (const s of l.servers) s.close();
  }
});

test('the file of the kept forwards: private, checked when read', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rfwd-'));
  try {
    const file = join(dir, 'sub', 'remote-forwards.json');
    const store = fileRemoteForwardStore(file);
    assert.deepEqual(store.load(), []);
    store.save([saved(4000, { label: 'API' }), saved(80, { local: 10080 })]);
    assert.deepEqual(store.load(), [saved(4000, { label: 'API' }), saved(80, { local: 10080 })]);
    if (process.platform !== 'win32') {
      assert.equal(statSync(file).mode & 0o777, 0o600);
      assert.equal(statSync(dirname(file)).mode & 0o777, 0o700);
    }
    assert.deepEqual(readdirSync(dirname(file)), ['remote-forwards.json']);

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
    const read = parseSavedRemoteForwards(text);
    assert.equal(read.length, MAX_SAVED_REMOTE_FORWARDS);
    assert.deepEqual([read[0]?.port, read[0]?.label, read[1]?.port], [4000, 'ab', 6000]);
    assert.deepEqual(parseSavedRemoteForwards('{'), []);
    assert.deepEqual(parseSavedRemoteForwards(JSON.stringify({ version: 2, forwards: [saved(4000)] })), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
