import { Pending, waitForResult } from '#shared/lib/wait.ts';
import type { ActivationId } from '../../../packages/hub-contract/src/plugins.ts';
import type { AsyncDisposable, Disposable } from '../../../packages/services/src/disposable.ts';

export type Retirement = 'off' | 'restart' | 'shutdown';
type Cleanup = (reason: Retirement, deadline: AbortSignal) => void | Promise<void>;

// Each activation has its own admission gate. A cancelled waiter cannot
// release another owner's lease, even if both are retiring together.
export class Activation {
  readonly id: ActivationId;
  readonly #controller = new AbortController();
  readonly signal = this.#controller.signal;
  readonly #work = new Pending();
  readonly #cleanup: Cleanup[] = [];
  #releaseDeadline?: AbortSignal;
  #phase: 'preparing' | 'active' | 'withdrawn' | 'rejected' | 'draining' | 'discarding' | 'closed' = 'preparing';

  constructor(id: ActivationId) {
    this.id = Object.freeze(id);
  }

  stage(resource: Disposable | AsyncDisposable | Cleanup) {
    if (this.#phase !== 'preparing') throw Error('registration_closed');
    this.#cleanup.push(typeof resource === 'function' ? resource : () => resource.dispose());
  }

  prepare(task: () => Promise<void>, deadline: AbortSignal) {
    if (this.#phase !== 'preparing') throw Error('registration_closed');
    return this.#work.run(task, deadline);
  }

  commit() {
    if (this.#phase !== 'preparing') throw Error('registration_closed');
    this.#phase = 'active';
  }

  get active() {
    return this.#phase === 'active';
  }

  // Accepted work may report outcomes until it has actually drained.
  get reporting() {
    return this.active || this.#phase === 'withdrawn' || this.#phase === 'draining';
  }

  assertActive() {
    if (this.#phase !== 'active') throw Error(this.#phase === 'preparing' ? 'not_committed' : 'plugin_unavailable');
  }

  run<T>(task: (signal: AbortSignal) => T | Promise<T>) {
    this.assertActive();
    // Count before entering plugin code. A callback may synchronously initiate retirement.
    const done = Promise.withResolvers<T>();
    this.#work.track(done.promise);
    try {
      done.resolve(task(this.signal));
    } catch (error) {
      done.reject(error);
    }
    return done.promise;
  }

  /** Only a release operation exposed by its provider is callable here.
   * A disposer that starts it owns it through actual completion. */
  release(task: (deadline: AbortSignal) => Promise<void | undefined>) {
    const deadline = this.#releaseDeadline;
    if (!deadline) throw Error('cleanup_unavailable');
    deadline.throwIfAborted();
    return this.#work.track(task(deadline));
  }

  seal() {
    if (this.#phase !== 'preparing' && this.#phase !== 'active') throw Error('registration_closed');
    this.#phase = this.active ? 'withdrawn' : 'rejected';
  }

  async retire(reason: Retirement, deadline: AbortSignal, retain: () => boolean, late: (error?: unknown) => void) {
    if (this.#phase !== 'withdrawn' && this.#phase !== 'rejected') throw Error('registration_closed');
    this.#phase = this.#phase === 'withdrawn' ? 'draining' : 'discarding';
    this.#controller.abort(reason);
    let pending = this.#work.idle();
    try {
      await waitForResult(pending, deadline);
      deadline.throwIfAborted();
      if (retain()) return;
      // A late disposer may finish, but cannot start another cleanup
      // after this owner was abandoned.
      const dispose = async () => {
        const errors: unknown[] = [];
        while (this.#cleanup.length) {
          deadline.throwIfAborted();
          try {
            if (this.#phase === 'draining') this.#releaseDeadline = deadline;
            await this.#cleanup.pop()!(reason, deadline);
          } catch (error) {
            errors.push(error);
          } finally {
            this.#releaseDeadline = undefined;
            await this.#work.idle();
          }
        }
        if (errors.length) throw new AggregateError(errors, 'plugin cleanup failed');
      };
      pending = dispose();
      await waitForResult(pending, deadline);
    } catch (error) {
      if (deadline.aborted) void pending.then(() => late(), late);
      throw error;
    } finally {
      this.#releaseDeadline = undefined;
      this.#phase = 'closed';
    }
  }
}
