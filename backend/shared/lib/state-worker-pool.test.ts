import { describe, expect, test } from 'bun:test';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { threadId as mainThreadId, Worker } from 'node:worker_threads';
import { Fail } from '#shared/lib/fail.ts';
import { hubWorker } from '#shared/lib/hub-worker.ts';
import { discard } from '#shared/lib/log.ts';
import { StateWorker } from '#shared/lib/state-worker.ts';
import { normalizeDomainKey, StateWorkerPool } from '#shared/lib/state-worker-pool.ts';
import { hubDBBeside } from '#shared/store/hubdb.ts';
import type { PoolFixtureOps, PoolFixtureSlotData } from '#shared/testdata/pool-worker.ts';
import { tempDir } from '#shared/testdata/tempdir.ts';
import type { maintenance } from '#hosts/common/hub-state-worker.ts';
import { WorkerModelCache } from '../../../plugins/providers/hub/modelcache.ts';
import { History } from '../../../plugins/usage/hub/history.ts';
import { WorkerStore } from '../../../plugins/usage/hub/store-worker.ts';
import { AccessLog } from '../../../plugins/vault/hub/accesslog.ts';
import { WorkerAccessLog } from '../../../plugins/vault/hub/accesslog-worker.ts';
import { WorkerAiStore } from '../../../plugins/ai/hub/store-worker.ts';

const FIXTURE_WORKER_URL = new URL('../testdata/pool-worker.ts', import.meta.url);
const HUB_STATE_WORKER_URL = new URL('../../hosts/common/hub-state-worker.ts', import.meta.url);

function fixturePool(opts: { domain?: string; onLog?: (msg: string) => void; closeGraceMs?: number; maxPendingPerSlot?: number } = {}) {
  return new StateWorkerPool({
    domain: opts.domain ?? 'fixture-domain',
    openWorker: () => new Worker(FIXTURE_WORKER_URL, { workerData: { mode: 'pool' } }),
    onLog: opts.onLog,
    closeGraceMs: opts.closeGraceMs,
    maxPendingPerSlot: opts.maxPendingPerSlot,
  });
}

function fixtureStandalone(slot: PoolFixtureSlotData, onLog?: (msg: string) => void) {
  return new StateWorker<PoolFixtureOps>(() => new Worker(FIXTURE_WORKER_URL, { workerData: { mode: 'single', slot } }), onLog);
}

function logWaiter() {
  const seen: string[] = [];
  const waiters = new Map<string, Array<() => void>>();
  const onLog = (msg: string) => {
    seen.push(msg);
    const list = waiters.get(msg);
    if (list) {
      waiters.delete(msg);
      for (const resolve of list) resolve();
    }
  };
  const waitForLog = (needle: string): Promise<void> => {
    if (seen.includes(needle)) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const list = waiters.get(needle) ?? [];
      list.push(resolve);
      waiters.set(needle, list);
    });
  };
  return { onLog, waitForLog, seen };
}

function openGate(gate: Int32Array): void {
  Atomics.store(gate, 0, 1);
  Atomics.notify(gate, 0);
}

