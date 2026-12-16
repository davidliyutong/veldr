// @state persistent-ui | Browser origin, storage area and view key | visit, key or scope change | restore a saved choice on entry | retire callbacks when the view leaves | View owner
// @state-input browser-preferences | load the choice once per visit
// A component's state that outlives it: `useState` kept in this browser's
// storage, so a fold, a filter, a tab or a mode chosen comes back when the
// view is shown again, after a reload ('local', the default: localStorage)
// or within this window only ('session': sessionStorage). A `scope` (a
// machine's id, a repository) keeps one value per scope under the same
// key. Values are JSON; one that cannot be read gives the default.
import { preferences } from '@workspace/client-core/preferences';
import { useCallback, useLayoutEffect, useState } from 'react';
import { APP_SLUG, storage } from '@workspace/client-core/brand';

export interface PersistentOptions {
  backing?: 'local' | 'session';
  /** What the value belongs to: one value per scope. */
  scope?: string;
}

const name = (key: string, scope?: string) => `ps.${key}${scope ? `:${scope}` : ''}`;

const session = preferences(`${APP_SLUG}.`, 'session');
const area = (opts: PersistentOptions) => (opts.backing === 'session' ? session : storage);

// A fallback does not validate stored JSON. Non-scalar callers own their decoder.
export function readPersistent(key: string, def: unknown, opts: PersistentOptions = {}): unknown {
  return area(opts).read(name(key, opts.scope), def);
}

/** Passing undefined forgets the value. */
export function writePersistent(key: string, value: unknown, opts: PersistentOptions = {}) {
  area(opts).write(name(key, opts.scope), value);
}

type Value<T> = [T, (next: T | ((prev: T) => T)) => void];

export const restoreOptionalString = (value: unknown) => (typeof value === 'string' ? value : undefined);
export const restoreOptionalBoolean = (value: unknown) => (typeof value === 'boolean' ? value : null);
export function restoreRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}
export function restoreBooleanMap(value: unknown): Record<string, boolean> {
  return Object.fromEntries(Object.entries(restoreRecord(value)).filter((e): e is [string, boolean] => typeof e[1] === 'boolean'));
}

export function usePersistentChoice<const T extends string>(key: string, def: NoInfer<T>, choices: readonly T[]): Value<T> {
  return usePersistentState<T>(key, def, { restore: (saved) => choices.find((v) => v === saved) ?? def });
}

/** Only plain scalar values can be restored from the type of their default.
 * Structured preferences and narrower choices require a domain decoder. */
export function usePersistentState(key: string, def: boolean, opts?: PersistentOptions): Value<boolean>;
export function usePersistentState(key: string, def: number, opts?: PersistentOptions): Value<number>;
export function usePersistentState(key: string, def: string, opts?: PersistentOptions): Value<string>;
export function usePersistentState<T>(key: string, def: T, opts: PersistentOptions & { restore: (value: unknown) => T }): Value<T>;
export function usePersistentState<T>(key: string, def: T, opts: PersistentOptions & { restore?: (value: unknown) => T } = {}): Value<T> {
  const { backing, scope } = opts;
  const id = `${backing ?? 'local'}\n${name(key, scope)}`;
  return useRememberedState(
    id,
    () => {
      const saved = readPersistent(key, def, { backing, scope });
      if (opts.restore) return opts.restore(saved);
      if (typeof saved !== typeof def || (typeof saved === 'number' && !Number.isFinite(saved))) return def;
      return saved as T;
    },
    (next) => writePersistent(key, next, { backing, scope }),
  );
}

/** Bind a view to one record for each visit to id. Read once on entry and
 * save outside React's updater, which may run more than once. */
export function useRememberedState<T>(id: string, read: () => T, write: (next: T) => void): Value<T> {
  const load = () => {
    const value = read();
    return { id, value, binding: { latest: value, active: true, write } };
  };
  const [stored, setStored] = useState(load);
  const state = stored.id === id ? stored : load();
  if (state !== stored) setStored(state);

  // Each visit owns a setter, even on a return to the same key. Retire it
  // at commit so a late callback cannot write into a subsequent visit.
  const { binding } = state;
  useLayoutEffect(() => {
    binding.active = true;
    return () => {
      binding.active = false;
    };
  }, [binding]);
  const set = useCallback(
    (v: T | ((prev: T) => T)) => {
      if (!binding.active) return;
      // Functional updates compose synchronously, before React renders the batch.
      const next = typeof v === 'function' ? (v as (prev: T) => T)(binding.latest) : v;
      binding.latest = next;
      binding.write(next);
      setStored((s) => (s.binding === binding && !Object.is(s.value, next) ? { ...s, value: next } : s));
    },
    [binding],
  );
  return [state.value, set];
}
