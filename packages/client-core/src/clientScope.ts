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
// (onForgetClientScope). Clients load persistent owners before removal,
// even if the user never opens the corresponding view in this session.

let current = '';
let lifetime = new AbortController();

/** A view belongs to one visit, even when a switch returns to the same key. */
export function clientScopeSignal(): AbortSignal {
  return lifetime.signal;
}
const forgetters = new Set<(scope: string) => void>();

/** The separator after a scope in a key: no id holds it. */
const SEP = '\u001f';

/** The scope in use; '' for none. */
export function clientScope(): string {
  return current;
}

/** Sets the scope in use (the client's switch of hub; '' for none): what
 * the modules keep under another stays apart. */
export function setClientScope(scope: string): void {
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
export function onForgetClientScope(forget: (scope: string) => void): () => void {
  forgetters.add(forget);
  return () => forgetters.delete(forget);
}

/** Forgets what every module keeps in scope (a hub removed). */
export function forgetClientScope(scope: string): void {
  if (!scope) return;
  if (scope === current) setClientScope('');
  for (const forget of [...forgetters]) forget(scope);
}
