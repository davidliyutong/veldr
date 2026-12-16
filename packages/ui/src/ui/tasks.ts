// Long tasks of the window (one progress for all: transfers, installs,
// deployments, indexing; docs/features/52-ui-components.md#feedback): what
// runs registers here and updates its progress; TaskProgress draws one where
// it was started, and the status bar sums them all up (TaskSummary), the ones
// moved to the background included. A module, as the overlay stack is: each
// window has its own, and the kit depends on no store.
//
// Speed and time left come from the progress itself when the task does not
// know them better: a moving average of what was done per second, so one
// slow or fast moment does not swing the estimate. A task's owner ends it:
// done() takes it away, fail() keeps it, with why, until it is removed.
import { useSyncExternalStore } from 'react';

export type TaskState = 'running' | 'failed';

/** What ends a running task, and how it is guarded (the guards of
 * docs/features/52-ui-components.md): at once; held, when it ends running
 * work; or asked first. */
export interface TaskCancel {
  run(): void | Promise<void>;
  /** The button's label (default: Cancel). */
  label?: string;
  /** Hold to cancel, and what the hold's hint says ends ("Stops the upload
   * of 3 files"): for a task that ends running work. */
  hold?: string;
  /** Asks before (the caller's confirmDialog): for a click that cannot be
   * held (assistive technology), and in place of a hold without one. */
  confirm?(): Promise<boolean>;
}

export interface TaskInit {
  /** Its id (a new one when not given). */
  id?: string;
  title: string;
  /** What it does now (the file being sent). */
  detail?: string;
  /** How far it is: done of total; without a total it is indeterminate. */
  done?: number;
  total?: number;
  /** What done and total count: bytes (shown as sizes) or items. */
  unit?: 'bytes' | 'items';
  /** Its rate in units per second, when its source knows it. */
  speed?: number;
  cancel?: TaskCancel;
  /** It can move to the background: what shows it may go, the status bar
   * keeps it (onBackground is told). */
  onBackground?(): void;
}

export interface Task {
  /** Stable across progress updates, unique even when a task id is reused. */
  readonly registration: number;
  readonly id: string;
  readonly title: string;
  readonly detail?: string;
  readonly done?: number;
  readonly total?: number;
  readonly unit: 'bytes' | 'items';
  /** Units per second, when known. */
  readonly speed?: number;
  /** Milliseconds left, when known. */
  readonly eta?: number;
  /** 0 to 100, or undefined while indeterminate. */
  readonly percent?: number;
  readonly startedAt: number;
  readonly state: TaskState;
  readonly error?: string;
  /** Moved to the background. */
  readonly background: boolean;
  readonly cancel?: TaskCancel;
  readonly onBackground?: () => void;
}

export interface TaskHandle {
  readonly id: string;
  /** New progress (and title or detail). */
  update(patch: Partial<Pick<TaskInit, 'title' | 'detail' | 'done' | 'total' | 'speed'>>): void;
  /** It finished: it goes. */
  done(): void;
  /** It failed: it stays, saying why, until removed. */
  fail(error: string): void;
  /** It goes, whatever its state (cancelled, or a failure seen). */
  remove(): void;
}

/** The weight of the newest rate in the moving average. */
const SMOOTHING = 0.3;
/** Rates are measured over at least this long (ms). */
const SAMPLE_MS = 250;

interface Entry {
  task: Task;
  /** The rate was given by the task, not measured. */
  given: boolean;
  sample?: { at: number; done: number };
}

let entries: Entry[] = [];
let snapshot: readonly Task[] = [];
let seq = 0;
let registration = 0;
const listeners = new Set<() => void>();

function publish() {
  snapshot = entries.map((e) => e.task);
  for (const fn of [...listeners]) fn();
}

function subscribe(fn: () => void) {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}

function derive(task: Omit<Task, 'eta' | 'percent'>): Task {
  const known = task.total !== undefined && task.total > 0 && task.done !== undefined;
  const percent = known ? Math.max(0, Math.min(100, (task.done! / task.total!) * 100)) : undefined;
  const eta = known && task.speed && task.speed > 0 ? Math.max(0, ((task.total! - task.done!) / task.speed) * 1000) : undefined;
  return { ...task, percent, eta };
}

/** The rate measured from the progress, averaged. */
function measure(e: Entry, done: number, now: number): number | undefined {
  const s = e.sample;
  if (!s || done < s.done) {
    e.sample = { at: now, done };
    return e.task.speed;
  }
  const dt = now - s.at;
  if (dt < SAMPLE_MS) return e.task.speed;
  const rate = ((done - s.done) * 1000) / dt;
  e.sample = { at: now, done };
  const prev = e.task.speed;
  return prev === undefined ? rate : prev * (1 - SMOOTHING) + rate * SMOOTHING;
}

