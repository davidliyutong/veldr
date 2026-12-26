// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ChatSourceCore,
  MAX_LIVE_BYTES,
  MAX_STORED_BYTES,
  MIN_STORED_TAIL,
  type ChatConn,
  type ChatSourceHost,
  type EventsPage,
} from '@workspace/conversation/chatSourceCore';
import type { AttachedWindow, Event, SubHandler, Subscription } from '@workspace/conversation/chatProtocol';
import type { ChatEvent, SourceEvent } from '@workspace/conversation/model';

interface Harness {
  source: ChatSourceCore;
  attach: { handler: SubHandler; sub: Subscription };
  eventsMock: ReturnType<typeof vi.fn>;
  emitAttach(chat: Record<string, unknown>, first?: number, again?: boolean, win?: AttachedWindow): void;
  emitEvent(ev: Event): void;
}

function createHarness(opts: { events?: (q: { before?: number; after?: number; limit?: number }) => Promise<EventsPage> } = {}): Harness {
  let latestHandler!: SubHandler;
  const sub: Subscription = { id: 'sub-1', detach: vi.fn() };
  const conn: ChatConn = {
    attach(_m, _chat, handler) {
      latestHandler = handler;
      return sub;
    },
    command: vi.fn(async () => {}),
  };
  const eventsMock = vi.fn(async (_m: string, _chat: string, q: { before?: number; after?: number; limit?: number }) =>
    opts.events ? opts.events(q) : { events: [], first: 1, last: 0, hasEarlier: false, hasLater: false },
  );
  const host: ChatSourceHost = {
    conn,
    events: eventsMock,
    viewOnly: () => false,
    knownSeq: () => 0,
    setLive: vi.fn(),
  };
  const source = new ChatSourceCore('m1', 'c1', host);
  return {
    source,
    get attach() {
      return { handler: latestHandler, sub };
    },
    eventsMock,
    emitAttach(chat, first, again = false, win) {
      latestHandler.attached(chat, first, again, win);
    },
    emitEvent(ev) {
      latestHandler.event(ev);
    },
  };
}

function bigEvent(seq: number, chars: number): Event {
  return {
    seq,
    t: 'update',
    item: `i${seq}`,
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'a'.repeat(chars) } },
  };
}

