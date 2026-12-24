// Test fixture worker supporting both pooled (serveStateWorkerPool) and
// standalone (serveStateWorker) modes for deterministic concurrency tests.
import { threadId, workerData } from 'node:worker_threads';
import { Fail } from '#shared/lib/fail.ts';
import { serveStateWorker, stateLog } from '#shared/lib/state-worker.ts';
import { serveStateWorkerPool } from '#shared/lib/state-worker-pool.ts';

export interface PoolFixtureSlotData {
  readonly name: string;
  /** Shared Int32Array counters: [openCount, disposeCount, execSeq, writeCommitted]. */
  readonly counters?: Int32Array;
  /** When true, opening the slot fails with a typed Fail error. */
  readonly failOpen?: boolean;
  /** When set and gate[0] === 0, open throws synchronously until flipped to 1. */
  readonly failOpenUntil?: Int32Array;
  /** Optional gate that blocks during slot open until notified. */
  readonly openGate?: Int32Array;
  /** When true, dispose() blocks on hangGate until the worker is terminated. */
  readonly hangDispose?: boolean;
  readonly hangGate?: Int32Array;
  /** When true, dispose() triggers an uncaught worker crash. */
  readonly crashOnDispose?: boolean;
}

export function fixtureOperations(data: PoolFixtureSlotData) {
  if (data.openGate) {
    stateLog(`open-blocked:${data.name}`);
    Atomics.wait(data.openGate, 0, 0);
  }
  if (data.failOpen || (data.failOpenUntil && Atomics.load(data.failOpenUntil, 0) === 0)) {
    throw new Fail('bad_config', 400, `open failed: ${data.name}`);
  }
  let state = 0;
  if (data.counters) Atomics.add(data.counters, 0, 1);
  return {
    info: (_signal: AbortSignal, _extra?: unknown) => ({
      name: data.name,
      threadId,
      state,
      seq: data.counters ? Atomics.add(data.counters, 2, 1) + 1 : 0,
    }),
    setState: (_signal: AbortSignal, next: number) => {
      state = next;
      return { name: data.name, threadId, state };
    },
    /** Blocks synchronously on gate[0] === 0 after emitting a log line so tests
     * can coordinate deterministically without wall-clock sleeps. */
    waitGate: (_signal: AbortSignal, gate: Int32Array, tag: string, cancelled?: Int32Array) => {
      stateLog(`blocked:${tag}`);
      Atomics.wait(gate, 0, 0);
      const seq = data.counters ? Atomics.add(data.counters, 2, 1) + 1 : 0;
      const wasCancelled = cancelled ? Atomics.load(cancelled, 0) !== 0 : false;
      if (!wasCancelled && data.counters) Atomics.add(data.counters, 3, 1);
      return { name: data.name, tag, threadId, seq, wasCancelled };
    },
    /** Async op that resolves once AbortSignal fires, after emitting a ready log line. */
    waitAbortable: (signal: AbortSignal, tag: string) =>
      new Promise<{ tag: string; aborted: boolean }>((resolve) => {
        stateLog(`blocked:${tag}`);
        if (signal.aborted) return resolve({ tag, aborted: true });
        signal.addEventListener('abort', () => resolve({ tag, aborted: true }), { once: true });
      }),
    /** Async op that ignores AbortSignal forever (simulates a stuck async call). */
    hangForever: (_signal: AbortSignal, tag: string) => {
      stateLog(`blocked:${tag}`);
      return new Promise<never>(() => {});
    },
    failOp: (_signal: AbortSignal, code: string, status: number, message: string): never => {
      throw new Fail(code, status, message);
    },
    crashWorker: (_signal: AbortSignal): Promise<never> => {
      setTimeout(() => {
        throw new Error('simulated worker crash');
      }, 0);
      return new Promise<never>(() => {});
    },
    dispose: () => {
      if (data.counters) Atomics.add(data.counters, 1, 1);
      if (data.crashOnDispose) {
        setTimeout(() => {
          throw new Error('simulated crash during dispose');
        }, 0);
        return new Promise<never>(() => {});
      }
      if (data.hangDispose && data.hangGate) {
        stateLog(`dispose-blocked:${data.name}`);
        Atomics.wait(data.hangGate, 0, 0);
      }
    },
  };
}

export type PoolFixtureOps = ReturnType<typeof fixtureOperations>;

const init = workerData as
  { mode: 'pool' } | { mode: 'vault-stall'; hangGate: Int32Array; counters?: Int32Array } | { mode: 'single'; slot: PoolFixtureSlotData };
if (init.mode === 'pool') {
  serveStateWorkerPool((slotData) => fixtureOperations(slotData as PoolFixtureSlotData));
} else if (init.mode === 'vault-stall') {
  serveStateWorkerPool((slotData) => {
    const raw = slotData as { kind?: string } & PoolFixtureSlotData;
    if (raw.kind === 'vault') {
      return {
        add: (_signal: AbortSignal, rec: Record<string, unknown>) => ({ kept: { id: 1, ...rec }, ok: true }),
        list: (_signal: AbortSignal) => [],
        close: (_signal: AbortSignal) => {
          stateLog('vault-close-stalled');
          Atomics.wait(init.hangGate, 0, 0);
        },
        dispose: () => {
          stateLog('vault-dispose-stalled');
          Atomics.wait(init.hangGate, 0, 0);
        },
      };
    }
    return fixtureOperations({ ...raw, counters: raw.counters ?? init.counters });
  });
} else {
  serveStateWorker(fixtureOperations(init.slot));
}
