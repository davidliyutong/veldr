// @state core-activity | Machine and connection | core action or target replacement | inspect the running service again | release on completion or disconnect | Terminal service actions
// @state-input write-context | A reused machine ID cannot inherit a pending operation
import { create } from 'zustand';
import { observeConnection } from './connection';
import { captureWrite } from '@host/writeContext';

// A pending request belongs to one connection. Drop it on invalidation,
// even if the request never settles and the machine id is reused.
const activity = create(() => new Map<string, () => boolean>());
export const coreBusy = (id: string) => activity.getState().has(id);
export const useCoreBusy = (id: string) => activity((active) => active.has(id));

export function observeCore(id: string, reset: () => void) {
  return activity.subscribe((next, prev) => {
    if (next.get(id) !== prev.get(id)) reset();
  });
}

export function beginCore(id: string) {
  const current = captureWrite(id);
  if (!current() || coreBusy(id)) return;
  function release() {
    stop();
    const active = activity.getState();
    if (active.get(id) !== current) return;
    const next = new Map(active);
    next.delete(id);
    activity.setState(next, true);
  }
  const stop = observeConnection(id, release);
  activity.setState(new Map(activity.getState()).set(id, current), true);
  return { current, release };
}
