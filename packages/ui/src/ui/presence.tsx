import { commandWindow, useWindow } from '../window';
// Exit animations, then unmount: an overlay that closes stays mounted with
// data-state="closed" while its exit plays, then goes; one that opens mounts
// with data-state="open" (ui.css draws both). The exit lasts what the tokens'
// motion.exit says (0 under reduced motion), derived statically from
// spec/tokens.json without calling getComputedStyle during render or
// pointerleave; a document without stylesheets (a unit test) unmounts at once
// unless it opts in via --ds-motion-exit or data-motion="full".
import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import tokens from '../../../../spec/tokens.json';

export type PresenceState = 'open' | 'closed';

/** The tokens' exit duration (ms), matching `--ds-motion-exit` in tokens.css. */
export const MOTION_EXIT_MS = tokens.motion.exit;

/** The state of the Presence an overlay is drawn in: closed while it plays
 * its exit (useOverlay leaves the stack then). */
export const PresenceContext = createContext<PresenceState | undefined>(undefined);

/** A CSS time in milliseconds ("100ms", "0.1s"); 0 for anything else. */
export function parseDuration(value: string): number {
  const m = /^\s*(\d*\.?\d+)(ms|s)\s*$/i.exec(value);
  if (!m) return 0;
  const ms = parseFloat(m[1]!) * (m[2]!.toLowerCase() === 's' ? 1000 : 1);
  return Number.isFinite(ms) && ms > 0 ? Math.round(ms) : 0;
}

const sheetCache = new WeakMap<Document, { sheet: CSSStyleSheet }>();

function hasMotionToken(sheet: CSSStyleSheet): boolean {
  if (sheet.href) return true;
  const text = (sheet.ownerNode as Element | null)?.textContent;
  return Boolean(text && text.includes('--ds-motion-exit'));
}

function hasMotionStylesheet(doc: Document): boolean {
  if ((doc.adoptedStyleSheets?.length ?? 0) > 0) return true;
  const cached = sheetCache.get(doc);
  if (cached) {
    const owner = cached.sheet.ownerNode as Node | null;
    if (owner?.isConnected && hasMotionToken(cached.sheet)) return true;
    sheetCache.delete(doc);
  }
  const sheets = doc.styleSheets;
  if (!sheets || sheets.length === 0) return false;
  for (let i = 0; i < sheets.length; i++) {
    const sheet = sheets[i];
    if (sheet && hasMotionToken(sheet)) {
      sheetCache.set(doc, { sheet });
      return true;
    }
  }
  return false;
}

/** How long an overlay's exit lasts now, in milliseconds. */
export function exitDuration(
  doc: Document | undefined = typeof commandWindow()?.document === 'undefined' ? undefined : commandWindow()?.document,
): number {
  const root = doc?.documentElement;
  const view = doc?.defaultView;
  if (!root || !view || root.dataset.motion === 'reduced') return 0;
  if (root.dataset.motion !== 'full' && view.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches) return 0;
  const inline = root.style.getPropertyValue('--ds-motion-exit');
  if (inline) return parseDuration(inline);
  if (root.dataset.motion === 'full' || hasMotionStylesheet(doc)) return MOTION_EXIT_MS;
  return 0;
}

export interface Presence<T> {
  /** Mounted: open, or closed and its exit still playing. */
  present: boolean;
  state: PresenceState;
  /** The value while open; while closing, the last one it had open. */
  value: T | undefined;
  /** Counts the openings: what opens again during an exit is drawn anew
   * (a key), not the closing one reused. */
  epoch: number;
}

/** Keeps what value shows mounted while it plays its exit: open while value
 * is (truthy), present for the exit's duration after. */
export function usePresence<T>(value: T | null | undefined | false): Presence<T> {
  const doc = useWindow()?.document;
  const open = !!value;
  const [wasOpen, setWasOpen] = useState(open);
  const [epoch, setEpoch] = useState(0);
  const [kept, setKept] = useState<T | undefined>(open ? (value as T) : undefined);
  // The exit under way: its length, 0 for none.
  const [exiting, setExiting] = useState(0);
  if (open && value !== kept) setKept(value as T);
  if (open !== wasOpen) {
    // Decided in the render that closes, so it never disappears for a frame.
    setWasOpen(open);
    const ms = open ? 0 : exitDuration(doc);
    setExiting(ms);
    if (open) setEpoch(epoch + 1);
    else if (!ms) setKept(undefined);
  }
  useEffect(() => {
    if (!exiting) return;
    const timer = setTimeout(() => {
      setExiting(0);
      setKept(undefined);
    }, exiting);
    return () => clearTimeout(timer);
  }, [exiting]);
  return { present: open || exiting > 0, state: open ? 'open' : 'closed', value: open ? (value as T) : kept, epoch };
}

/** Draws children with value while it is open, and with the last value for
 * the exit after; the overlays inside learn the state (useOverlay). A
 * Presence inside a closing one is closing too. */
export function Presence<T>({
  value,
  children,
}: {
  value: T | null | undefined | false;
  children: (value: T, state: PresenceState) => ReactNode;
}) {
  const outer = useContext(PresenceContext);
  const p = usePresence(value);
  if (!p.present || p.value === undefined) return null;
  const state: PresenceState = outer === 'closed' ? 'closed' : p.state;
  return (
    <PresenceContext.Provider key={p.epoch} value={state}>
      {children(p.value, state)}
    </PresenceContext.Provider>
  );
}