function find(id: string) {
  return entries.find((e) => e.task.id === id);
}

function change(e: Entry, fn: (e: Entry) => Task) {
  if (!entries.includes(e)) return;
  e.task = fn(e);
  publish();
}

/** Registers a running task; its handle updates and ends it. */
export function registerTask(init: TaskInit): TaskHandle {
  const id = init.id ?? `task-${++seq}`;
  const now = Date.now();
  const prior = find(id);
  if (prior) entries = entries.filter((e) => e !== prior);
  const entry: Entry = {
    given: init.speed !== undefined,
    sample: init.done !== undefined ? { at: now, done: init.done } : undefined,
    task: derive({
      registration: ++registration,
      id,
      title: init.title,
      detail: init.detail,
      done: init.done,
      total: init.total,
      unit: init.unit ?? 'items',
      speed: init.speed,
      startedAt: now,
      state: 'running',
      background: false,
      cancel: init.cancel,
      onBackground: init.onBackground,
    }),
  };
  entries = [...entries, entry];
  publish();
  return {
    id,
    update(patch) {
      change(entry, (e) => {
        if (patch.speed !== undefined) e.given = true;
        const speed = patch.speed ?? (!e.given && patch.done !== undefined ? measure(e, patch.done, Date.now()) : e.task.speed);
        return derive({ ...e.task, ...patch, speed });
      });
    },
    done() {
      if (find(id) === entry) removeTask(id);
    },
    fail(error) {
      change(entry, (e) => derive({ ...e.task, state: 'failed', error, speed: undefined }));
    },
    remove() {
      if (find(id) === entry) removeTask(id);
    },
  };
}

export function removeTask(id: string): void {
  const before = entries.length;
  entries = entries.filter((e) => e.task.id !== id);
  if (entries.length !== before) publish();
}

export function currentTask(task: Task): boolean {
  const current = find(task.id)?.task;
  return current?.registration === task.registration && current.state === 'running';
}

/** Moves a task to the background: its owner is told (what showed it may
 * go), the status bar keeps it. */
export function moveTaskToBackground(id: string, expected?: Task): void {
  const e = find(id);
  if (!e || e.task.background || e.task.state !== 'running' || (expected && expected.registration !== e.task.registration)) return;
  change(e, (x) => ({ ...x.task, background: true }));
  if (currentTask(e.task)) e.task.onBackground?.();
}

/** The window's tasks, in the order they started. */
export function tasks(): readonly Task[] {
  return snapshot;
}

export function useTasks(): readonly Task[] {
  return useSyncExternalStore(subscribe, tasks, tasks);
}

export function useTask(id: string): Task | undefined {
  return useSyncExternalStore(
    subscribe,
    () => snapshot.find((x) => x.id === id),
    () => undefined,
  );
}

/** What the status bar says of the tasks. */
export interface TaskSummaryInfo {
  running: number;
  /** Of the running ones, moved to the background. */
  background: number;
  failed: number;
  /** Of all running ones together, weighted by their size; undefined while
   * one is indeterminate (or none runs). */
  percent?: number;
  /** The longest time left, when every running one knows its own. */
  eta?: number;
}

export function summarize(list: readonly Task[]): TaskSummaryInfo {
  const running = list.filter((x) => x.state === 'running');
  const failed = list.length - running.length;
  const background = running.filter((x) => x.background).length;
  if (!running.length) return { running: 0, background, failed };
  const sized = running.every((x) => x.percent !== undefined);
  let percent: number | undefined;
  if (sized) {
    // Tasks of one unit add up by their size; of mixed units, each counts as much.
    const sameUnit = running.every((x) => x.unit === running[0]!.unit);
    if (sameUnit) {
      const total = running.reduce((n, x) => n + x.total!, 0);
      percent = total > 0 ? (running.reduce((n, x) => n + (x.done ?? 0), 0) / total) * 100 : 0;
    } else percent = running.reduce((n, x) => n + x.percent!, 0) / running.length;
  }
  const eta = running.every((x) => x.eta !== undefined) ? Math.max(...running.map((x) => x.eta!)) : undefined;
  return { running: running.length, background, failed, percent, eta };
}

export function useTaskSummary(): TaskSummaryInfo {
  return summarize(useTasks());
}

/** Clears the tasks (tests). */
export function resetTasks(): void {
  entries = [];
  seq = 0;
  publish();
}