const flushTurn = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe('StateWorkerPool', () => {
  test('shares one threadId across the 4 hub-db slots and keeps isolated workers on separate threadIds', async () => {
    const pool = fixturePool({ domain: '/tmp/hub-domain-a.db' });
    const otherDomainPool = fixturePool({ domain: '/tmp/hub-domain-b.db' });
    const standalone = fixtureStandalone({ name: 'isolated' });
    try {
      expect(pool.threadId).toBeNull(); // lazy spawn: no worker thread before first call
      expect(pool.ownsDomain('/tmp/hub-domain-a.db')).toBe(true);
      expect(pool.ownsDomain('/tmp/hub-domain-b.db')).toBe(false);

      const providers = pool.open<PoolFixtureOps>({ name: 'providers' }, { name: 'providers' });
      const usage = pool.open<PoolFixtureOps>({ name: 'usage' }, { name: 'usage' });
      const vault = pool.open<PoolFixtureOps>({ name: 'vault' }, { name: 'vault', priority: 'high' });
      const ai = pool.open<PoolFixtureOps>({ name: 'ai' }, { name: 'ai' });
      const otherSlot = otherDomainPool.open<PoolFixtureOps>({ name: 'whiteboard' }, { name: 'whiteboard' });

      expect(pool.threadId).toBeNull();
      expect(pool.activeSlots).toBe(4);

      const sig = AbortSignal.timeout(5_000);
      const [pInfo, uInfo, vInfo, aInfo] = await Promise.all([
        providers.request('info', sig),
        usage.request('info', sig),
        vault.request('info', sig),
        ai.request('info', sig),
      ]);

      expect(pInfo.threadId).not.toBe(mainThreadId);
      expect(pInfo.threadId).toBe(pool.threadId!);
      expect(uInfo.threadId).toBe(pInfo.threadId);
      expect(vInfo.threadId).toBe(pInfo.threadId);
      expect(aInfo.threadId).toBe(pInfo.threadId);

      // Isolated workers (independent DB domain and standalone worker) run on distinct threads.
      const [isoInfo, otherInfo] = await Promise.all([standalone.request('info', sig), otherSlot.request('info', sig)]);
      expect(isoInfo.threadId).not.toBe(pInfo.threadId);
      expect(otherInfo.threadId).not.toBe(pInfo.threadId);
      expect(otherInfo.threadId).not.toBe(isoInfo.threadId);

      await Promise.all([providers.close(), usage.close(), vault.close(), ai.close()]);
      expect(pool.activeSlots).toBe(0);
    } finally {
      await Promise.all([pool.close(), otherDomainPool.close(), standalone.close()]);
    }
  });

  test('pools real providers, usage, vault, and ai stores on hub-<host>.db and isolates non-domain / maintenance workers', async () => {
    const dir = tempDir('state-pool-real-');
    const settingsFile = join(dir, 'settings-dev.json');
    const hubDb = hubDBBeside(settingsFile, 'settings');
    const otherDb = join(dir, 'independent-plugin.db');

    const pool = new StateWorkerPool({
      domain: hubDb,
      openWorker: () => hubWorker({ kind: 'pool' }),
      onLog: discard,
    });
    const providers = new WorkerModelCache(hubDb, discard, pool);
    const usage = new WorkerStore(hubDb, discard, pool);
    const vault = new WorkerAccessLog({ db: hubDb, logger: discard, pool });
    const ai = new WorkerAiStore(hubDb, discard, false, { pool });
    // Non-matching DB path must NOT enter the hub-db pool.
    const isolatedAi = new WorkerAiStore(otherDb, discard, false, { pool });
    const maintenanceWorker = new StateWorker<typeof maintenance>(() => hubWorker({ kind: 'maintenance' }), discard);

    try {
      expect(pool.activeSlots).toBe(4);
      expect(pool.threadId).toBeNull();

      await providers.put('openai', [{ id: 'gpt-4.1', name: 'GPT-4.1', caps: ['text'] }], 1_700_000_000_000, 'src-1');
      const sharedThread = pool.threadId;
      expect(sharedThread).not.toBeNull();
      expect(sharedThread).not.toBe(mainThreadId);

      const history = new History();
      history.alerts.set('claude:a|weekly||604800|80', { end: 1_800_000_000 });
      expect(await usage.writeHistory(history, [])).toBe('saved');
      expect(pool.threadId).toBe(sharedThread);

      const logged = await vault.add(
        { time: '2026-01-01T00:00:00.000Z', m: 'local', tool: 'get', names: ['API_KEY'], result: 'allowed' },
        false,
        true,
      );
      expect(logged.ok).toBe(true);
      expect(pool.threadId).toBe(sharedThread);

      await ai.recordUsage({
        day: '2026-12-24',
        task: 'explain',
        provider: 'openai',
        model: 'gpt-4.1',
        requests: 1,
        ok: 1,
        inputTokens: 100,
        outputTokens: 25,
        costUsdMicros: 50,
      });
      expect(pool.threadId).toBe(sharedThread);

      // Verify all 4 stores persisted and read back cleanly from the shared hub-<host>.db.
      expect((await providers.get('openai', 'src-1'))?.models[0]?.id).toBe('gpt-4.1');
      expect((await usage.readHistory())?.stored.history.alerts.get('claude:a|weekly||604800|80')).toEqual({ end: 1_800_000_000 });
      expect((await vault.list()).map((r) => r.names?.[0])).toEqual(['API_KEY']);
      expect((await ai.queryUsage('30d', Date.parse('2026-12-24T12:00:00Z'))).totals.requests).toBe(1);

      // Independent DB and maintenance worker run completely outside the pool.
      await isolatedAi.recordUsage({ day: '2026-12-24', task: 'review', provider: 'openai', model: 'gpt-4.1', requests: 1, ok: 1 });
      await maintenanceWorker.request('tidy', AbortSignal.timeout(5_000), settingsFile);
      expect(pool.activeSlots).toBe(4);
      expect(pool.threadId).toBe(sharedThread);
    } finally {
      await Promise.all([providers.close(), usage.close(), vault.close(), ai.close(), isolatedAi.close(), maintenanceWorker.close()]);
      await pool.close();
    }
  });

  test('enforces per-slot backpressure (<16) and fair scheduling so bulk ai writes never starve vault', async () => {
    const { onLog, waitForLog } = logWaiter();
    const pool = fixturePool({ onLog });
    const counters = new Int32Array(new SharedArrayBuffer(16));
    const gate = new Int32Array(new SharedArrayBuffer(4));

    try {
      const ai = pool.open<PoolFixtureOps>({ name: 'ai', counters }, { name: 'ai', priority: 'normal' });
      const usage = pool.open<PoolFixtureOps>({ name: 'usage', counters }, { name: 'usage', priority: 'normal' });
      const providers = pool.open<PoolFixtureOps>({ name: 'providers', counters }, { name: 'providers', priority: 'normal' });
      const vault = pool.open<PoolFixtureOps>({ name: 'vault', counters }, { name: 'vault', priority: 'high' });

      const sig = AbortSignal.timeout(5_000);
      // Warm up open on all 4 slots first so execution sequence measures pure call scheduling.
      await Promise.all([ai.request('info', sig), usage.request('info', sig), providers.request('info', sig), vault.request('info', sig)]);
      Atomics.store(counters, 2, 0); // reset execSeq

      // Occupy the single worker turn with ai#1 blocked on the SharedArrayBuffer gate.
      const aiCalls: Array<Promise<{ seq: number }>> = [ai.write('waitGate', sig, gate, 'ai-1')];
      await waitForLog('blocked:ai-1');

      // Fill ai's per-slot queue to the 16-request limit (1 in-flight + 15 queued).
      for (let i = 2; i <= 16; i++) aiCalls.push(ai.write('info', sig));

      // The 17th call on ai must be rejected immediately with 409 busy.
      await expect(ai.write('info', sig)).rejects.toMatchObject({ code: 'busy', status: 409 });

      // While ai is saturated (16/16), vault, usage, and providers still have full per-slot capacity.
      const u1 = usage.request('info', sig);
      const u2 = usage.request('info', sig);
      const p1 = providers.request('info', sig);
      const v1 = vault.write('info', sig);
      const v2 = vault.write('info', sig);

      // Release ai#1 and let the scheduler drain all queued calls.
      openGate(gate);

      const [aiRes, u1Res, u2Res, p1Res, v1Res, v2Res] = await Promise.all([Promise.all(aiCalls), u1, u2, p1, v1, v2]);

      // ai#1 was already in-flight (seq 1). High-priority vault MUST preempt all queued normal-priority calls.
      expect(aiRes[0]!.seq).toBe(1);
      expect(v1Res.seq).toBe(2);
      expect(v2Res.seq).toBe(3);

      // Normal-priority slots interleave via round-robin instead of waiting behind all 15 ai writes.
      const aiQueuedSeqs = aiRes.slice(1).map((r) => r.seq);
      expect(u1Res.seq).toBeLessThan(aiQueuedSeqs[2]!);
      expect(p1Res.seq).toBeLessThan(aiQueuedSeqs[2]!);
      expect(u2Res.seq).toBeLessThan(aiQueuedSeqs[4]!);

      // Backpressure clears once ai drains.
      expect((await ai.request('info', sig)).name).toBe('ai');
    } finally {
      openGate(gate);
      await pool.close();
    }
  });

  test('preserves SharedArrayBuffer cooperative cancellation for fixture and real AI store writes', async () => {
    const { onLog, waitForLog } = logWaiter();
    const pool = fixturePool({ onLog });
    const counters = new Int32Array(new SharedArrayBuffer(16));
    const gate = new Int32Array(new SharedArrayBuffer(4));
    const cancelled = new Int32Array(new SharedArrayBuffer(4));

    try {
      const aiSlot = pool.open<PoolFixtureOps>({ name: 'ai', counters }, { name: 'ai' });
      const call = aiSlot.write('waitGate', AbortSignal.timeout(5_000), gate, 'sab-cancel', cancelled);
      await waitForLog('blocked:sab-cancel');
      // Mutate SharedArrayBuffer from the main thread while the worker is executing.
      Atomics.store(cancelled, 0, 1);
      openGate(gate);
      const res = await call;
      expect(res.wasCancelled).toBe(true);
      expect(Atomics.load(counters, 3)).toBe(0);
    } finally {
      openGate(gate);
      await pool.close();
    }

    // End-to-end verification with the real WorkerAiStore on a hub-db StateWorkerPool.
    const dir = tempDir('state-pool-ai-sab-');
    const hubDb = hubDBBeside(join(dir, 'settings-dev.json'), 'settings');
    const realPool = new StateWorkerPool({
      domain: hubDb,
      openWorker: () => hubWorker({ kind: 'pool' }),
      onLog: discard,
    });
    const aiStore = new WorkerAiStore(hubDb, discard, false, { pool: realPool });
    try {
      const withdrawn = new Int32Array(new SharedArrayBuffer(4));
      Atomics.store(withdrawn, 0, 1);
      await aiStore.recordUsage(
        {
          day: '2026-12-24',
          task: 'explain',
          provider: 'openai',
          model: 'gpt-4.1',
          requests: 1,
          ok: 1,
          inputTokens: 100,
          outputTokens: 50,
          costUsdMicros: 999,
          costStatus: 'estimated',
          priceVersion: 'v1',
        },
        withdrawn,
      );
      const summary = await aiStore.queryUsage('30d', Date.parse('2026-12-24T12:00:00Z'));
      expect(summary.totals.requests).toBe(1);
      expect(summary.totals.costUsdMicros).toBe(0);
      expect(summary.totals.costs?.[0]).toMatchObject({ status: 'missing_price', version: '' });
    } finally {
      await aiStore.close();
      await realPool.close();
    }
  });

  test('graceful slot.close() runs dispose() and leaves sibling slots untouched on the same threadId', async () => {
    const pool = fixturePool();
    const countersA = new Int32Array(new SharedArrayBuffer(16));
    const countersB = new Int32Array(new SharedArrayBuffer(16));
    const countersUnused = new Int32Array(new SharedArrayBuffer(16));
    try {
      // Closing an unused slot never spawns a worker thread.
      const unused = pool.open<PoolFixtureOps>({ name: 'unused', counters: countersUnused }, { name: 'unused' });
      await unused.close();
      expect(pool.threadId).toBeNull();
      expect(Atomics.load(countersUnused, 0)).toBe(0);

      const slotA = pool.open<PoolFixtureOps>({ name: 'a', counters: countersA }, { name: 'a' });
      const slotB = pool.open<PoolFixtureOps>({ name: 'b', counters: countersB }, { name: 'b' });
      const sig = AbortSignal.timeout(5_000);

      const t1 = (await slotA.request('info', sig)).threadId;
      await slotB.write('setState', sig, 42);
      expect((await slotB.request('info', sig)).threadId).toBe(t1);

      await slotA.close();
      expect(Atomics.load(countersA, 1)).toBe(1); // slotA.dispose() ran
      expect(Atomics.load(countersB, 1)).toBe(0); // slotB was NOT disposed
      expect(pool.threadId).toBe(t1); // same worker thread still alive
      expect(pool.activeSlots).toBe(1);

      // Closed slot refuses further work; sibling retains its in-memory state on the same thread.
      await expect(slotA.request('info', sig)).rejects.toMatchObject({ code: 'io', status: 500 });
      const bAfter = await slotB.request('info', sig);
      expect(bAfter.threadId).toBe(t1);
      expect(bAfter.state).toBe(42);
    } finally {
      await pool.close();
    }

    // Real Vault slot flushes its coalesced non-durable record on graceful close while AI stays alive.
    const dir = tempDir('state-pool-vault-close-');
    const hubDb = hubDBBeside(join(dir, 'settings-dev.json'), 'settings');
    const realPool = new StateWorkerPool({
      domain: hubDb,
      openWorker: () => hubWorker({ kind: 'pool' }),
      onLog: discard,
    });
    const vault = new WorkerAccessLog({ db: hubDb, logger: discard, flushEveryMs: 60_000, pool: realPool });
    const ai = new WorkerAiStore(hubDb, discard, false, { pool: realPool });
    try {
      const rec = { time: '2026-01-01T00:00:00.000Z', m: 'm1', tool: 'get', names: ['K'], result: 'not_found' };
      await vault.add(rec, true, false);
      await vault.add(rec, true, false); // coalesced in memory, waiting on 60s flush timer
      const sharedThread = realPool.threadId;
      expect(sharedThread).not.toBeNull();

      await ai.addCounters({ day: '2026-12-24', kind: 'complete', provider: 'openai', model: 'gpt-4.1', counters: { ok: 1 } });
      expect(realPool.threadId).toBe(sharedThread);

      // Closing vault flushes the coalesced count=2 record via close/dispose without disturbing ai.
      await vault.close();
      expect(realPool.threadId).toBe(sharedThread);
      const counters = await ai.queryCounters('30d', Date.parse('2026-12-24T12:00:00Z'));
      expect(counters.find((c) => c.name === 'ok')?.value).toBe(1);

      const persisted = new AccessLog({ db: hubDb, logger: discard });
      try {
        expect(persisted.list()[0]?.count).toBe(2);
      } finally {
        persisted.close();
      }
    } finally {
      await ai.close();
      await realPool.close();
    }
  });

  test('terminates hung worker after closeGraceMs, fails in-flight calls, and lazily respawns surviving slots', async () => {
    const { onLog, waitForLog } = logWaiter();
    const pool = fixturePool({ onLog, closeGraceMs: 40 });
    const stuckGate = new Int32Array(new SharedArrayBuffer(4));
    const survivorCounters = new Int32Array(new SharedArrayBuffer(16));

    try {
      const hungSlot = pool.open<PoolFixtureOps>({ name: 'hung' }, { name: 'hung' });
      const survivor = pool.open<PoolFixtureOps>({ name: 'survivor', counters: survivorCounters }, { name: 'survivor' });
      const sig = AbortSignal.timeout(5_000);

      const before = await survivor.request('info', sig);
      expect(Atomics.load(survivorCounters, 0)).toBe(1);

      // Block the worker thread synchronously on stuckGate (simulates hung NFS/SQLite syscall).
      const hungCall = hungSlot.request('waitGate', sig, stuckGate, 'hung-1');
      await waitForLog('blocked:hung-1');

      // Graceful close exceeds closeGraceMs -> terminates stuck thread and fails in-flight call.
      await hungSlot.close();
      await expect(hungCall).rejects.toMatchObject({ code: 'io', status: 500 });

      // Lazy respawn: no new worker thread is created while idle after termination.
      expect(pool.threadId).toBeNull();
      expect(pool.activeSlots).toBe(1);

      // Next call on surviving slot lazily spawns a fresh worker thread and re-opens the slot.
      const after = await survivor.request('info', sig);
      expect(after.threadId).not.toBe(before.threadId);
      expect(after.threadId).toBe(pool.threadId!);
      expect(Atomics.load(survivorCounters, 0)).toBe(2);
    } finally {
      await pool.close();
    }
  });

  test('recovers queued calls on a surviving slot when a sibling slot hangs in dispose()', async () => {
    const { onLog, waitForLog } = logWaiter();
    const pool = fixturePool({ onLog, closeGraceMs: 40 });
    const hangGate = new Int32Array(new SharedArrayBuffer(4));
    const survivorCounters = new Int32Array(new SharedArrayBuffer(16));

    try {
      const hungDispose = pool.open<PoolFixtureOps>({ name: 'hung-dispose', hangDispose: true, hangGate }, { name: 'hung-dispose' });
      const survivor = pool.open<PoolFixtureOps>({ name: 'survivor', counters: survivorCounters }, { name: 'survivor' });
      const sig = AbortSignal.timeout(5_000);

      const t1 = (await hungDispose.request('info', sig)).threadId;
      expect((await survivor.request('info', sig)).threadId).toBe(t1);

      const closing = hungDispose.close();
      await waitForLog('dispose-blocked:hung-dispose');

      // Queued while sibling dispose() is stuck: must NOT fail, recovers on the replacement worker.
      const queuedSurvivorCall = survivor.request('info', sig);
      await closing;
      const recovered = await queuedSurvivorCall;
      expect(recovered.threadId).not.toBe(t1);
      expect(Atomics.load(survivorCounters, 0)).toBe(2);
    } finally {
      await pool.close();
    }
  });

  test('preserves write-lease safety and read cancellation backpressure semantics', async () => {
    const { onLog, waitForLog } = logWaiter();
    const pool = fixturePool({ onLog, closeGraceMs: 40, maxPendingPerSlot: 2 });
    const counters = new Int32Array(new SharedArrayBuffer(16));
    const gate1 = new Int32Array(new SharedArrayBuffer(4));
    const gate2 = new Int32Array(new SharedArrayBuffer(4));
    const stuckGate = new Int32Array(new SharedArrayBuffer(4));

    try {
      const slot = pool.open<PoolFixtureOps>({ name: 'writer', counters }, { name: 'writer' });

      // 1) Cancelled in-flight read rejects immediately while still occupying its pending slot until worker returns.
      const readAc = new AbortController();
      const readCall = slot.request('waitGate', readAc.signal, gate1, 'read-cancel');
      await waitForLog('blocked:read-cancel');
      const queuedRead = slot.request('info', AbortSignal.timeout(5_000));
      readAc.abort(new Error('read aborted'));
      await expect(readCall).rejects.toThrow('read aborted');
      // Pending count is still 2/2 (cancelled in-flight read + queued read) until gate1 opens.
      await expect(slot.request('info', AbortSignal.timeout(5_000))).rejects.toMatchObject({ code: 'busy', status: 409 });
      openGate(gate1);
      expect((await queuedRead).name).toBe('writer');

      // 2) Cancelled in-flight write keeps its lease until the worker acknowledges completion.
      const writeAc = new AbortController();
      let writeSettled = false;
      const writeCall = slot.write('waitGate', writeAc.signal, gate2, 'write-lease');
      const tracked = writeCall.then(
        () => {
          writeSettled = true;
        },
        () => {
          writeSettled = true;
        },
      );
      await waitForLog('blocked:write-lease');

      // Queue a second write behind gate2 and abort it BEFORE dispatch: must reject immediately and never execute.
      const queuedWriteAc = new AbortController();
      const beforeWrites = Atomics.load(counters, 3);
      const queuedWrite = slot.write('setState', queuedWriteAc.signal, 999);
      queuedWriteAc.abort(new Error('queued write aborted'));
      await expect(queuedWrite).rejects.toThrow('queued write aborted');

      // Abort the in-flight write: lease MUST stay held until worker returns.
      writeAc.abort(new Error('write aborted'));
      await flushTurn();
      expect(writeSettled).toBe(false);

      openGate(gate2);
      await tracked;
      await expect(writeCall).rejects.toThrow('write aborted');
      // Queued write that was aborted before dispatch never mutated state.
      expect((await slot.request('info', AbortSignal.timeout(5_000))).state).toBe(0);
      expect(Atomics.load(counters, 3)).toBe(beforeWrites + 1);

      // 3) Cancelled hung write stays pending until worker termination proves the writer exited.
      const hungAc = new AbortController();
      let hungSettled = false;
      const hungWrite = slot.write('waitGate', hungAc.signal, stuckGate, 'hung-write');
      const hungTracked = hungWrite.then(
        () => {
          hungSettled = true;
        },
        () => {
          hungSettled = true;
        },
      );
      await waitForLog('blocked:hung-write');
      hungAc.abort(new Error('hung write aborted'));
      await flushTurn();
      expect(hungSettled).toBe(false);

      await slot.close();
      await hungTracked;
      expect(hungSettled).toBe(true);
      await expect(hungWrite).rejects.toThrow('hung write aborted');
    } finally {
      openGate(gate1);
      openGate(gate2);
      await pool.close();
    }
  });

  test('handles unexpected worker crash without spin-looping and lazily recovers surviving slots', async () => {
    const pool = fixturePool({ onLog: discard });
    const survivorCounters = new Int32Array(new SharedArrayBuffer(16));
    try {
      const crasher = pool.open<PoolFixtureOps>({ name: 'crasher' }, { name: 'crasher' });
      const survivor = pool.open<PoolFixtureOps>({ name: 'survivor', counters: survivorCounters }, { name: 'survivor' });
      const sig = AbortSignal.timeout(5_000);

      const t1 = (await survivor.request('info', sig)).threadId;
      const err = await crasher.request('crashWorker', sig).catch((e) => e);
      expect(err).toBeInstanceOf(Fail);
      expect(err).toMatchObject({ code: 'io', status: 500 });
      expect(pool.threadId).toBeNull();

      // Next explicit call lazily respawns and re-opens the surviving slot on a new threadId.
      const recovered = await survivor.request('info', sig);
      expect(recovered.threadId).not.toBe(t1);
      expect(Atomics.load(survivorCounters, 0)).toBe(2);
    } finally {
      await pool.close();
    }
  });

  test('propagates typed Fail errors from operations', async () => {
    const pool = fixturePool({ onLog: discard });
    try {
      const slot = pool.open<PoolFixtureOps>({ name: 'err' }, { name: 'err' });
      const err = await slot.request('failOp', AbortSignal.timeout(5_000), 'read_only', 403, 'cannot write').catch((e) => e);
      expect(err).toBeInstanceOf(Fail);
      expect(err).toMatchObject({ code: 'read_only', status: 403, message: 'cannot write' });
    } finally {
      await pool.close();
    }
  });

  test('ownsDomain handles empty strings, relative paths, symlinked parent dirs, leaf symlinks, and Windows path casing', async () => {
    const root = tempDir('state-pool-domain-');
    const realDir = join(root, 'real');
    const linkDir = join(root, 'link');
    mkdirSync(realDir, { recursive: true });
    const dbPath = join(realDir, 'hub-host.db');
    writeFileSync(dbPath, '');
    const pool = fixturePool({ domain: dbPath });
    try {
      expect(pool.ownsDomain('')).toBe(false);
      expect(pool.ownsDomain('hub-host.db')).toBe(false);
      expect(pool.ownsDomain('./real/hub-host.db')).toBe(false);
      expect(pool.ownsDomain(dbPath)).toBe(true);

      if (process.platform !== 'win32') {
        symlinkSync(realDir, linkDir);
        // Symlinked parent directory resolves to the same physical hub-<host>.db.
        expect(pool.ownsDomain(join(linkDir, 'hub-host.db'))).toBe(true);
        // Also works when an intermediate child directory does not exist yet.
        const futurePool = fixturePool({ domain: join(realDir, 'missing', 'hub-host.db') });
        expect(futurePool.ownsDomain(join(linkDir, 'missing', 'hub-host.db'))).toBe(true);
        await futurePool.close();

        // Leaf DB symlinks must NOT be followed as matching the target file.
        const leafLink = join(realDir, 'symlink-hub.db');
        symlinkSync(dbPath, leafLink);
        expect(pool.ownsDomain(leafLink)).toBe(false);
      }

      // Windows case-insensitive normalization (pure helper tested on every platform).
      expect(normalizeDomainKey('C:\\Users\\Alice\\.app\\hub-win.db', 'win32')).toBe(
        normalizeDomainKey('c:/users/alice/.app/hub-win.db', 'win32'),
      );
      expect(normalizeDomainKey('', 'win32')).toBe('');
      expect(normalizeDomainKey('relative\\hub.db', 'win32')).toBe('relative\\hub.db');
    } finally {
      await pool.close();
    }
  });

  test('drains all queued calls promptly when openWorker() throws and recovers once spawning succeeds', async () => {
    const { onLog, waitForLog } = logWaiter();
    let shouldThrow = true;
    const pool = new StateWorkerPool({
      domain: 'spawn-fail',
      onLog,
      closeGraceMs: 40,
      openWorker: () => {
        if (shouldThrow) throw new Error('spawn failed');
        return new Worker(FIXTURE_WORKER_URL, { workerData: { mode: 'pool' } });
      },
    });
    const stuckGate = new Int32Array(new SharedArrayBuffer(4));

    try {
      const slotA = pool.open<PoolFixtureOps>({ name: 'a' }, { name: 'a' });
      const slotB = pool.open<PoolFixtureOps>({ name: 'b' }, { name: 'b' });
      const sig = AbortSignal.timeout(5_000);

      // Enqueue multiple calls across slots while openWorker throws: none may strand.
      const firstBatch = await Promise.allSettled([slotA.request('info', sig), slotA.request('info', sig), slotB.request('info', sig)]);
      for (const r of firstBatch) {
        expect(r.status).toBe('rejected');
        if (r.status === 'rejected') expect(r.reason).toMatchObject({ code: 'io', status: 500 });
      }
      expect(pool.threadId).toBeNull();

      // Recovery: once openWorker succeeds, the same slots run cleanly.
      shouldThrow = false;
      const t1 = (await slotA.request('info', sig)).threadId;
      expect(t1).toBe(pool.threadId!);

      // Also verify respawn failure after a hung-slot termination drains >=2 queued calls across surviving slots.
      const hung = pool.open<PoolFixtureOps>({ name: 'hung' }, { name: 'hung' });
      const hungCall = hung.request('waitGate', sig, stuckGate, 'respawn-fail');
      await waitForLog('blocked:respawn-fail');
      shouldThrow = true;
      const queuedA = slotA.request('info', sig);
      const queuedB = slotB.request('info', sig);
      await hung.close();
      await expect(hungCall).rejects.toMatchObject({ code: 'io', status: 500 });
      const secondBatch = await Promise.allSettled([queuedA, queuedB]);
      for (const r of secondBatch) {
        expect(r.status).toBe('rejected');
        if (r.status === 'rejected') expect(r.reason).toMatchObject({ code: 'io', status: 500 });
      }
      expect(pool.threadId).toBeNull();
    } finally {
      await pool.close();
    }
  });

  test('DataCloneError fails only the offending call without killing the worker or sibling slots', async () => {
    const pool = fixturePool({ onLog: discard });
    try {
      const slotA = pool.open<PoolFixtureOps>({ name: 'a' }, { name: 'a' });
      const slotB = pool.open<PoolFixtureOps>({ name: 'b' }, { name: 'b' });
      const badOpenSlot = pool.open<PoolFixtureOps>({ name: 'bad', fn: () => {} } as unknown as PoolFixtureSlotData, { name: 'bad' });
      const sig = AbortSignal.timeout(5_000);

      const t1 = (await slotA.request('info', sig)).threadId;
      await slotB.write('setState', sig, 7);

      // Non-cloneable argument on slotA must fail only slotA's call with DataCloneError.
      const cloneErr = await slotA.request('info', sig, () => {}).catch((e) => e);
      expect((cloneErr as Error).name).toBe('DataCloneError');
      expect(pool.threadId).toBe(t1);

      // Non-cloneable slot data during open must fail only badOpenSlot without killing the thread.
      const openCloneErr = await badOpenSlot.request('info', sig).catch((e) => e);
      expect((openCloneErr as Error).name).toBe('DataCloneError');
      expect(pool.threadId).toBe(t1);

      // Both slotA and slotB stay healthy on the original threadId with state intact.
      expect((await slotA.request('info', sig)).threadId).toBe(t1);
      const bRes = await slotB.request('info', sig);
      expect(bRes.threadId).toBe(t1);
      expect(bRes.state).toBe(7);
    } finally {
      await pool.close();
    }
  });

  test('handles open() failure without killing siblings and open() hang via closeGraceMs recovery', async () => {
    const { onLog, waitForLog } = logWaiter();
    const pool = fixturePool({ onLog, closeGraceMs: 40 });
    const survivorCounters = new Int32Array(new SharedArrayBuffer(16));
    const stuckOpenGate = new Int32Array(new SharedArrayBuffer(4));

    try {
      const survivor = pool.open<PoolFixtureOps>({ name: 'survivor', counters: survivorCounters }, { name: 'survivor' });
      const failSlot = pool.open<PoolFixtureOps>({ name: 'fail-open', failOpen: true }, { name: 'fail-open' });
      const hungOpenSlot = pool.open<PoolFixtureOps>({ name: 'hung-open', openGate: stuckOpenGate }, { name: 'hung-open' });
      const sig = AbortSignal.timeout(5_000);

      const t1 = (await survivor.request('info', sig)).threadId;

      // 1) open() throws Fail -> propagates typed error, keeps worker and sibling healthy.
      const openErr = await failSlot.request('info', sig).catch((e) => e);
      expect(openErr).toBeInstanceOf(Fail);
      expect(openErr).toMatchObject({ code: 'bad_config', status: 400 });
      expect(pool.threadId).toBe(t1);
      expect((await survivor.request('info', sig)).threadId).toBe(t1);

      // 2) open() hangs -> slot.close() terminates after closeGraceMs and surviving slot recovers lazily.
      const hungCallErr = hungOpenSlot.request('info', sig).catch((e) => e);
      await waitForLog('open-blocked:hung-open');
      await hungOpenSlot.close();
      expect(await hungCallErr).toMatchObject({ code: 'io', status: 500 });
      expect(pool.threadId).toBeNull();

      const recovered = await survivor.request('info', sig);
      expect(recovered.threadId).not.toBe(t1);
      expect(Atomics.load(survivorCounters, 0)).toBe(2);
    } finally {
      await pool.close();
    }
  });

  test('handles slot.close() racing with opening, double slot.close(), and slot.close() racing with pool.close()', async () => {
    // 1) slot.close() racing with in-progress open (then gate opens) + double slot.close().
    const { onLog, waitForLog } = logWaiter();
    const pool = fixturePool({ onLog });
    const gateForOpen = new Int32Array(new SharedArrayBuffer(4));
    const racingCounters = new Int32Array(new SharedArrayBuffer(16));
    const siblingCounters = new Int32Array(new SharedArrayBuffer(16));
    try {
      const sibling = pool.open<PoolFixtureOps>({ name: 'sibling', counters: siblingCounters }, { name: 'sibling' });
      const racing = pool.open<PoolFixtureOps>({ name: 'racing', openGate: gateForOpen, counters: racingCounters }, { name: 'racing' });
      const sig = AbortSignal.timeout(5_000);

      const t1 = (await sibling.request('info', sig)).threadId;
      const callDuringOpen = racing.request('info', sig);
      await waitForLog('open-blocked:racing');

      // Double concurrent slot.close() while open is still in flight.
      const close1 = racing.close();
      const close2 = racing.close();
      await expect(callDuringOpen).rejects.toMatchObject({ code: 'io', status: 500 });

      openGate(gateForOpen);
      await Promise.all([close1, close2]);
      expect(Atomics.load(racingCounters, 1)).toBe(1); // dispose() ran exactly once
      expect(pool.threadId).toBe(t1); // sibling undisturbed on same thread
      expect((await sibling.request('info', sig)).threadId).toBe(t1);

      // 2) slot.close() racing concurrently with pool.close().
      const cA = new Int32Array(new SharedArrayBuffer(16));
      const cB = new Int32Array(new SharedArrayBuffer(16));
      const slotA = pool.open<PoolFixtureOps>({ name: 'a', counters: cA }, { name: 'a' });
      const slotB = pool.open<PoolFixtureOps>({ name: 'b', counters: cB }, { name: 'b' });
      await Promise.all([slotA.request('info', sig), slotB.request('info', sig)]);
      await Promise.all([slotA.close(), pool.close()]);
      expect(Atomics.load(cA, 1)).toBe(1);
      expect(Atomics.load(cB, 1)).toBe(1);
      expect(Atomics.load(siblingCounters, 1)).toBe(1);
      expect(pool.threadId).toBeNull();
      expect(pool.activeSlots).toBe(0);
    } finally {
      openGate(gateForOpen);
      await pool.close();
    }
  });

  test('WorkerAccessLog.close() skips spawning unused pooled slot and recovers via closeGraceMs on a locked disk', async () => {
    const dir = tempDir('state-pool-vault-stall-');
    const hubDb = hubDBBeside(join(dir, 'settings-dev.json'), 'settings');

    // 1) Closing an unused pooled WorkerAccessLog must not spawn a worker thread.
    const unusedPool = new StateWorkerPool({
      domain: hubDb,
      openWorker: () => hubWorker({ kind: 'pool' }),
      onLog: discard,
    });
    try {
      const unusedVault = new WorkerAccessLog({ db: hubDb, logger: discard, pool: unusedPool });
      await unusedVault.close();
      expect(unusedPool.threadId).toBeNull();
      expect(unusedPool.activeSlots).toBe(0);
    } finally {
      await unusedPool.close();
    }

    // 2) Stalled disk during flush in WorkerAccessLog.close() must NOT deadlock:
    //    closeGraceMs terminates the blocked worker and a surviving sibling slot recovers cleanly.
    const { onLog, waitForLog } = logWaiter();
    const hangGate = new Int32Array(new SharedArrayBuffer(4));
    const siblingCounters = new Int32Array(new SharedArrayBuffer(16));
    const stallPool = new StateWorkerPool({
      domain: hubDb,
      openWorker: () => new Worker(FIXTURE_WORKER_URL, { workerData: { mode: 'vault-stall', hangGate, counters: siblingCounters } }),
      onLog,
      closeGraceMs: 40,
    });
    const vault = new WorkerAccessLog({ db: hubDb, logger: onLog, pool: stallPool });
    const sibling = stallPool.open<PoolFixtureOps>({ name: 'ai-sibling' }, { name: 'ai-sibling' });
    const sig = AbortSignal.timeout(5_000);
    try {
      const rec = { time: '2026-01-01T00:00:00.000Z', m: 'm1', tool: 'get', names: ['K'], result: 'allowed' };
      expect((await vault.add(rec, false, true)).ok).toBe(true);
      const t1 = (await sibling.request('info', sig)).threadId;
      expect(stallPool.threadId).toBe(t1);

      // Pooled vault.close() invokes ops.dispose() (which stalls on hangGate) -> closeGraceMs terminates without hanging.
      const closing = vault.close();
      await waitForLog('vault-dispose-stalled');
      await closing;
      expect(stallPool.threadId).toBeNull();

      // Surviving sibling lazily respawns on a fresh worker thread and re-opens cleanly.
      const after = await sibling.request('info', sig);
      expect(after.threadId).not.toBe(t1);
      expect(Atomics.load(siblingCounters, 0)).toBe(2);
    } finally {
      await sibling.close();
      await stallPool.close();
    }
  });

  test('hub-state-worker.ts (compiled entry point) serves kind=pool for built-in stores and rejects non-pooled kinds & dispose RPC', async () => {
    const dir = tempDir('state-pool-hub-entry-');
    const hubDb = hubDBBeside(join(dir, 'settings-dev.json'), 'settings');
    const pool = new StateWorkerPool({
      domain: hubDb,
      openWorker: () => new Worker(HUB_STATE_WORKER_URL, { workerData: { kind: 'pool' } }),
      onLog: discard,
    });
    const providers = new WorkerModelCache(hubDb, discard, pool);
    const usage = new WorkerStore(hubDb, discard, pool);
    const vault = new WorkerAccessLog({ db: hubDb, logger: discard, pool });
    const ai = new WorkerAiStore(hubDb, discard, false, { pool });
    const sig = AbortSignal.timeout(5_000);

    try {
      await providers.put('openai', [{ id: 'gpt-4.1', name: 'GPT-4.1', caps: ['text'] }], 1_700_000_000_000, 'compiled');
      const t1 = pool.threadId;
      expect(t1).not.toBeNull();
      expect((await providers.get('openai', 'compiled'))?.models[0]?.id).toBe('gpt-4.1');
      expect((await usage.readHistory())?.stored.accounts).toEqual([]);
      expect((await vault.list()).length).toBe(0);
      expect((await ai.queryUsage('30d', Date.parse('2026-12-24T12:00:00Z'))).totals.requests).toBe(0);
      expect(pool.threadId).toBe(t1);

      // Non-pooled kinds must be rejected by hub-state-worker.ts's pool mode.
      const whiteboardSlot = pool.open<PoolFixtureOps>({ kind: 'whiteboard', path: join(dir, 'wb.db') }, { name: 'whiteboard' });
      const maintenanceSlot = pool.open<PoolFixtureOps>({ kind: 'maintenance' }, { name: 'maintenance' });
      const wbErr = await whiteboardSlot.request('info', sig).catch((e) => e);
      expect(wbErr).toBeInstanceOf(Fail);
      expect(wbErr).toMatchObject({ code: 'io', status: 500 });
      const maintErr = await maintenanceSlot.request('info', sig).catch((e) => e);
      expect(maintErr).toBeInstanceOf(Fail);
      expect(maintErr).toMatchObject({ code: 'io', status: 500 });

      // Runtime guard: 'dispose' and Object.prototype methods cannot be invoked via RPC call messages.
      const rawSlot = pool.open<Record<string, (s: AbortSignal) => unknown>>({ kind: 'providers', path: hubDb }, { name: 'providers-raw' });
      const disposeErr = await rawSlot.request('dispose' as never, sig).catch((e) => e);
      expect(disposeErr).toBeInstanceOf(Fail);
      expect(disposeErr).toMatchObject({
        code: 'io',
        status: 500,
        message: 'unknown state worker operation: dispose',
      });
      const protoErr = await rawSlot.request('toString' as never, sig).catch((e) => e);
      expect(protoErr).toBeInstanceOf(Fail);
      expect(protoErr).toMatchObject({
        code: 'io',
        status: 500,
        message: 'unknown state worker operation: toString',
      });
      await Promise.all([whiteboardSlot.close(), maintenanceSlot.close(), rawSlot.close()]);
      expect(pool.threadId).toBe(t1);
    } finally {
      await Promise.all([providers.close(), usage.close(), vault.close(), ai.close()]);
      await pool.close();
    }
  });

  test('holds sibling dispatch after open when another slot is closing, recovers on respawn, and updates activeSlots before respawn', async () => {
    const { onLog, waitForLog } = logWaiter();
    const stuckDisposeGate = new Int32Array(new SharedArrayBuffer(4));
    const gateForOpenB = new Int32Array(new SharedArrayBuffer(4));
    const countersB = new Int32Array(new SharedArrayBuffer(16));
    const activeSlotsAtSpawn: number[] = [];
    let pool!: StateWorkerPool;
    pool = new StateWorkerPool({
      domain: 'open-during-close',
      onLog,
      closeGraceMs: 40,
      openWorker: () => {
        activeSlotsAtSpawn.push(pool.activeSlots);
        return new Worker(FIXTURE_WORKER_URL, { workerData: { mode: 'pool' } });
      },
    });

    try {
      const slotA = pool.open<PoolFixtureOps>({ name: 'slotA', hangDispose: true, hangGate: stuckDisposeGate }, { name: 'slotA' });
      const slotB = pool.open<PoolFixtureOps>({ name: 'slotB', openGate: gateForOpenB, counters: countersB }, { name: 'slotB' });
      const sig = AbortSignal.timeout(5_000);

      const t1 = (await slotA.request('info', sig)).threadId;
      expect(activeSlotsAtSpawn).toEqual([2]);

      // Start opening slotB (blocks on gateForOpenB), then begin closing slotA while slotB is opening.
      const callB = slotB.request('info', sig);
      await waitForLog('open-blocked:slotB');
      const closingA = slotA.close();

      // Release slotB's open: worker posts 'opened' for slotB then enters slotA's hung dispose().
      // Because closingSlots.size > 0, callB is re-queued instead of being sent behind hung dispose().
      openGate(gateForOpenB);
      await waitForLog('dispose-blocked:slotA');

      await closingA;
      const resB = await callB;
      expect(resB.threadId).not.toBe(t1);
      expect(Atomics.load(countersB, 0)).toBe(2); // opened once on T1, re-opened on T2
      // On respawn, slotA was already removed so openWorker() observed activeSlots === 1.
      expect(activeSlotsAtSpawn).toEqual([2, 1]);
    } finally {
      openGate(gateForOpenB);
      await pool.close();
    }
  });

  test('re-opens a slot whose synchronous open() previously failed without leaking worker state', async () => {
    const pool = fixturePool({ onLog: discard });
    const allowOpen = new Int32Array(new SharedArrayBuffer(4));
    const counters = new Int32Array(new SharedArrayBuffer(16));
    try {
      const flaky = pool.open<PoolFixtureOps>({ name: 'flaky', failOpenUntil: allowOpen, counters }, { name: 'flaky' });
      const sig = AbortSignal.timeout(5_000);

      const firstErr = await flaky.request('info', sig).catch((e) => e);
      expect(firstErr).toBeInstanceOf(Fail);
      expect(firstErr).toMatchObject({ code: 'bad_config', status: 400 });
      expect(Atomics.load(counters, 0)).toBe(0);

      // Flip the flag and retry on the exact same slot: succeeds cleanly and disposes once on close.
      Atomics.store(allowOpen, 0, 1);
      const ok = await flaky.request('info', sig);
      expect(ok.name).toBe('flaky');
      expect(Atomics.load(counters, 0)).toBe(1);
      await flaky.close();
      expect(Atomics.load(counters, 1)).toBe(1);
    } finally {
      await pool.close();
    }
  });

  test('sustained high-priority burst yields to normal slots after burst cap instead of starving them', async () => {
    const { onLog, waitForLog } = logWaiter();
    const pool = fixturePool({ onLog });
    const counters = new Int32Array(new SharedArrayBuffer(16));
    const gate = new Int32Array(new SharedArrayBuffer(4));

    try {
      const vault = pool.open<PoolFixtureOps>({ name: 'vault', counters }, { name: 'vault', priority: 'high' });
      const usage = pool.open<PoolFixtureOps>({ name: 'usage', counters }, { name: 'usage', priority: 'normal' });
      const ai = pool.open<PoolFixtureOps>({ name: 'ai', counters }, { name: 'ai', priority: 'normal' });
      const sig = AbortSignal.timeout(5_000);

      await Promise.all([vault.request('info', sig), usage.request('info', sig), ai.request('info', sig)]);
      Atomics.store(counters, 2, 0);

      // Block the single worker turn with ai#1, then flood 8 high-priority vault writes alongside normal work.
      const blocker = ai.write('waitGate', sig, gate, 'burst-gate');
      await waitForLog('blocked:burst-gate');
      const vaultCalls = Array.from({ length: 8 }, () => vault.write('info', sig));
      const normal1 = usage.request('info', sig);
      const normal2 = ai.request('info', sig);

      openGate(gate);
      const [blockerRes, vaultRes, n1Res, n2Res] = await Promise.all([blocker, Promise.all(vaultCalls), normal1, normal2]);

      expect(blockerRes.seq).toBe(1);
      // First 4 high-priority calls preempt normal work (seqs 2..5), then normal1 runs at seq 6 before vault[4..7].
      expect(vaultRes.slice(0, 4).map((r) => r.seq)).toEqual([2, 3, 4, 5]);
      expect(n1Res.seq).toBe(6);
      expect(vaultRes.slice(4, 8).map((r) => r.seq)).toEqual([7, 8, 9, 10]);
      expect(n2Res.seq).toBe(11);
    } finally {
      openGate(gate);
      await pool.close();
    }
  });

  test('worker crash mid-closeSlot resolves slot.close() promptly (< closeGraceMs) and lets surviving slots recover lazily', async () => {
    // Use a large closeGraceMs (30s) so this test can only pass if crash teardown resolves close() immediately.
    const pool = fixturePool({ onLog: discard, closeGraceMs: 30_000 });
    const survivorCounters = new Int32Array(new SharedArrayBuffer(16));
    try {
      const crashClose = pool.open<PoolFixtureOps>({ name: 'crash-close', crashOnDispose: true }, { name: 'crash-close' });
      const survivor = pool.open<PoolFixtureOps>({ name: 'survivor', counters: survivorCounters }, { name: 'survivor' });
      const sig = AbortSignal.timeout(5_000);

      const t1 = (await crashClose.request('info', sig)).threadId;
      expect((await survivor.request('info', sig)).threadId).toBe(t1);

      await crashClose.close();
      expect(pool.threadId).toBeNull();
      expect(pool.activeSlots).toBe(1);

      const recovered = await survivor.request('info', sig);
      expect(recovered.threadId).not.toBe(t1);
      expect(Atomics.load(survivorCounters, 0)).toBe(2);
    } finally {
      await pool.close();
    }
  });
});
