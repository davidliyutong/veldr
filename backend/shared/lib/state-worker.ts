// Runs synchronous state reads and writes on a dedicated thread. A caller
// can stop waiting while SQLite is blocked. Cancelled work occupies its
// slot until the worker returns, bounding the queue during a stall.
import type { Worker } from 'node:worker_threads';
import { parentPort } from 'node:worker_threads';
import { Fail } from './fail.ts';
import type { Logger } from './log.ts';
import { failFromSystemError } from './syserr.ts';

export type Operations = Record<string, (signal: AbortSignal, ...args: never[]) => unknown> & {
  dispose?: (signal: AbortSignal) => void | Promise<void>;
};
export type OperationArgs<F> = F extends (signal: AbortSignal, ...args: infer A) => unknown ? A : never;
export type OperationResult<F> = F extends (...args: never[]) => infer R ? Awaited<R> : never;
export type ClientOperationKey<M extends Operations> = Exclude<keyof M & string, 'dispose'>;

export interface StateWorkerClient<M extends Operations> {
  request<K extends ClientOperationKey<M>>(op: K, signal: AbortSignal, ...args: OperationArgs<M[K]>): Promise<OperationResult<M[K]>>;
  write<K extends ClientOperationKey<M>>(op: K, signal: AbortSignal, ...args: OperationArgs<M[K]>): Promise<OperationResult<M[K]>>;
  close(): Promise<void>;
}

export type WorkerLog = { log: string };
export type WorkerErrorReply = { ok: false; code: string; status: number; message: string; detail?: string };

export function failFromReply(r: WorkerErrorReply): Fail {
  return new Fail(r.code, r.status, r.message, r.detail ? { detail: r.detail } : {});
}

export function errorReplyFields(e: unknown): WorkerErrorReply {
  const err = failFromSystemError(e, 'io', 500);
  return {
    ok: false,
    code: err.code,
    status: err.status,
    message: err.message,
    ...(err.detail ? { detail: err.detail } : {}),
  };
}

export const stateLog: Logger = (log) => parentPort!.postMessage({ log } satisfies WorkerLog);

type Request = { id: number; op: string; args: unknown[] } | { id: number; cancel: true };
type Reply = { id: number; ok: true; value: unknown } | ({ id: number } & WorkerErrorReply);

export class StateWorker<M extends Operations> implements StateWorkerClient<M> {
  private thread: Worker | null = null;
  private next = 0;
  private readonly pending = new Map<number, (r: Reply | Error) => void>();
  private closing?: Promise<void>;
  private stopping?: Promise<void>;
  private readonly openWorker: () => Worker;
  private readonly onLog?: Logger;

  constructor(openWorker: () => Worker, onLog?: Logger) {
    this.openWorker = openWorker;
    this.onLog = onLog;
  }

  request<K extends keyof M & string>(op: K, signal: AbortSignal, ...args: OperationArgs<M[K]>) {
    return this.send(false, op, signal, args);
  }

  /** A retiring machine must keep its write lease until the worker has
   * acknowledged completion or actually exited, even on cancellation. */
  write<K extends keyof M & string>(op: K, signal: AbortSignal, ...args: OperationArgs<M[K]>) {
    return this.send(true, op, signal, args);
  }

  private async send<K extends keyof M & string>(
    write: boolean,
    op: K,
    signal: AbortSignal,
    args: OperationArgs<M[K]>,
  ): Promise<OperationResult<M[K]>> {
    signal.throwIfAborted();
    if (this.stopping) throw new Fail('io', 500, 'the state worker is stopping');
    if (this.closing) throw new Fail('io', 500, 'the state worker has closed');
    if (this.pending.size >= 16) throw new Fail('busy', 409, 'the state worker is busy');
    const worker = (this.thread ??= this.start());
    const id = ++this.next;
    return new Promise<OperationResult<M[K]>>((resolve, reject) => {
      const abort = () => {
        if (!write) {
          this.pending.set(id, () => {});
          reject(signal.reason);
        }
        try {
          worker.postMessage({ id, cancel: true } satisfies Request);
        } catch {
          // The worker has already stopped.
        }
      };
      const done = (r: Reply | Error) => {
        signal.removeEventListener('abort', abort);
        if (signal.aborted) reject(signal.reason);
        else if (r instanceof Error) reject(r);
        else if (r.ok) resolve(r.value as OperationResult<M[K]>);
        else reject(failFromReply(r));
      };
      this.pending.set(id, done);
      signal.addEventListener('abort', abort, { once: true });
      try {
        worker.postMessage({ id, op, args } satisfies Request);
      } catch (e) {
        this.pending.delete(id);
        done(e as Error);
      }
    });
  }

  private start(): Worker {
    const worker = this.openWorker();
    worker.on('message', (r: Reply | WorkerLog) => {
      if ('log' in r) {
        this.onLog?.(r.log);
        return;
      }
      const done = this.pending.get(r.id);
      this.pending.delete(r.id);
      done?.(r);
    });
    const failed = () => {
      if (this.thread === worker)
        void this.end(new Fail('io', 500, 'the state worker stopped')).catch((error) => this.onLog?.(String(error)));
    };
    worker.on('error', failed).on('exit', failed);
    worker.unref();
    return worker;
  }

  private end(error: Error): Promise<void> {
    if (this.stopping) return this.stopping;
    const worker = this.thread;
    if (!worker) return Promise.resolve();
    this.thread = null;
    this.stopping = worker.terminate().then(() => {
      for (const done of this.pending.values()) done(error);
      this.pending.clear();
      this.stopping = undefined;
    });
    return this.stopping;
  }

  close(): Promise<void> {
    // The lifecycle owner bounds its wait. Only termination proves that a
    // previous writer can no longer race its successor.
    return (this.closing ??= this.end(new Fail('io', 500, 'the state worker has closed')));
  }
}

/** Runs the typed operations sent by the node. Async jobs can yield to a
 * cancellation or another job, as they do when run directly. */
export function serveStateWorker(ops: Operations): void {
  const port = parentPort!;
  const active = new Map<number, AbortController>();
  port.on('message', async (m: Request) => {
    if ('cancel' in m) {
      active.get(m.id)?.abort();
      return;
    }
    const ac = new AbortController();
    active.set(m.id, ac);
    try {
      const run = ops[m.op] as (signal: AbortSignal, ...args: unknown[]) => unknown;
      const value = await run(ac.signal, ...m.args);
      port.postMessage({ id: m.id, ok: true, value } satisfies Reply);
    } catch (e) {
      const reply = errorReplyFields(e);
      stateLog(`state-worker ${m.op} failed (${reply.code}): ${reply.message}`);
      port.postMessage({ id: m.id, ...reply } satisfies Reply);
    } finally {
      active.delete(m.id);
    }
  });
}
