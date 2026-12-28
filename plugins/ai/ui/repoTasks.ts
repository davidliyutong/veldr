// @state assistant-repo-tasks | Machine, repository and task | user start, cancel and completion | start the task again | cancel, replacement, machine or access change, or the oldest settled | Requested Git texts and reviews
// @state-input plugin-activation | Losing the assistant or its Git service ends every task
// @state-input machine-list | Replacing or removing a machine ends only its tasks
// @state-input window-access | End tasks on identity changes
// What the user asked the assistant to do in a repository: its state belongs
// to the repository, not to the button that started it, so a task goes on
// and its result waits while the panel is hidden or shows something else.
import { create } from 'zustand';
import { useAccess } from '@host/access';
import { useStore } from '@host/windowState';

/** The most settled tasks of a kind kept (the oldest go first). */
export const MAX_SETTLED = 16;

/** A task's key: its machine first. */
export const taskKey = (machine: string, repo: string, ...rest: readonly string[]): string => [machine, repo, ...rest].join('\0');

const groups = new Set<{ end(match: (machine: string) => boolean): void }>();

export function repoTasks<S extends { kind: string }>(isRunning: (state: S) => boolean) {
  const store = create<Readonly<Record<string, S>>>(() => ({}));
  const owners = new Map<string, AbortController>();

  const set = (key: string, state: S | undefined) => {
    // The one changed last is last.
    const { [key]: _, ...rest } = store.getState();
    const next: Record<string, S> = state ? { ...rest, [key]: state } : rest;
    const settled = Object.keys(next).filter((k) => !isRunning(next[k]!));
    for (const k of settled.slice(0, Math.max(0, settled.length - MAX_SETTLED))) {
      delete next[k];
      owners.get(k)?.abort();
      owners.delete(k);
    }
    store.setState(next, true);
  };
  const end = (key: string) => {
    const owner = owners.get(key);
    owners.delete(key);
    if (key in store.getState()) set(key, undefined);
    owner?.abort();
  };
  groups.add({
    end(match) {
      for (const key of new Set([...owners.keys(), ...Object.keys(store.getState())])) if (match(key.split('\0', 1)[0]!)) end(key);
    },
  });

  return {
    use: (key: string): S | undefined => store((s) => s[key]),
    get: (key: string): S | undefined => store.getState()[key],
    /** Starts a task in place of the key's; the signal ends with it. */
    start(key: string, state: S): AbortSignal {
      owners.get(key)?.abort();
      const owner = new AbortController();
      owners.set(key, owner);
      set(key, state);
      return owner.signal;
    },
    /** Changes the state of the key's task; nothing once it ended. */
    update(key: string, change: (state: S) => S) {
      const state = store.getState()[key];
      if (!state) return;
      const next = change(state);
      if (next !== state) set(key, next);
    },
    /** Stops what the key's task does and keeps its state. */
    stop: (key: string) => owners.get(key)?.abort(),
    end,
  };
}

function endTasks(match: (machine: string) => boolean = () => true) {
  for (const group of groups) group.end(match);
}

/** Ends the tasks whose machine or access changes, and all of them with
 * the returned function. */
export function bindRepoTasks(): () => void {
  const offAccess = useAccess.subscribe(() => endTasks());
  const offMachines = useStore.subscribe((next, prev) => {
    if (next.machines === prev.machines) return;
    endTasks((m) => {
      const a = prev.machines[m];
      const b = next.machines[m];
      return !b || (!!a && (a.kind !== b.kind || a.target !== b.target));
    });
  });
  return () => {
    offAccess();
    offMachines();
    endTasks();
  };
}
