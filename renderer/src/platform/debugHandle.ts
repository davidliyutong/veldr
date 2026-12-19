import { mainWindow } from '@workspace/ui/window';
// Shared browser console / E2E debug handle (`window.__<APP_SLUG>`).
// Core registers core handles via initDebugHandle(); plugins register and
// cleanly unregister their own handles via registerDebugHandle() without
// forcing main.tsx to statically import plugin internals.

import { APP_SLUG } from '@workspace/client-core/brand';

const registrations = new Map<string, symbol>();
const HANDLE_KEY = `__${APP_SLUG}`;

function ensureHandle(): Record<string, unknown> | undefined {
  if (typeof mainWindow() === 'undefined') return undefined;
  const host = mainWindow() as unknown as Record<string, unknown>;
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
  for (const key of Object.keys(entries)) registrations.delete(key);
  Object.assign(handle, entries);
  return handle;
}

/** Registers a single named entry on `window.__<APP_SLUG>` and returns a
 * disposer that removes it if still pointing to the same value. */
export function registerDebugHandle(key: string, value: unknown): () => void {
  const handle = ensureHandle();
  if (!handle) return () => {};
  const owner = Symbol();
  registrations.set(key, owner);
  handle[key] = value;
  return () => {
    if (registrations.get(key) !== owner) return;
    registrations.delete(key);
    if (handle[key] === value) delete handle[key];
  };
}
