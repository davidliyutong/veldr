// Batched conversation event subscription hook with frame-coalesced live updates and bounded hidden-pane pause/catch-up.
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  blocksText,
  emptyConversation,
  take,
  type ChatEvent,
  type Conversation as State,
  type Item,
  type SourceEvent,
} from '@workspace/conversation/model';
import type { ChatSource } from '@workspace/conversation/source';

/** How long live increments wait for a frame at most (a page in the
 * background draws no frames). */
const FRAME_WAIT_MS = 250;

/** Maximum queued events and approximate bytes retained by a hidden pane before
 * switching to snapshot resync on visibility restore. */
export const MAX_HIDDEN_QUEUE_EVENTS = 1_000;
export const MAX_HIDDEN_QUEUE_BYTES = 2 << 20;

const TEXT_CHUNK_UPDATES: ReadonlySet<string> = new Set(['agent_message_chunk', 'agent_thought_chunk', 'user_message_chunk']);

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

const parentOf = (ev: SourceEvent): string | undefined => {
  const p = (ev as ChatEvent).parent;
  return typeof p === 'string' && p ? p : undefined;
};

const itemOf = (ev: SourceEvent): string | undefined => {
  const id = (ev as ChatEvent).item;
  return typeof id === 'string' && id ? id : undefined;
};

interface PlainTextChunkInfo {
  parent: string | undefined;
  item: string | undefined;
  sessionUpdate: string;
  messageId: string | undefined;
  text: string;
}

interface QueuedEvent {
  ev: SourceEvent;
  bytes: number;
  chunk?: PlainTextChunkInfo;
  textParts?: string[];
  at?: string;
}

function approxEventBytes(v: unknown, depth = 0): number {
  if (v === null || v === undefined) return 8;
  if (typeof v === 'string') return v.length * 2 + 16;
  if (typeof v === 'number' || typeof v === 'boolean') return 16;
  if (depth >= 6) return 64;
  if (Array.isArray(v)) {
    let n = 32;
    for (let i = 0; i < v.length; i++) n += approxEventBytes(v[i], depth + 1);
    return n;
  }
  if (typeof v === 'object') {
    let n = 48;
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) n += k.length * 2 + approxEventBytes(val, depth + 1);
    return n;
  }
  return 16;
}

function plainTextLiveChunk(ev: SourceEvent): PlainTextChunkInfo | undefined {
  if (ev.t !== 'update' || !isLive(ev)) return undefined;
  const ce = ev as ChatEvent;
  const u = ce.update as Record<string, unknown> | undefined;
  if (!u || typeof u !== 'object' || typeof u.sessionUpdate !== 'string' || !TEXT_CHUNK_UPDATES.has(u.sessionUpdate)) return undefined;
  if (u._meta !== undefined) return undefined;
  const content = u.content as Record<string, unknown> | undefined;
  if (!content || typeof content !== 'object' || content.type !== 'text' || typeof content.text !== 'string') return undefined;
  if (content.annotations !== undefined) return undefined;
  return {
    parent: parentOf(ev),
    item: itemOf(ev),
    sessionUpdate: u.sessionUpdate,
    messageId: typeof u.messageId === 'string' && u.messageId ? u.messageId : undefined,
    text: content.text,
  };
}

function materializeQueued(entry: QueuedEvent): SourceEvent {
  if (!entry.textParts || entry.textParts.length <= 1) return entry.ev;
  const ce = entry.ev as ChatEvent;
  const u = ce.update as Record<string, unknown>;
  const c = u.content as Record<string, unknown>;
  return {
    ...ce,
    ...(ce.at === undefined && entry.at !== undefined ? { at: entry.at } : {}),
    update: {
      ...u,
      content: { ...c, text: entry.textParts.join('') },
    },
  } as SourceEvent;
}

/** The conversation of a source, taken a batch of events at a time: stored
 * events at once (a microtask), live increments at the next frame; when
 * hidden (`isShown === false`), incoming events coalesce into a bounded queue
 * without re-rendering and flush together in a single commit when shown again
 * (falling back to snapshot resync on overflow without unsubscribing).
 * `onTaken` hears of a batch that put items before the others or started over,
 * before it is drawn. */
