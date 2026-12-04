import assert from 'node:assert/strict';
import test from 'node:test';
import type { HublinkSession, MuxStream } from '../../backend/shared/proto/hublink/index';
import { FORWARD_STREAM_CAPABILITY, RemoteForwardsManager } from './remoteForwards';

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

test('RemoteForwardsManager single-shot timer reaps idle auto forward and disarms once empty', async () => {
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
  });

  try {
    mgr.startReaper();
    assert.equal(mgr.hasReapTimer, false);

    // Open one manual forward and one auto forward.
    assert.equal((await mgr.set('hub-1', { m: 'local', port: 3001, mode: 'manual' })).ok, true);
    assert.equal((await mgr.open('hub-1', { m: 'local', port: 4001 })).ok, true);
    assert.equal(mgr.hasReapTimer, true);

    // Touching the auto forward mid-window reschedules expiry and keeps it alive.
    await new Promise((r) => setTimeout(r, 30));
    assert.equal((await mgr.open('hub-1', { m: 'local', port: 4001 })).ok, true);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(mgr.list('hub-1').forwards.length, 2);

    // Wait for single-shot expiry; auto forward is reaped, manual stays, timer disarms.
    const deadline = Date.now() + 2000;
    while (mgr.list('hub-1').forwards.length > 1 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.deepEqual(
      mgr.list('hub-1').forwards.map((f) => [f.port, f.mode]),
      [[3001, 'manual']],
    );
    assert.equal(mgr.hasReapTimer, false);
  } finally {
    mgr.closeAll();
  }
});
