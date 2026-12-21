// @state pane-registration | Client, machine, address and mount | unmount, replacement or client removal | wait for a new mount | detach callbacks without ending the terminal | Active client view
// @state-input client-scope | Only a handle registered under the current account and hub can receive input
import { clientScopeSignal, scopedKey, inClientScope, onForgetClientScope } from '@workspace/client-core/clientScope';
// The panes on screen, for commands that act on one: focusing it, typing or
// pasting into a terminal (Send to Agent), opening find in it. Panes go by
// their key in the layout (core/layout.ts paneKey): a terminal's address,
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

type PaneWaiter = (handle?: ViewHandle) => void;
const panes = new Map<string, { handle: ViewHandle }>();
const waiting = new Map<string, Set<PaneWaiter>>();

const key = (m: string, pane: string) => scopedKey(`${m}\n${pane}`);
const isTerminal = (h: ViewHandle | undefined): h is PaneHandle => !!h && 'paste' in h;

/** A pane on screen registers itself; returns a function that removes it. */
export function registerPane(m: string, pane: string, h: ViewHandle | PaneHandle): () => void {
  const k = key(m, pane);
  const owner = { handle: h };
  panes.set(k, owner);
  const w = waiting.get(k);
  waiting.delete(k);
  const release = () => {
    if (panes.get(k) === owner) panes.delete(k);
  };
  if (w) {
    try {
      // Earlier callbacks may cancel later ones or replace this registration.
      for (const finish of w) finish(panes.get(k) === owner ? h : undefined);
    } catch (error) {
      release();
      for (const finish of w) finish();
      throw error;
    }
  }
  return release;
}

/** The terminal of an address on screen. */
export function paneHandle(m: string, terminal: string): PaneHandle | undefined {
  const h = panes.get(key(m, terminal))?.handle;
  return isTerminal(h) ? h : undefined;
}

// Delayed input belongs to one registration, even if a replacement
// registers the same handle again under the same address.
export function capturePane(m: string, terminal: string) {
  const k = key(m, terminal);
  const owner = panes.get(k);
  const visit = clientScopeSignal();
  return () => (owner && !visit.aborted && panes.get(k) === owner && isTerminal(owner.handle) ? owner.handle : undefined);
}

// A waiter leaves its set exactly once, including on an abandoned mount,
// a client switch or timeout. Promise callers also need the missed delivery.
function onView(m: string, pane: string, done: PaneWaiter, ms: number) {
  const k = key(m, pane);
  const mounted = panes.get(k);
  if (mounted) {
    done(mounted.handle);
    return () => {};
  }
  const visit = clientScopeSignal();
  const queue = waiting.get(k) ?? new Set<PaneWaiter>();
  const finish: PaneWaiter = (handle) => {
    if (!queue.delete(finish)) return;
    if (!queue.size && waiting.get(k) === queue) waiting.delete(k);
    clearTimeout(timer);
    visit.removeEventListener('abort', cancel);
    done(handle);
  };
  const cancel = () => finish();
  const timer = setTimeout(cancel, ms);
  queue.add(finish);
  waiting.set(k, queue);
  visit.addEventListener('abort', cancel, { once: true });
  return cancel;
}

export function withView(m: string, pane: string, fn: (h: ViewHandle) => void, ms = 5000): () => void {
  return onView(
    m,
    pane,
    (h) => {
      if (h) fn(h);
    },
    ms,
  );
}

/** The captured registration must still be current after the await. */
export function waitForPane(m: string, terminal: string, ms: number) {
  return new Promise<ReturnType<typeof capturePane> | undefined>((resolve) => {
    onView(m, terminal, (h) => resolve(isTerminal(h) ? capturePane(m, terminal) : undefined), ms);
  });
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

onForgetClientScope((scope) => {
  for (const id of panes.keys()) if (inClientScope(id, scope)) panes.delete(id);
  for (const [id, list] of waiting) {
    if (!inClientScope(id, scope)) continue;
    waiting.delete(id);
    for (const finish of list) finish();
  }
});
