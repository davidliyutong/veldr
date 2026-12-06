// A program window collapsed from its browser window (the toolbar's
// Collapse, GuiToolbar.tsx) is announced to the app's other windows of the
// same hub (one origin), which mark it collapsed in their lists and offer
// to show it again (auto.ts). Nothing else crosses: a window's title for
// the offer, the rest comes from the hub's state.

import { APP_SLUG } from '../brand';

const CHANNEL = `${APP_SLUG}-gui`;

export interface CollapsedNote {
  m: string;
  id: number;
  title: string;
}

function note(v: unknown): CollapsedNote | undefined {
  const c = (v as { collapsed?: Partial<CollapsedNote> } | null)?.collapsed;
  if (!c || typeof c.m !== 'string' || !Number.isInteger(c.id) || typeof c.title !== 'string') return undefined;
  return { m: c.m, id: c.id!, title: c.title.slice(0, 256) };
}

/** Tells the app's windows that window id of machine m was collapsed. */
export function announceCollapsed(n: CollapsedNote) {
  if (typeof BroadcastChannel === 'undefined') return;
  const ch = new BroadcastChannel(CHANNEL);
  ch.postMessage({ collapsed: n });
  ch.close();
}

/** Calls fn for each window collapsed in another browser window. */
export function onCollapsed(fn: (n: CollapsedNote) => void): () => void {
  if (typeof BroadcastChannel === 'undefined') return () => {};
  const ch = new BroadcastChannel(CHANNEL);
  ch.onmessage = (e) => {
    const n = note(e.data);
    if (n) fn(n);
  };
  return () => ch.close();
}
