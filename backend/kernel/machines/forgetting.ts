import type { Logger } from '#shared/lib/log.ts';
import { SerialQueue } from '#shared/lib/wait.ts';
import { Fail } from '../fail.ts';
import type { Registry } from './registry.ts';

// A memory-only host explicitly vouches for its entire plugin catalog.
// Falling back to an empty registry after a read error cannot do that.
export type MachineStorage =
  | { kind: 'memory' }
  | {
      kind: 'persistent';
      forget(id: string, signal: AbortSignal): Promise<void>;
    };

interface Job {
  drain: Promise<void>;
  retry: number;
  running?: Promise<boolean>;
  timer?: ReturnType<typeof setTimeout>;
}

export class Forgetting {
  readonly #jobs = new Map<string, Job>();
  readonly #stop = new AbortController();
  readonly #writes = new SerialQueue();
  readonly #registry: Registry;
  readonly #storage?: MachineStorage;
  readonly #logger: Logger;
  readonly #cleaned: (id: string) => void;
  readonly #notify: (id: string) => Promise<void>;

  constructor(
    o: { registry: Registry; storage?: MachineStorage; logger: Logger },
    notify: (id: string) => Promise<void>,
    cleaned: (id: string) => void,
  ) {
    this.#registry = o.registry;
    this.#storage = o.storage;
    this.#logger = o.logger;
    this.#notify = notify;
    this.#cleaned = cleaned;
  }

  check() {
    if (!this.#storage || (this.#storage.kind === 'persistent' && !this.#registry.persistent))
      throw new Fail('machine_registry_unavailable', 503);
  }

  replay() {
    for (const id of this.#registry.pending()) void this.run(id);
  }

  // The timeout of a DELETE request only bounds its caller's wait. The
  // next attempt and every add of this identity join the actual drain.
  run(id: string, drain = Promise.resolve()): Promise<boolean> {
    if (!this.#registry.pendingCleanup(id)) return Promise.resolve(true);
    const job: Job = this.#jobs.get(id) ?? { drain, retry: 0 };
    if (job.running) return job.running;
    this.#jobs.set(id, job);
    clearTimeout(job.timer);
    const signal = this.#stop.signal;
    job.running = job.drain
      .then(async () => {
        this.check();
        signal.throwIfAborted();
        await this.#notify(id);
        // A vault and database are shared by *all* identities. Bound the
        // worker count and keep two vault edits from racing one another.
        await this.#writes.run(async () => {
          signal.throwIfAborted();
          if (this.#storage?.kind === 'persistent') await this.#storage.forget(id, signal);
          signal.throwIfAborted();
          this.#registry.cleaned(id);
        });
        this.#jobs.delete(id);
        this.#cleaned(id);
        return true;
      })
      .catch((e: unknown) => {
        job.running = undefined;
        if (!signal.aborted) {
          this.#logger(`machine ${id}: cleanup pending: ${String(e)}`);
          if (job.retry < 4) {
            job.timer = setTimeout(() => void this.run(id), 1000 * 4 ** job.retry++);
            job.timer.unref();
          }
        }
        return false;
      });
    return job.running;
  }

  async close() {
    this.#stop.abort();
    for (const job of this.#jobs.values()) clearTimeout(job.timer);
    await this.#writes.idle();
  }
}
