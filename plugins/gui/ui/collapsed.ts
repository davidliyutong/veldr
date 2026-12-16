// A program window collapsed from its browser window (the toolbar's
// Collapse, GuiToolbar.tsx) is announced to the app's other windows of the
// same hub (one origin), which mark it collapsed in their lists and offer
// to show it again (auto.ts). It is announced before the window closes (a
// message posted while a page goes away may never be delivered); a window
// that stayed open after all announces that it is shown. Nothing else
// crosses: a window's title for the offer, the rest comes from the hub's
// state. Close Window in the app's lists asks the browser window showing a
// program window to close (announceClose), through the same channel.

import { APP_SLUG } from '@workspace/client-core/brand';

const CHANNEL = `${APP_SLUG}-gui`;

export interface CollapsedNote {
  m: string;
  id: number;
  title: string;
}

function note(v: unknown): (CollapsedNote & { collapsed: boolean }) | undefined {
  const d = v as { collapsed?: Partial<CollapsedNote>; shown?: Partial<CollapsedNote> } | null;
  const c = d?.collapsed ?? d?.shown;
  if (!c || typeof c.m !== 'string' || !Number.isInteger(c.id) || typeof c.title !== 'string') return undefined;
  return { m: c.m, id: c.id!, title: c.title.slice(0, 256), collapsed: !!d?.collapsed };
}

function post(data: unknown) {
  if (typeof BroadcastChannel === 'undefined') return;
  const ch = new BroadcastChannel(CHANNEL);
  ch.postMessage(data);
  ch.close();
}

/** Tells the app's windows that window id of machine m is collapsed. */
export function announceCollapsed(n: CollapsedNote) {
  post({ collapsed: n });
}

/** Tells them it is shown after all (its browser window did not close). */
export function announceShown(n: CollapsedNote) {
  post({ shown: n });
}

/** Asks the browser window that shows window id of machine m, if one of
 * the app's windows does, to close (Close Window in a list of program
 * windows): its closing asks the hub to close the program window. */
export function announceClose(m: string, id: number) {
  post({ close: { m, id } });
}

/** Calls fn when Close Window asks a browser window showing a program
 * window to close. */
export function onCloseAsked(fn: (n: { m: string; id: number }) => void): () => void {
  if (typeof BroadcastChannel === 'undefined') return () => {};
  const ch = new BroadcastChannel(CHANNEL);
  ch.onmessage = (e) => {
    const c = (e.data as { close?: { m?: unknown; id?: unknown } } | null)?.close;
    if (c && typeof c.m === 'string' && Number.isInteger(c.id)) fn({ m: c.m, id: c.id as number });
  };
  return () => ch.close();
}

/** Calls fn for each window collapsed (collapsed) or shown again in
 * another browser window. */
export function onCollapsed(fn: (n: CollapsedNote & { collapsed: boolean }) => void): () => void {
  if (typeof BroadcastChannel === 'undefined') return () => {};
  const ch = new BroadcastChannel(CHANNEL);
  ch.onmessage = (e) => {
    const n = note(e.data);
    if (n) fn(n);
  };
  return () => ch.close();
}