export function useConversation(source: ChatSource, isShown: boolean, onTaken: (what: Taken) => void) {
  const state = useRef<State>(EMPTY);
  const [shown, setShown] = useState({ source, conv: EMPTY });
  const taken = useRef(onTaken);
  const visible = useRef(isShown);
  const flushNow = useRef<{ source: ChatSource; run: () => void } | undefined>(undefined);
  const hideNow = useRef<{ source: ChatSource; run: () => void } | undefined>(undefined);
  useLayoutEffect(() => {
    taken.current = onTaken;
  });
  useEffect(() => {
    let queue: QueuedEvent[] = [];
    let queueBytes = 0;
    let overflowed = false;
    let rebuildFromEmpty = false;
    let sawReset = false;
    let resyncing = false;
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
    const checkHiddenOverflow = () => {
      if (!visible.current && (queue.length > MAX_HIDDEN_QUEUE_EVENTS || queueBytes > MAX_HIDDEN_QUEUE_BYTES)) {
        overflowed = true;
        rebuildFromEmpty = false;
        queue = [];
        queueBytes = 0;
      }
    };
    const onHide = () => {
      cancel();
      checkHiddenOverflow();
    };
    const enqueue = (ev: SourceEvent) => {
      if (ev.t === 'reset') {
        queue = [];
        queueBytes = 0;
        sawReset = true;
        overflowed = false;
        const bytes = approxEventBytes(ev);
        queue.push({ ev, bytes });
        queueBytes = bytes;
        return;
      }
      if (overflowed) return;
      if (ev.t === 'reattach') {
        if (queue.length > 0) {
          const kept: QueuedEvent[] = [];
          let nextBytes = 0;
          for (const q of queue) {
            if (q.ev.t !== 'state' && isLive(q.ev)) continue;
            kept.push(q);
            nextBytes += q.bytes;
          }
          queue = kept;
          queueBytes = nextBytes;
        }
        const bytes = approxEventBytes(ev);
        queue.push({ ev, bytes });
        queueBytes += bytes;
      } else {
        const liveEv = isLive(ev);
        const item = itemOf(ev);
        let strippedAt = -1;
        let lastNonLive = -1;
        if (!liveEv && item !== undefined && queue.length > 0) {
          const parent = parentOf(ev);
          const kept: QueuedEvent[] = [];
          let nextBytes = 0;
          for (const q of queue) {
            if (q.ev.t !== 'state' && isLive(q.ev) && itemOf(q.ev) === item && parentOf(q.ev) === parent) {
              if (strippedAt < 0) strippedAt = kept.length;
              continue;
            }
            if (!isLive(q.ev)) lastNonLive = kept.length;
            kept.push(q);
            nextBytes += q.bytes;
          }
          queue = kept;
          queueBytes = nextBytes;
        }
        const chunk = plainTextLiveChunk(ev);
        const prev = queue.length > 0 ? queue[queue.length - 1] : undefined;
        if (
          chunk &&
          prev?.chunk &&
          prev.chunk.parent === chunk.parent &&
          prev.chunk.item === chunk.item &&
          prev.chunk.sessionUpdate === chunk.sessionUpdate &&
          prev.chunk.messageId === chunk.messageId
        ) {
          if (!prev.textParts) prev.textParts = [prev.chunk.text];
          prev.textParts.push(chunk.text);
          if (prev.at === undefined && typeof (ev as ChatEvent).at === 'string') prev.at = (ev as ChatEvent).at;
          const added = chunk.text.length * 2;
          prev.bytes += added;
          queueBytes += added;
        } else {
          const bytes = approxEventBytes(ev);
          const entry: QueuedEvent = {
            ev,
            bytes,
            ...(chunk ? { chunk, textParts: [chunk.text] } : {}),
            ...(typeof (ev as ChatEvent).at === 'string' ? { at: (ev as ChatEvent).at } : {}),
          };
          if (strippedAt >= 0) {
            // Preserve committed event order strictly while keeping the committed
            // item in its original slot ahead of later live-only items.
            const insertAt = Math.max(strippedAt, lastNonLive + 1);
            queue.splice(insertAt, 0, entry);
          } else {
            queue.push(entry);
          }
          queueBytes += bytes;
        }
      }
      checkHiddenOverflow();
    };

    const onEvent = (ev: SourceEvent) => {
      // An event is an object: what else a machine sent is passed over.
      if (typeof ev !== 'object' || ev === null) return;
      enqueue(ev);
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
    };

    // The events a source gives at once (a page, a frame's increments, or all
    // events queued while the pane was hidden) are reduced together: the list
    // is copied once for them and drawn once.
    const flush = () => {
      cancel();
      if (!live || !visible.current) return;
      if (overflowed) {
        const cur = state.current;
        const hadReset = sawReset;
        overflowed = false;
        sawReset = false;
        queue = [];
        queueBytes = 0;
        const snapshot: SourceEvent[] = [];
        if (source.resync) {
          const synced = source.resync((ev) => {
            if (typeof ev === 'object' && ev !== null) snapshot.push(ev);
          }, onEvent);
          if (synced === false) {
            // Atomic replay batch is buffering in the source; defer rebuild
            // until flushReplay() delivers the complete snapshot to onEvent.
            rebuildFromEmpty = true;
            sawReset = hadReset || snapshot.some((ev) => ev.t === 'reset');
            return;
          }
        } else {
          resyncing = true;
          try {
            off();
            off = source.subscribe((ev) => {
              if (resyncing) {
                if (typeof ev === 'object' && ev !== null) snapshot.push(ev);
              } else {
                onEvent(ev);
              }
            });
          } finally {
            resyncing = false;
          }
        }
        rebuildFromEmpty = false;
        const next = take(EMPTY, snapshot);
        const shouldReset = hadReset || (cur.last !== undefined && (next.last === undefined || next.last < cur.last));
        if (shouldReset) taken.current({ reset: true });
        state.current = next;
        setShown({ source, conv: next });
        return;
      }
      if (!queue.length) return;
      const batch = queue.map(materializeQueued);
      const hadReset = sawReset;
      const fromEmpty = rebuildFromEmpty;
      queue = [];
      queueBytes = 0;
      sawReset = false;
      rebuildFromEmpty = false;
      const cur = state.current;
      const next = take(fromEmpty ? EMPTY : cur, batch);
      if (!fromEmpty && next === cur) return;
      const first = cur.first;
      if (fromEmpty) {
        const shouldReset =
          hadReset || batch.some((ev) => ev.t === 'reset') || (cur.last !== undefined && (next.last === undefined || next.last < cur.last));
        if (shouldReset) taken.current({ reset: true });
      } else if (hadReset || batch.some((ev) => ev.t === 'reset')) taken.current({ reset: true });
      else if (
        first !== undefined &&
        batch.some((ev) => ev.t !== 'reset' && ev.t !== 'reattach' && !isLive(ev) && typeof ev.seq === 'number' && ev.seq < first)
      )
        taken.current({ grown: next.items.length - cur.items.length });
      state.current = next;
      setShown({ source, conv: next });
    };
    const flushHandle = { source, run: flush };
    const hideHandle = { source, run: onHide };
    flushNow.current = flushHandle;
    hideNow.current = hideHandle;
    let off = source.subscribe(onEvent);
    initializing = false;
    // Synchronously flush initial replay when visible so the list renders
    // populated on its first paint instead of flashing EMPTY; if mounted
    // hidden, keep queued until shown.
    if ((queue.length || overflowed) && visible.current) flush();
    else setShown({ source, conv: EMPTY });
    return () => {
      live = false;
      cancel();
      if (flushNow.current === flushHandle) flushNow.current = undefined;
      if (hideNow.current === hideHandle) hideNow.current = undefined;
      off();
    };
  }, [source]);
  useLayoutEffect(() => {
    visible.current = isShown;
    if (!isShown) {
      if (hideNow.current?.source === source) hideNow.current.run();
      return;
    }
    if (flushNow.current?.source === source) flushNow.current.run();
  }, [isShown, source]);
  // Until the effect has run for a new source, the old one's items are not
  // its.
  return shown.source === source ? shown.conv : EMPTY;
}
