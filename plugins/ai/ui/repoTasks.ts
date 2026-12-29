// @state assistant-repo-tasks | Machine, repository and task | user start, cancel and completion | start the task again | cancel, replacement, machine or access change, or the oldest settled | Requested Git texts and reviews
// @state-input plugin-activation | Losing the assistant or its Git service ends every task
// @state-input machine-list | Replacing or removing a machine ends only its tasks
// @state-input window-access | End tasks on identity changes
// What the user asked the assistant to do in a repository: its state belongs
// to the repository, not to the button that started it, so a task goes on
// and its result waits while the panel is hidden or shows something else.
// Authority binding (plugin activation, access identity, machine removal or
// replacement) and per-key cancellation are delegated to @host/workOwner's
// shared AuthorityScope while keeping each consumer's closed domain state machine.
import { create } from 'zustand';
import { createAuthorityScope, machineOfWorkKey, workKey } from '@host/workOwner';

/** The most settled tasks of a kind kept (the oldest go first). */
export const MAX_SETTLED = 16;

/** A task's key: its machine first. */
export const taskKey = (machine: string, repo: string, ...rest: readonly string[]): string => workKey(machine, repo, ...rest);

const groups = new Set<{ bind(signal: AbortSignal): void }>();
let activeBinding: { controller: AbortController; detach?: () => void } | undefined;

export function repoTasks<S extends { kind: string }>(isRunning: (state: S) => boolean) {
  const store = create<Readonly<Record<string, S>>>(() => ({}));
  const scope = createAuthorityScope<string>({ machineOf: machineOfWorkKey });

  const set = (key: string, state: S | undefined) => {
    // The one changed last is last.
    const { [key]: _, ...rest } = store.getState();
    const next: Record<string, S> = state ? { ...rest, [key]: state } : rest;
    const settled = Object.keys(next).filter((k) => !isRunning(next[k]!));
    for (const k of settled.slice(0, Math.max(0, settled.length - MAX_SETTLED))) {
      delete next[k];
      scope.release(k);
    }
    store.setState(next, true);
  };

  const clearMatching = (match: (key: string) => boolean) => {
    const cur = store.getState();
    let changed = false;
    const next: Record<string, S> = {};
    for (const [k, v] of Object.entries(cur)) {
      if (match(k)) changed = true;
      else next[k] = v;
    }
    if (changed) store.setState(next, true);
  };

  const end = (key: string) => {
    if (key in store.getState()) set(key, undefined);
    scope.release(key);
  };

  const bind = (signal: AbortSignal) => {
    scope.bind(signal, (match) => clearMatching(match));
  };

  groups.add({ bind });
  if (activeBinding && !activeBinding.controller.signal.aborted) {
    bind(activeBinding.controller.signal);
  }

  return {
    use: (key: string): S | undefined => store((s) => s[key]),
    get: (key: string): S | undefined => store.getState()[key],
    /** Starts a task in place of the key's; the signal ends with it. */
    start(key: string, state: S): AbortSignal {
      const signal = scope.acquire(key);
      if (signal.aborted) return signal;
      set(key, state);
      return signal;
    },
    /** Changes the state of the key's task; nothing once it ended. */
    update(key: string, change: (state: S) => S) {
      const state = store.getState()[key];
      if (!state) return;
      const next = change(state);
      if (next !== state) set(key, next);
    },
    /** Stops what the key's task does and keeps its state. */
    stop: (key: string) => {
      scope.abort(key);
    },
    end,
  };
}

/** Binds every repository task group to the shared work authority scope
 * (machine removal/replacement, window access changes, and deactivation). */
export function bindRepoTasks(signal?: AbortSignal): () => void {
  activeBinding?.detach?.();
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  const detach = () => {
    signal?.removeEventListener('abort', onAbort);
  };
  const entry = { controller, detach };
  activeBinding = entry;
  for (const group of groups) group.bind(controller.signal);
  return () => {
    detach();
    if (activeBinding === entry) activeBinding = undefined;
    controller.abort();
  };
}
