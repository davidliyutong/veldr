// Test fixture worker supporting both pooled (serveStateWorkerPool) and
// standalone (serveStateWorker) modes for deterministic concurrency tests.
import { closeSync, openSync } from 'node:fs';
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
    /** Blocks in a system call, which terminate() cannot interrupt, until the
     * FIFO is opened for writing; then counts as a committed write. */
    openFifo: (_signal: AbortSignal, path: string, tag: string) => {
      stateLog(`blocked:${tag}`);
      closeSync(openSync(path, 'r'));
      if (data.counters) Atomics.add(data.counters, 3, 1);
      return { tag, threadId };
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
    },
  };
}

export type PoolFixtureOps = ReturnType<typeof fixtureOperations>;

const init = workerData as { mode: 'pool' } | { mode: 'single'; slot: PoolFixtureSlotData };
if (init.mode === 'pool') {
  serveStateWorkerPool((slotData) => fixtureOperations(slotData as PoolFixtureSlotData));
} else {
  serveStateWorker(fixtureOperations(init.slot));
}
