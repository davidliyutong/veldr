// @state pane-retention | Machine and pane in the current browser | Pane closes or machine leaves | Recheck on list, layout and write settlement | Remove known records only after confirmed absence and cap | Pinned results
// @state-input terminal-layout | A cached or pending layout cannot prove a pane has gone
// @state-input machine-list | Only a complete machine list proves removal
// @state-input browser-preferences | Read current records on every operation and preserve unknown data
import { APP_SLUG } from '@workspace/client-core/brand';
import { browserStorage } from '@workspace/client-core/preferences';
import { locate, viewKey } from '../core/layout';
import { useStore } from './store';
import { terms, useTerms } from './terms';

export function isPaneGone(m: string, pane: string) {
  const { machinesLoaded, machines } = useStore.getState();
  if (machinesLoaded && !Object.hasOwn(machines, m)) return true;
  const layout = terms.syncedVersion(m) === undefined ? undefined : terms.layout(m);
  return !!layout && !locate(layout, pane);
}

export function followPaneRemoval(prune: () => void) {
  const offList = useStore.subscribe((next, prior) => {
    if (next.machinesLoaded && (!prior.machinesLoaded || next.machines !== prior.machines)) prune();
  });
  const offLayout = useTerms.subscribe((next, prior) => {
    if (next.machines !== prior.machines && Object.entries(next.machines).some(([m, state]) => state.layout !== prior.machines[m]?.layout))
      prune();
  });
  // A successful write can settle without changing the visible layout.
  const offWrite = terms.onLayoutSettled(prune);
  return () => {
    offList();
    offLayout();
    offWrite();
  };
}

type Records = Record<string, unknown>;
const recordKey = (m: string, id: string) => m + '\n' + id;

/** The original storage format is a flat map keyed by machine and view id.
 * Keep unreadable data in place. Only recognized rows participate in cleanup. */
export function paneRecords<T>(
  name: string,
  valid: (value: unknown) => value is T,
  options: {
    newest?: { count: number; at: (value: T) => number };
  } = {},
) {
  const { newest } = options;
  const key = APP_SLUG + '.' + name;
  function read(): Records | undefined {
    try {
      const area = browserStorage();
      if (!area) return;
      const raw: unknown = JSON.parse(area.getItem(key) ?? '{}');
      if (raw && typeof raw === 'object' && !Array.isArray(raw) && !Object.hasOwn(raw, 'version')) return raw as Records;
    } catch {
      /* Corruption is not an empty map. */
    }
  }

  function write(data: Records): boolean {
    try {
      const area = browserStorage();
      if (!area) return false;
      const text = Object.keys(data).length ? JSON.stringify(data) : null;
      if (text === null) area.removeItem(key);
      else area.setItem(key, text);
      return area.getItem(key) === text;
    } catch {
      return false;
    }
  }

  function* rows(data: Records) {
    for (const [k, value] of Object.entries(data)) {
      const [m, id, extra] = k.split('\n');
      if (m && id && extra === undefined && valid(value)) yield { k, m, id, value };
    }
  }

  function get(m: string, id: string) {
    const value = read()?.[recordKey(m, id)];
    return valid(value) ? value : undefined;
  }

  function set(m: string, id: string, value: T | undefined) {
    const data = read();
    const k = recordKey(m, id);
    if (!data || (Object.hasOwn(data, k) && !valid(data[k]))) return false;
    if (value === undefined && !Object.hasOwn(data, k)) return true;
    if (value === undefined) delete data[k];
    else data[k] = value;
    if (newest) {
      const ordered = [...rows(data)].sort((a, b) => newest.at(a.value) - newest.at(b.value));
      for (const row of ordered.slice(0, -newest.count)) delete data[row.k];
    }
    return write(data);
  }

  function prune() {
    const data = read();
    if (!data) return;
    let changed = false;
    for (const { k, m, id } of rows(data)) {
      if (!isPaneGone(m, viewKey(id))) continue;
      delete data[k];
      changed = true;
    }
    if (changed) write(data);
  }

  function follow() {
    prune();
    return followPaneRemoval(prune);
  }
  return { get, set, follow };
}
