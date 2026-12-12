// The panes on screen, for commands that act on one: focusing it, typing or
// pasting into a terminal (Send to Agent), opening find in it. Panes go by
// their key in the layout (term/layout.ts paneKey): a terminal's address,
// code:<id>, preview:<id>.

/** What every pane on screen offers. */
export interface ViewHandle {
  focus(): void;
}

/** A terminal on screen. */
export interface PaneHandle extends ViewHandle {
  /** Types text as an input method commits it. */
  type(text: string): void;
  /** Pastes text; bracketed when the program asked for that. */
  paste(text: string): void;
  /** Sends raw encoded bytes directly to the terminal stream. */
  send?(bytes: Uint8Array): void;
  /** Whether what is sent now reaches the program (false: it would be
   * dropped, the pane not attached). */
  canSend?(): boolean;
  /** Opens find, with the selected text as the query. */
  openFind(): void;
  /** The rows on screen as text (tests and the debug handle). */
  screenText(): string;
}

interface PaneWaiter {
  fn: (h: ViewHandle) => void;
  timer: ReturnType<typeof setTimeout>;
}

const panes = new Map<string, ViewHandle>();
const waiting = new Map<string, PaneWaiter[]>();

const key = (m: string, pane: string) => `${m}\n${pane}`;
const isTerminal = (h: ViewHandle | undefined): h is PaneHandle => !!h && 'paste' in h;

/** A pane on screen registers itself; returns a function that removes it. */
export function registerPane(m: string, pane: string, h: ViewHandle | PaneHandle): () => void {
  const k = key(m, pane);
  panes.set(k, h);
  const w = waiting.get(k);
  waiting.delete(k);
  for (const entry of w ?? []) {
    clearTimeout(entry.timer);
    entry.fn(h);
  }
  return () => {
    if (panes.get(k) === h) panes.delete(k);
  };
}

/** The terminal of an address on screen. */
export function paneHandle(m: string, terminal: string): PaneHandle | undefined {
  const h = panes.get(key(m, terminal));
  return isTerminal(h) ? h : undefined;
}

/** Runs fn with a pane once it is on screen (a new pane mounts on the next
 * render); gives up after ms. Returns a cancel function. */
export function withView(m: string, pane: string, fn: (h: ViewHandle) => void, ms = 5000): () => void {
  const h = panes.get(key(m, pane));
  if (h) {
    fn(h);
    return () => {};
  }
  const k = key(m, pane);
  const cancel = () => {
    clearTimeout(entry.timer);
    const l = waiting.get(k);
    if (!l) return;
    const rest = l.filter((x) => x !== entry);
    if (rest.length) waiting.set(k, rest);
    else waiting.delete(k);
  };
  const entry: PaneWaiter = { fn, timer: setTimeout(cancel, ms) };
  const list = waiting.get(k) ?? [];
  list.push(entry);
  waiting.set(k, list);
  return cancel;
}

/** Runs fn with a terminal pane once it is on screen (a pane focused in another
 * tab or workspace mounts on the next render); gives up after ms. Returns a
 * cancel function. */
export function withPane(m: string, terminal: string, fn: (h: PaneHandle) => void, ms = 5000): () => void {
  return withView(
    m,
    terminal,
    (h) => {
      if (isTerminal(h)) fn(h);
    },
    ms,
  );
}

/** Whether the keyboard was left where the user no longer sees it: with the
 * page itself, in an element gone from the page, or in a pane not on screen
 * (kept hidden while another tab, workspace or machine is shown, or under
 * the settings tab). A pane shown then takes it; a field, dialog or editor
 * on screen keeps it. */
export function keyboardLeftBehind(a: Element | null): boolean {
  if (!a || a === a.ownerDocument.body || a === a.ownerDocument.documentElement || !a.isConnected) return true;
  return !!a.closest('.pane.kept, .tab-panes[hidden]');
}

/** A pane with changes that are not saved (an editor): its file's name, and
 * how to save them (true once saved). */
export interface UnsavedGuard {
  name: string;
  save(): Promise<boolean>;
  /** Its text outlives the page (a scratchpad's, in the browser's storage):
   * closing its pane asks, leaving the page or quitting does not. */
  kept?: boolean;
  /** Canonical resource URI (file://, git-index://, whiteboard://) shared across
   * panes displaying the same WorkingCopy, used to deduplicate prompts and skip
   * prompting when another open pane still holds the dirty buffer. */
  resource?: string;
}

const guards = new Map<string, UnsavedGuard>();
const unsavedListeners = new Set<() => void>();

/** Returns the unsaved guard registered for (m, pane), if any. */
export function getUnsaved(m: string, pane: string): UnsavedGuard | undefined {
  return guards.get(key(m, pane));
}

/** Marks a pane as having unsaved changes (guard) or none (undefined). */
export function setUnsaved(m: string, pane: string, guard: UnsavedGuard | undefined) {
  const k = key(m, pane);
  const prev = guards.get(k);
  if (guard) guards.set(k, guard);
  else guards.delete(k);
  if (!!prev !== !!guard || prev?.resource !== guard?.resource || prev?.kept !== guard?.kept) {
    for (const fn of unsavedListeners) fn();
  }
}

/** Calls fn when a pane gains or loses unsaved changes; returns a
 * function that stops it. */
export function onUnsavedChange(fn: () => void): () => void {
  unsavedListeners.add(fn);
  return () => unsavedListeners.delete(fn);
}

/** Every pane of the page with unsaved changes that leaving the page would
 * lose (not kept): its machine and key, deduplicated by shared resource URI. */
export function allUnsaved(): (UnsavedGuard & { m: string; pane: string })[] {
  const seen = new Set<string>();
  const out: (UnsavedGuard & { m: string; pane: string })[] = [];
  for (const [k, g] of guards) {
    if (g.kept) continue;
    if (g.resource) {
      if (seen.has(g.resource)) continue;
      seen.add(g.resource);
    }
    const [m, pane] = k.split('\n');
    out.push({ ...g, m, pane });
  }
  return out;
}

/** The panes of m among panes with unsaved changes. Panes sharing a resource
 * URI are deduplicated, and a resource still held by another open pane outside
 * `panes` is omitted since closing these panes will not lose its unsaved buffer. */
export function unsavedPanes(m: string, panes: readonly string[]): UnsavedGuard[] {
  const closing = new Set(panes.map((p) => key(m, p)));
  const remainingResources = new Set<string>();
  for (const [k, g] of guards) {
    if (!closing.has(k) && g.resource) remainingResources.add(g.resource);
  }
  const seenResources = new Set<string>();
  const out: UnsavedGuard[] = [];
  for (const p of panes) {
    const g = guards.get(key(m, p));
    if (!g) continue;
    if (g.resource) {
      if (remainingResources.has(g.resource) || seenResources.has(g.resource)) continue;
      seenResources.add(g.resource);
    }
    out.push(g);
  }
  return out;
}

/** Whether any pane on the page has unsaved changes that leaving the page
 * would lose. */
export const anyUnsaved = () => [...guards.values()].some((g) => !g.kept);
