// @state transfer-history | Browser origin and direction | completed transfer, removal or another window's write | merge unsaved edits into complete snapshots | forget explicitly or evict the oldest finished entries | Local history without file handles
// What the uploads and the downloads share (uploads.ts, download.ts):
// the list of active transfers and of finished ones, which this browser
// keeps (the last HISTORY_MAX under a key in localStorage; names and paths,
// no contents), and a transfer's speed over the last seconds.

import { create, type StoreApi, type UseBoundStore } from 'zustand';
import { APP_SLUG } from '@workspace/client-core/brand';
import { browserStorage } from '@workspace/client-core/preferences';

export const HISTORY_MAX = 50;
/** The span the speed is measured over. */
export const SPEED_WINDOW_MS = 3000;
/** How often progress is shown. */
const SHOW_EVERY_MS = 250;

export interface ListState<T> {
  /** Running and waiting, in the order they started. */
  active: T[];
  /** Finished, newest first. */
  history: T[];
  /** Asked to show (a toast's Show): the transfers plugin opens the status
   * bar's popover and takes the request back. */
  panel: boolean;
  setPanel(open: boolean): void;
  refreshHistory(): void;
}

export interface TransferList<T extends { id: string }> {
  store: UseBoundStore<StoreApi<ListState<T>>>;
  find(id: string): T | undefined;
  add(items: T[]): void;
  patch(id: string, p: Partial<T>): void;
  /** Moves the active entry of entry.id to the history as entry. */
  archive(entry: T): void;
  forget(id: string): void;
  clear(items?: T[]): T[];
  /** Puts finished entries back after the history (an undone Clear). */
  restore(items: T[]): void;
}

type Snapshot<T> = { kind: 'complete' | 'missing'; history: T[]; area: Storage } | { kind: 'partial'; history: T[] };

function finished(x: Record<string, unknown>) {
  return (
    typeof x.id === 'string' &&
    !!x.id &&
    typeof x.m === 'string' &&
    typeof x.name === 'string' &&
    typeof x.machine === 'string' &&
    (x.status === 'done' || x.status === 'failed' || x.status === 'cancelled') &&
    Number.isFinite(x.sent) &&
    Number.isFinite(x.speed) &&
    (x.started === undefined || Number.isFinite(x.started)) &&
    (x.ended === undefined || Number.isFinite(x.ended)) &&
    (x.error === undefined || typeof x.error === 'string')
  );
}

// A failed write leaves the last snapshot and the local projection in memory.
// Edits keep unchanged rows by reference, including when retrying the same id.
// Carry just the edits forward so other windows' additions and removals survive.
function merge<T extends { id: string }>(base: T[], local: T[], fresh: T[]): T[] {
  const added = local.filter((x) => !base.includes(x));
  const changed = new Set([...added, ...base.filter((x) => !local.includes(x))].map((x) => x.id));
  return [...added, ...fresh.filter((x) => !changed.has(x.id))];
}

