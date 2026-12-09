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
// (onForgetClientScope), so that a module never loaded has nothing to
// forget.

let current = '';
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
  current = scope;
}

/** key in the scope in use (key itself without one). */
export function scopedKey(key: string): string {
  return current ? `${current}${SEP}${key}` : key;
}

/** Whether key (or a key derived from one, such as `chat:<key>`) is of scope. */
export function inClientScope(key: string, scope: string): boolean {
  return !!scope && key.includes(`${scope}${SEP}`);
}

/** Registers how a module forgets what it keeps in a scope. */
export function onForgetClientScope(forget: (scope: string) => void): () => void {
  forgetters.add(forget);
  return () => forgetters.delete(forget);
}

/** Forgets what every module keeps in scope (a hub removed). */
export function forgetClientScope(scope: string): void {
  if (!scope) return;
  for (const forget of [...forgetters]) forget(scope);
}
