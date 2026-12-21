// @state client-scope | Client account and hub | account switch or hub removal | rebind the client scope | explicit removal of that scope only | Active client identity
// The namespace of what the web UI's modules keep on this device by a
// machine's own ids (a machine's, a terminal's address, a chat's id): the
// terminal preview's forms (the browser's storage), a composer's draft and
// input history, a conversation's reading position, a terminal's scroll
// place. A client of several hubs sets one (the Mobile PWA: its account and
// hub), since two hubs may have machines, terminals and chats of the same
// ids; the desktop app, whose hub's machines are its own, sets none, and
// its keys are as they were.
//
// Removing a hub forgets what the modules keep in its scope
// (forgetClientScope): each module that keeps something registers how
// (onForgetClientScope), and the removal is broadcast to other windows of this
// client so they run the same forget and any window showing that hub leaves it.
// Clients load persistent owners before removal, even if the user never opens
// the corresponding view in this session.
import { APP_SLUG } from './brand';

export type ForgetOrigin = 'local' | 'remote';

let current = '';
let lifetime = new AbortController();

/** A view belongs to one visit, even when a switch returns to the same key. */
export function clientScopeSignal(): AbortSignal {
  return lifetime.signal;
}
const forgetters = new Set<(scope: string, origin: ForgetOrigin) => void>();

/** The separator after a scope in a key: no id holds it. */
const SEP = '\u001f';

let scopeChannel: BroadcastChannel | undefined;
let scopeChannelUnavailable = false;

function applyForget(scope: string, origin: ForgetOrigin): void {
  if (scope === current) setClientScope('');
  for (const forget of [...forgetters]) forget(scope, origin);
}

function getScopeChannel(): BroadcastChannel | undefined {
  if (scopeChannel || scopeChannelUnavailable) return scopeChannel;
  if (typeof BroadcastChannel === 'undefined') {
    scopeChannelUnavailable = true;
    return undefined;
  }
  try {
    scopeChannel = new BroadcastChannel(`${APP_SLUG}:client-scope`);
    scopeChannel.onmessage = (ev: MessageEvent<unknown>) => {
      const data = ev.data as { scope?: unknown } | null;
      if (!data || typeof data !== 'object' || typeof data.scope !== 'string' || !data.scope) return;
      applyForget(data.scope, 'remote');
    };
    return scopeChannel;
  } catch {
    scopeChannelUnavailable = true;
    return undefined;
  }
}

/** The scope in use; '' for none. */
export function clientScope(): string {
  return current;
}

/** Sets the scope in use (the client's switch of hub; '' for none): what
 * the modules keep under another stays apart. */
export function setClientScope(scope: string): void {
  if (scope) getScopeChannel();
  if (current === scope) return;
  const previous = lifetime;
  lifetime = new AbortController();
  current = scope;
  previous.abort();
}

/** key in the scope in use (key itself without one). */
export function scopedKey(key: string, scope = current): string {
  return scope ? `${scope}${SEP}${key}` : key;
}

/** Only an exact scope prefix owns this key. Unwrap view-specific keys at the caller. */
export function inClientScope(key: string, scope: string): boolean {
  return !!scope && key.startsWith(`${scope}${SEP}`);
}

/** Registers how a module forgets what it keeps in a scope. */
export function onForgetClientScope(forget: (scope: string, origin: ForgetOrigin) => void): () => void {
  forgetters.add(forget);
  return () => forgetters.delete(forget);
}

/** Forgets what every module keeps in scope (a hub removed) and notifies peer
 * windows of this client. */
export function forgetClientScope(scope: string): void {
  if (!scope) return;
  applyForget(scope, 'local');
  try {
    getScopeChannel()?.postMessage({ scope });
  } catch {
    // Ignore channel send errors.
  }
}