describe('ChatSourceCore byte caps, live coalescing, and resync', () => {
  const sources: ChatSourceCore[] = [];
  afterEach(() => {
    while (sources.length) sources.pop()!.stop();
  });

  it('evicts oldest stored events once MAX_STORED_BYTES is exceeded, retains MIN_STORED_TAIL, updates windowFirst, and notifies window subscribers', () => {
    const h = createHarness();
    sources.push(h.source);
    const windows: Array<{ loading: boolean; hasEarlier: boolean; hasLater: boolean }> = [];
    h.source.subscribeWindow((w) => windows.push(w));

    // Attach to a fresh chat with no initial events.
    h.emitAttach({ id: 'c1', state: 'idle' }, 1);
    expect(h.source.windowState()).toEqual({ loading: false, hasEarlier: false, hasLater: false });

    // 70 events × ~200K chars (~400 KiB each) = ~28 MiB > MAX_STORED_BYTES (16 MiB).
    for (let seq = 1; seq <= 70; seq++) {
      h.emitEvent(bigEvent(seq, 200_000));
    }

    const snap = h.source.snapshotForCache()!;
    expect(snap).toBeDefined();
    expect(snap.stored.length).toBeGreaterThanOrEqual(MIN_STORED_TAIL);
    expect(snap.stored.length).toBeLessThan(70);
    expect(snap.stored[0].seq).toBeGreaterThan(1);
    expect(snap.stored.at(-1)?.seq).toBe(70);
    expect(snap.windowFirst).toBe(snap.stored[0].seq);
    expect(h.source.windowState().hasEarlier).toBe(true);
    expect(windows.at(-1)?.hasEarlier).toBe(true);

    // Even if 50 huge events exceed MAX_STORED_BYTES on their own, MIN_STORED_TAIL (50) is always retained.
    for (let seq = 71; seq <= 125; seq++) {
      h.emitEvent(bigEvent(seq, 250_000));
    }
    const snap2 = h.source.snapshotForCache()!;
    expect(snap2.stored.length).toBe(MIN_STORED_TAIL);
    expect(snap2.stored[0].seq).toBe(76);
    expect(snap2.stored.at(-1)?.seq).toBe(125);
    expect(snap2.approxBytes).toBeGreaterThan(MAX_STORED_BYTES);
  });

  it('sets hostFirst when front eviction occurs on a brand-new chat with undefined initial first', () => {
    const h = createHarness();
    sources.push(h.source);
    h.emitAttach({ id: 'c1', state: 'idle' }, undefined);
    // 100 events × ~120K chars (~240 KiB each) = ~24 MiB > 16 MiB, trims front down below 100 while >= 50.
    for (let seq = 1; seq <= 100; seq++) {
      h.emitEvent(bigEvent(seq, 120_000));
    }
    expect(h.source.windowState().hasEarlier).toBe(true);
    const replay: SourceEvent[] = [];
    h.source.resync((ev) => replay.push(ev));
    const storedSeqs = replay.filter((e): e is ChatEvent => e.t === 'update' && typeof e.seq === 'number').map((e) => e.seq);
    expect(storedSeqs[0]).toBeGreaterThan(1);
    expect(storedSeqs.at(-1)).toBe(100);
  });

  it('loadEarlier in tail mode never evicts the active live tail, while history mode trims from the far tail', async () => {
    // 1. Live tail mode: loadEarlier prepends older events without evicting the live tail.
    const hTail = createHarness({
      events: async () => ({
        events: Array.from({ length: 10 }, (_, i) => bigEvent(21 + i, 150_000)),
        first: 1,
        last: 100,
        hasEarlier: true,
        hasLater: false,
      }),
    });
    sources.push(hTail.source);
    hTail.emitAttach({ id: 'c1', state: 'idle', seq: 100 }, 1, false, { replayFrom: 31, replayTo: 100 });
    for (let seq = 31; seq <= 100; seq++) hTail.emitEvent(bigEvent(seq, 150_000));
    const beforeLoad = hTail.source.snapshotForCache()!;
    const tailEndBefore = beforeLoad.stored.at(-1)?.seq;
    expect(tailEndBefore).toBe(100);

    await hTail.source.loadEarlier();
    const afterLoad = hTail.source.snapshotForCache()!;
    expect(afterLoad.stored.at(-1)?.seq).toBe(100);
    expect(afterLoad.last).toBe(100);

    // 2. Historical browsing mode: loadEarlier bounds memory by trimming from far tail, keeping newly prepended page.
    const hHist = createHarness({
      events: async ({ before }) => ({
        events: Array.from({ length: 15 }, (_, i) => bigEvent((before ?? 60) - 15 + i, 200_000)),
        first: 1,
        last: 200,
        hasEarlier: true,
        hasLater: true,
      }),
    });
    sources.push(hHist.source);
    hHist.emitAttach({ id: 'c1', state: 'idle', seq: 200 }, 1, false, { replayFrom: 41, replayTo: 100, hasLater: true });
    for (let seq = 41; seq <= 100; seq++) hHist.emitEvent(bigEvent(seq, 200_000));
    expect(hHist.source.windowState().hasLater).toBe(true);

    await hHist.source.loadEarlier();
    const replayed: SourceEvent[] = [];
    hHist.source.resync((ev) => replayed.push(ev));
    const seqs = replayed.filter((e): e is ChatEvent => e.t === 'update' && typeof e.seq === 'number').map((e) => e.seq!);
    expect(seqs[0]).toBeLessThan(41);
    expect(seqs.at(-1)!).toBeLessThan(100);
    expect(seqs.length).toBeGreaterThanOrEqual(MIN_STORED_TAIL);
  });

  it('coalesces consecutive plain-text live chunks without mutating originals, enforces MAX_LIVE_BYTES, and preserves state entries', () => {
    const h = createHarness();
    sources.push(h.source);
    h.emitAttach({ id: 'c1', state: 'working' }, 1);

    const emitted: SourceEvent[] = [];
    h.source.subscribe((ev) => emitted.push(ev));

    // Frozen input chunks ensure ChatSourceCore NEVER mutates shared SourceEvent objects.
    const chunk1 = Object.freeze({
      t: 'update',
      live: true,
      item: 'm1',
      update: Object.freeze({
        sessionUpdate: 'agent_message_chunk',
        content: Object.freeze({ type: 'text', text: 'Hel' }),
      }),
    }) as Event;
    const chunk2 = Object.freeze({
      t: 'update',
      live: true,
      item: 'm1',
      update: Object.freeze({
        sessionUpdate: 'agent_message_chunk',
        content: Object.freeze({ type: 'text', text: 'lo!' }),
      }),
    }) as Event;
    // Annotated chunk must NOT coalesce.
    const annotated = Object.freeze({
      t: 'update',
      live: true,
      item: 'm1',
      update: Object.freeze({
        sessionUpdate: 'agent_message_chunk',
        content: Object.freeze({ type: 'text', text: ' [note]', annotations: { priority: 1 } }),
      }),
    }) as Event;

    h.emitEvent(chunk1);
    h.emitEvent(chunk2);
    h.emitEvent(annotated);

    // Original chunk1 was never mutated.
    expect(((chunk1.update as Record<string, unknown>).content as Record<string, unknown>).text).toBe('Hel');

    const snap: SourceEvent[] = [];
    h.source.resync((ev) => snap.push(ev));
    const liveUpdates = snap.filter((e): e is ChatEvent => e.t === 'update' && e.live === true);
    expect(liveUpdates).toHaveLength(2);
    expect(((liveUpdates[0].update as Record<string, unknown>).content as Record<string, unknown>).text).toBe('Hello!');
    expect(((liveUpdates[1].update as Record<string, unknown>).content as Record<string, unknown>).text).toBe(' [note]');

    // Emit a live 'state' event followed by > MAX_LIVE_BYTES (4 MiB) of distinct live tool outputs.
    h.emitEvent({ t: 'state', live: true, state: 'working' });
    for (let i = 0; i < 8; i++) {
      h.emitEvent({
        t: 'update',
        live: true,
        item: `tool-${i}`,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: `tool-${i}`,
          content: [{ type: 'content', content: { type: 'text', text: 'x'.repeat(400_000) } }],
        },
      });
    }

    const afterCap: SourceEvent[] = [];
    h.source.resync((ev) => afterCap.push(ev));
    const liveAfter = afterCap.filter((e): e is ChatEvent => e.t !== 'reset' && e.t !== 'reattach' && e.live === true);
    // The 'state' live event is preserved while older non-state live entries were evicted to stay <= MAX_LIVE_BYTES.
    expect(liveAfter.some((e) => e.t === 'state')).toBe(true);
    const toolItems = liveAfter.filter((e) => e.t === 'update').map((e) => e.item);
    expect(toolItems).not.toContain('tool-0');
    expect(toolItems.at(-1)).toBe('tool-7');
    const approxToolChars = liveAfter.filter((e) => e.t === 'update').reduce((sum, e) => sum + JSON.stringify(e).length * 2, 0);
    expect(approxToolChars).toBeLessThanOrEqual(MAX_LIVE_BYTES + 400_000);
  });

  it('defers resync while buffering replay and joins the subscriber to receive the atomic flush', () => {
    const h = createHarness();
    sources.push(h.source);
    const received: SourceEvent[] = [];
    const sub = (ev: SourceEvent) => received.push(ev);
    h.source.subscribe(sub);

    // Initial history 1..5.
    h.emitAttach({ id: 'c1', state: 'idle', seq: 5 }, 1);
    for (let seq = 1; seq <= 5; seq++) h.emitEvent(bigEvent(seq, 10));
    received.length = 0;

    // Reconnect catch-up (> last + 8 -> enters buffering replay for 6..20).
    h.emitAttach({ id: 'c1', state: 'idle', seq: 20 }, 1, true);
    h.emitEvent(bigEvent(6, 10));
    h.emitEvent(bigEvent(7, 10));
    expect(received.filter((e) => e.t === 'update')).toHaveLength(0);

    // resync() during buffering must return false (no partial stored replay) and register `sub` in replay.joined.
    const partial: SourceEvent[] = [];
    expect(h.source.resync((ev) => partial.push(ev), sub)).toBe(false);
    expect(partial).toEqual([]);

    // Complete buffering replay -> `sub` receives the full snapshot 1..20 once (no duplicate 6..7).
    for (let seq = 8; seq <= 20; seq++) h.emitEvent(bigEvent(seq, 10));
    const seqs = received.filter((e): e is ChatEvent => e.t === 'update' && typeof e.seq === 'number').map((e) => e.seq);
    expect(seqs).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
  });
});