export function transferList<T extends { id: string }>(
  key: string,
  valid: (x: Record<string, unknown> & { id: string }) => boolean,
  options: {
    sanitize?: (entry: T) => T;
    retain?: (history: readonly T[]) => void;
  } = {},
): TransferList<T> {
  const name = `${APP_SLUG}.${key}`;
  function stored(): Snapshot<T> {
    const area = browserStorage();
    const partial: Snapshot<T> = { kind: 'partial', history: [] };
    if (!area) return partial;
    let rows: unknown;
    try {
      const raw = area.getItem(name);
      if (raw === null) return { kind: 'missing', history: [], area };
      rows = JSON.parse(raw);
    } catch {
      return partial;
    }
    if (!Array.isArray(rows)) return partial;
    const seen = new Set<string>();
    for (const x of rows.slice(0, HISTORY_MAX)) {
      if (!x || !finished(x) || !valid(x) || seen.has(x.id)) continue;
      seen.add(x.id);
      partial.history.push(options.sanitize ? options.sanitize(x) : x);
    }
    return partial.history.length === rows.length ? { kind: 'complete', history: partial.history, area } : partial;
  }

  let pending: T[] | undefined;
  const update = (current: T[], change?: (history: T[]) => T[]): T[] => {
    const snapshot = stored();
    // Salvage readable rows at startup only. A partial list cannot displace
    // this window's entries, release their handles or authorize a rewrite.
    const base = snapshot.kind === 'complete' ? snapshot.history : current;
    const visible = pending && snapshot.kind === 'complete' ? merge(pending, current, base) : base;
    const history = (change ? change(visible) : visible).slice(0, HISTORY_MAX);
    if (change || pending) {
      if (snapshot.kind === 'complete') pending = base;
      else pending ??= current;
      if (snapshot.kind !== 'partial') {
        try {
          snapshot.area.setItem(name, JSON.stringify(history));
          pending = undefined;
        } catch {
          // Keep the base for the next edit or refresh, even if quota stays full.
        }
      }
    }
    if (change || snapshot.kind === 'complete') options.retain?.(history);
    return history;
  };
  const store = create<ListState<T>>((set) => ({
    active: [],
    history: stored().history,
    panel: false,
    refreshHistory: () => set((s) => ({ history: update(s.history) })),
    // Opening shows what other windows of this browser finished meanwhile.
    setPanel: (panel) => set((s) => ({ panel, history: panel ? update(s.history) : s.history })),
  }));
  const setHistory = (fn: (h: T[]) => T[]) => store.setState((s) => ({ history: update(s.history, fn) }));
  return {
    store,
    find: (id) => store.getState().active.find((x) => x.id === id),
    add: (items) => store.setState((s) => ({ active: [...s.active, ...items] })),
    patch: (id, p) => store.setState((s) => ({ active: s.active.map((x) => (x.id === id ? { ...x, ...p } : x)) })),
    archive: (entry) =>
      store.setState((s) => ({
        active: s.active.filter((a) => a.id !== entry.id),
        history: update(s.history, (h) => [entry, ...h.filter((e) => e.id !== entry.id)]),
      })),
    forget: (id) => setHistory((h) => h.filter((e) => e.id !== id)),
    clear: (items = store.getState().history) => {
      if (!items.length) return [];
      // Rows are parsed anew on refresh. The same id can finish again after a resume.
      const visible = new Set(items.map((x) => JSON.stringify(x)));
      const removed: T[] = [];
      setHistory((history) =>
        history.filter((x) => {
          if (!visible.has(JSON.stringify(x))) return true;
          removed.push(x);
          return false;
        }),
      );
      return removed;
    },
    restore: (items) =>
      setHistory((h) => {
        const older = items.filter((x) => !h.some((e) => e.id === x.id));
        return [...h, ...(options.sanitize ? older.map(options.sanitize) : older)];
      }),
  };
}

/** A transfer's speed over the last SPEED_WINDOW_MS, from the bytes done
 * so far. */
export class Speed {
  /** [time, bytes] over the window: the last sample at or before its start
   * and those after. */
  private samples: Array<[number, number]>;
  private shown = -Infinity;

  constructor(sent = 0) {
    this.samples = [[Date.now(), sent]];
  }

  /** Records the bytes done; returns the speed in bytes per second when it
   * is time to show it (always with now), else undefined. */
  add(sent: number, now = false): number | undefined {
    const t = Date.now();
    this.samples.push([t, sent]);
    while (this.samples.length > 2 && t - this.samples[1][0] >= SPEED_WINDOW_MS) this.samples.shift();
    if (!now && t - this.shown < SHOW_EVERY_MS) return undefined;
    this.shown = t;
    const [t0, s0] = this.samples[0];
    return t > t0 ? ((sent - s0) * 1000) / (t - t0) : 0;
  }
}
