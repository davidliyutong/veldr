// Batched conversation event subscription hook with frame-coalesced live updates and hidden-pane pause/catch-up.
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  blocksText,
  emptyConversation,
  take,
  type Conversation as State,
  type Item,
  type SourceEvent,
} from '@workspace/conversation/model';
import type { ChatSource } from '@workspace/conversation/source';

/** How long live increments wait for a frame at most (a page in the
 * background draws no frames). */
const FRAME_WAIT_MS = 250;

const sourceKeys = new WeakMap<ChatSource, number>();
let nextKey = 0;

export function sourceKey(s: ChatSource): number {
  let k = sourceKeys.get(s);
  if (k === undefined) sourceKeys.set(s, (k = ++nextKey));
  return k;
}

/** The text of the user's prompts among items, oldest first (what a
 * composer's ArrowUp recalls, inputHistory.ts). */
export function userPrompts(items: readonly Item[]): string[] {
  const out: string[] = [];
  for (const it of items) {
    if (it.kind !== 'message' || it.role !== 'user') continue;
    const text = blocksText(it.content);
    if (text.trim()) out.push(text);
  }
  return out;
}

/** What a batch of events did besides adding items: put items before the
 * others (how many the list grew by), or started over. */
export type Taken = { grown: number } | { reset: true };

/** The conversation before any event, shared: the reducer never writes
 * into a state it is given. */
export const EMPTY: State = Object.freeze({ ...emptyConversation(), items: Object.freeze([]) as never, byId: Object.freeze({}) });

const isLive = (ev: SourceEvent) => typeof ev === 'object' && ev !== null && (ev as { live?: unknown }).live === true;

/** The conversation of a source, taken a batch of events at a time: stored
 * events at once (a microtask), live increments at the next frame; when
 * hidden (`isShown === false`), incoming events queue without re-rendering and
 * flush together in a single commit when shown again. `onTaken` hears of a
 * batch that put items before the others or started over, before it is drawn. */
export function useConversation(source: ChatSource, isShown: boolean, onTaken: (what: Taken) => void) {
  const state = useRef<State>(EMPTY);
  const [shown, setShown] = useState({ source, conv: EMPTY });
  const taken = useRef(onTaken);
  const visible = useRef(isShown);
  visible.current = isShown;
  const flushNow = useRef<(() => void) | undefined>(undefined);
  const cancelPending = useRef<(() => void) | undefined>(undefined);
  useLayoutEffect(() => {
    taken.current = onTaken;
  });
  useEffect(() => {
    let queue: SourceEvent[] = [];
    let live = true;
    let initializing = true;
    let micro = false;
    let frame: number | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    state.current = EMPTY;
    const cancel = () => {
      micro = false;
      if (frame !== undefined) cancelAnimationFrame(frame);
      clearTimeout(timer);
      frame = timer = undefined;
    };
    // The events a source gives at once (a page, a frame's increments, or all
    // events queued while the pane was hidden) are reduced together: the list
    // is copied once for them and drawn once.
    const flush = () => {
      cancel();
      if (!live || !queue.length || !visible.current) return;
      const batch = queue;
      queue = [];
      const cur = state.current;
      const next = take(cur, batch);
      if (next === cur) return;
      const first = cur.first;
      if (batch.some((ev) => ev.t === 'reset')) taken.current({ reset: true });
      else if (
        first !== undefined &&
        batch.some((ev) => ev.t !== 'reset' && ev.t !== 'reattach' && !isLive(ev) && typeof ev.seq === 'number' && ev.seq < first)
      )
        taken.current({ grown: next.items.length - cur.items.length });
      state.current = next;
      setShown({ source, conv: next });
    };
    flushNow.current = flush;
    cancelPending.current = cancel;
    const off = source.subscribe((ev) => {
      // An event is an object: what else a machine sent is passed over.
      if (typeof ev !== 'object' || ev === null) return;
      queue.push(ev);
      if (initializing || !visible.current) return;
      if (!isLive(ev)) {
        if (!micro) {
          micro = true;
          queueMicrotask(flush);
        }
        return;
      }
      if (frame === undefined && timer === undefined) {
        if (typeof requestAnimationFrame === 'function') frame = requestAnimationFrame(flush);
        timer = setTimeout(flush, FRAME_WAIT_MS);
      }
    });
    initializing = false;
    // Synchronously flush initial replay when visible so the list renders
    // populated on its first paint instead of flashing EMPTY; if mounted
    // hidden, keep queued until shown.
    if (queue.length && visible.current) flush();
    else setShown({ source, conv: EMPTY });
    return () => {
      live = false;
      cancel();
      if (flushNow.current === flush) flushNow.current = undefined;
      if (cancelPending.current === cancel) cancelPending.current = undefined;
      off();
    };
  }, [source]);
  useLayoutEffect(() => {
    visible.current = isShown;
    if (!isShown) {
      cancelPending.current?.();
      return;
    }
    flushNow.current?.();
  }, [isShown]);
  // Until the effect has run for a new source, the old one's items are not
  // its.
  return shown.source === source ? shown.conv : EMPTY;
}
