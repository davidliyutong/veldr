// Shared browser console / E2E debug handle (`window.__<APP_SLUG>`).
// Core registers core handles via initDebugHandle(); plugins register and
// cleanly unregister their own handles via registerDebugHandle() without
// forcing main.tsx to statically import plugin internals.

import { APP_SLUG } from './brand';

const HANDLE_KEY = `__${APP_SLUG}`;

function ensureHandle(): Record<string, unknown> | undefined {
  if (typeof window === 'undefined') return undefined;
  const host = window as unknown as Record<string, unknown>;
  const existing = host[HANDLE_KEY];
  if (existing && typeof existing === 'object' && !Array.isArray(existing)) {
    return existing as Record<string, unknown>;
  }
  const created: Record<string, unknown> = {};
  host[HANDLE_KEY] = created;
  return created;
}

/** Merges core debug entries onto `window.__<APP_SLUG>` without discarding
 * plugin handles that may already have been registered. */
export function initDebugHandle(entries: Record<string, unknown>): Record<string, unknown> | undefined {
  const handle = ensureHandle();
  if (!handle) return undefined;
  Object.assign(handle, entries);
  return handle;
}

/** Registers a single named entry on `window.__<APP_SLUG>` and returns a
 * disposer that removes it if still pointing to the same value. */
export function registerDebugHandle(key: string, value: unknown): () => void {
  const handle = ensureHandle();
  if (!handle) return () => {};
  handle[key] = value;
  return () => {
    if (handle[key] === value) delete handle[key];
  };
}
