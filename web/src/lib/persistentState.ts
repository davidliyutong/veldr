// A component's state that outlives it: `useState` kept in this browser's
// storage, so a fold, a filter, a tab or a mode chosen comes back when the
// view is shown again, after a reload ('local', the default: localStorage)
// or within this window only ('session': sessionStorage). A `scope` (a
// machine's id, a repository) keeps one value per scope under the same
// key. Values are JSON; one that cannot be read gives the default.
import { useCallback, useEffect, useRef, useState } from 'react';
import { APP_SLUG, storage } from '../brand';

export interface PersistentOptions {
  backing?: 'local' | 'session';
  /** What the value belongs to: one value per scope. */
  scope?: string;
}

const name = (key: string, scope?: string) => `ps.${key}${scope ? `:${scope}` : ''}`;

function sessionName(k: string) {
  return `${APP_SLUG}.${k}`;
}

/** The stored value of a key, the default when there is none. */
export function readPersistent<T>(key: string, def: T, opts: PersistentOptions = {}): T {
  const k = name(key, opts.scope);
  try {
    const raw = opts.backing === 'session' ? sessionStorage.getItem(sessionName(k)) : storage.get(k);
    return raw === null || raw === undefined ? def : (JSON.parse(raw) as T);
  } catch {
    return def;
  }
}

/** Stores a key's value; undefined forgets it. */
export function writePersistent(key: string, value: unknown, opts: PersistentOptions = {}) {
  const k = name(key, opts.scope);
  try {
    if (opts.backing === 'session') {
      if (value === undefined) sessionStorage.removeItem(sessionName(k));
      else sessionStorage.setItem(sessionName(k), JSON.stringify(value));
    } else if (value === undefined) storage.remove(k);
    else storage.set(k, JSON.stringify(value));
  } catch {
    /* storage unavailable or full: the state lives as long as the component */
  }
}

/** `useState` whose value is kept under `key` (and `opts.scope`). When the
 * key or the scope changes, the value is the one stored for the new one. */
export function usePersistentState<T>(key: string, def: T, opts: PersistentOptions = {}): [T, (v: T | ((prev: T) => T)) => void] {
  const { backing, scope } = opts;
  const id = `${backing ?? 'local'}\n${name(key, scope)}`;
  const [state, setState] = useState<{ id: string; value: T }>(() => ({ id, value: readPersistent(key, def, { backing, scope }) }));
  // The default of the first render stands for the later ones (an inline
  // array or object would otherwise be a new value each time).
  const first = useRef(def);
  let value = state.value;
  if (state.id !== id) {
    value = readPersistent(key, first.current, { backing, scope });
    setState({ id, value });
  }
  const current = useRef(value);
  useEffect(() => {
    current.current = value;
  });
  const set = useCallback(
    (v: T | ((prev: T) => T)) => {
      const next = typeof v === 'function' ? (v as (prev: T) => T)(current.current) : v;
      current.current = next;
      writePersistent(key, next, { backing, scope });
      setState({ id, value: next });
    },
    [id],
  );
  return [value, set];
}
