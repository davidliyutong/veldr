// @state followed-machines | Desktop hub partition and machine id | hide terminals or lose the machine from the hub list | subscribe when ready | forget a missing id without stopping terminals | Local follow preference and hub visibility
// @state-input machine-list | A complete machine list retires missing subscription preferences
// @state-input terminal-layout | Following a terminal remembers its visible machine
// The machines this browser followed are followed again when the page opens
// (or the app is reopened): each one as soon as it is connected, so its
// workspaces show without "Show Terminals". A machine removed from the hub
// is no longer remembered. Kept per browser (localStorage) under
// FOLLOWED_KEY.

import { loadIds, savePref, useStore, type UIState } from './store';
import { useTerms, type TermModel } from './terms';

export const FOLLOWED_KEY = 'followedMachines';

let drop: ((m: string) => void) | undefined;

function remembered(): string[] {
  return loadIds(FOLLOWED_KEY);
}

/** Forgets that a machine was followed (Hide Terminals): it is not
 * followed again when the page opens. The caller stops following it. */
export function unfollow(m: string) {
  if (drop) drop(m);
  else
    savePref(
      FOLLOWED_KEY,
      remembered().filter((x) => x !== m),
    );
}

/** Remembers the machines model follows and follows them again once
 * connected; returns the function that stops it. */
export function rememberFollowed(model: () => TermModel): () => void {
  const saved = new Set(remembered());
  const save = () => savePref(FOLLOWED_KEY, [...saved]);
  const restore = (s: UIState) => {
    if (s.machinesLoaded) {
      const before = saved.size;
      for (const m of saved) if (!Object.hasOwn(s.machines, m)) saved.delete(m);
      if (saved.size !== before) save();
    }
    for (const m of saved) if (s.machines[m]?.status === 'ready' && !model().isSubscribed(m)) model().subscribe(m);
  };
  const note = () => {
    const before = saved.size;
    const s = useStore.getState();
    for (const m of model().subscribedMachines()) if (Object.hasOwn(s.machines, m)) saved.add(m);
    if (saved.size !== before) save();
  };
  drop = (m) => {
    if (saved.delete(m)) save();
  };
  restore(useStore.getState());
  note();
  const offStore = useStore.subscribe((s, prev) => {
    if (s.machines === prev.machines && s.machinesLoaded === prev.machinesLoaded) return;
    restore(s);
  });
  const offTerms = useTerms.subscribe(note);
  return () => {
    drop = undefined;
    offStore();
    offTerms();
  };
}
