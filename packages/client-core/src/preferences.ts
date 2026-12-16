// @state browser-preferences | Browser origin and optional window | preference or scope change | use the caller's default when missing or invalid | forget just that key | Local or session storage
// Best-effort preferences only. Owners that must report quota errors (view
// snapshots) or confirm durable writes (pairings) need the actual store.
export function browserStorage(backing: 'local' | 'session' = 'local'): Storage | null {
  try {
    return (backing === 'local' ? globalThis.localStorage : globalThis.sessionStorage) ?? null;
  } catch {
    return null;
  }
}

/** Decode a captured value without reading a newer storage revision. */
export function parsePreference(raw: string | null, fallback?: unknown): unknown {
  if (raw === null) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export function preferences(prefix: string, backing: 'local' | 'session' = 'local') {
  const get = (key: string) => {
    try {
      return browserStorage(backing)?.getItem(prefix + key) ?? null;
    } catch {
      return null;
    }
  };
  const update = (key: string, value: string | undefined) => {
    const area = browserStorage(backing);
    try {
      if (value === undefined) area?.removeItem(prefix + key);
      else area?.setItem(prefix + key, value);
    } catch {
      // Private windows and full storage still support the in-memory choice.
    }
  };
  return {
    get,
    set: (key: string, value: string) => update(key, value),
    remove: (key: string) => update(key, undefined),
    read: (key: string, fallback?: unknown) => parsePreference(get(key), fallback),
    write(key: string, value: unknown) {
      try {
        const serialized = JSON.stringify(value);
        if (serialized !== undefined || value === undefined) update(key, serialized);
      } catch {
        // A non-serializable value must not replace the last saved choice.
      }
    },
  };
}

/** Callers whose saved keys already include a namespace. */
export const localPreferences = preferences('');
