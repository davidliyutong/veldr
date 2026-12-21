import { Fail } from '#shared/lib/fail.ts';
import { Pending } from '#shared/lib/wait.ts';
import { taskTrace, type TaskResources } from '#shared/proto/taskResources.ts';
import type { ActionContext, MachineSession } from './feature.ts';

type Exit = 'completed' | 'cancelled' | 'timedOut' | 'failed';
type Cancellation = { key?: string; start: number; at: number; released?: number };
type Activity = {
  lastCancellation?: Cancellation;
  totals: Record<Exit | 'busy', number>;
  tasks: Set<{ start: number; draining: boolean }>;
};

// A rejected or cancelled request may still hold a file descriptor. The
// promise the caller awaits and the lifetime of its slot end independently.
export class TaskSlots {
  private occupied = 0;
  private readonly sessions = new WeakMap<MachineSession, Activity>();

  private readonly capacity: number;
  private readonly now: () => number;

  constructor(capacity: number, now = () => performance.now()) {
    this.capacity = capacity;
    this.now = now;
    if (!Number.isSafeInteger(capacity) || capacity < 1) throw RangeError('invalid capacity');
  }

  private activity(session: MachineSession) {
    let state = this.sessions.get(session);
    if (!state) {
      state = { totals: { completed: 0, cancelled: 0, timedOut: 0, failed: 0, busy: 0 }, tasks: new Set() };
      this.sessions.set(session, state);
    }
    return state;
  }

  snapshot(session: MachineSession, previous?: string): TaskResources {
    const { tasks, totals, lastCancellation } = this.activity(session);
    const now = this.now();
    let draining = 0,
      oldestMs = 0;
    for (const task of tasks) {
      if (task.draining) draining++;
      oldestMs = Math.max(oldestMs, Math.round(now - task.start));
    }
    const counters = { capacity: this.capacity, running: tasks.size - draining, draining, oldestMs, ...totals };
    if (!lastCancellation) return counters;
    const { start, at, released } = lastCancellation;
    return {
      ...counters,
      lastCancellation: {
        workMs: Math.round(at - start),
        cleanupMs: Math.round((released ?? now) - at),
        released: released !== undefined,
        ...(previous && previous === lastCancellation.key ? { matched: true as const } : {}),
      },
    };
  }

  async run<T>(
    { session, signal, taskTrace: trace }: Pick<ActionContext, 'session' | 'signal' | 'taskTrace'>,
    work: (pending: Pending) => Promise<T>,
    outcome: (result: T) => Exit = () => 'completed',
  ) {
    const activity = this.activity(session);
    const { tasks, totals } = activity;
    if (signal.aborted) {
      delete activity.lastCancellation;
      totals.cancelled++;
      throw new Fail('cancelled', 400);
    }
    if (this.occupied >= this.capacity) {
      totals.busy++;
      throw new Fail('busy', 503);
    }
    const [key, previous] = taskTrace(trace)?.split(':') ?? [];
    const task = { start: this.now(), draining: false };
    const pending = new Pending();
    this.occupied++;
    tasks.add(task);
    // The cancellation counter orders observations on this connection.
    // A late release updates only its own record, never a later cancellation.
    let cancellation: Cancellation | undefined;
    const cancelled = () => {
      if (cancellation) return;
      totals.cancelled++;
      task.draining = true;
      cancellation = { key, start: task.start, at: this.now() };
      activity.lastCancellation = cancellation;
    };
    signal.addEventListener('abort', cancelled, { once: true });
    const release = () => {
      if (!tasks.delete(task)) return;
      this.occupied--;
      if (cancellation) cancellation.released = this.now();
    };
    let result: T;
    try {
      result = await work(pending);
      if (signal.aborted) throw new Fail('cancelled', 400);
      const exit = outcome(result);
      if (exit === 'cancelled') cancelled();
      else totals[exit]++;
    } catch (error) {
      const code = error instanceof Fail ? error.code : undefined;
      if (signal.aborted || code === 'cancelled') cancelled();
      else if (code === 'timeout') totals.timedOut++;
      else totals.failed++;
      throw error;
    } finally {
      signal.removeEventListener('abort', cancelled);
      if (pending.count) {
        task.draining = true;
        void pending.idle().then(release);
      } else release();
    }
    return { result, resources: this.snapshot(session, previous) };
  }
}
