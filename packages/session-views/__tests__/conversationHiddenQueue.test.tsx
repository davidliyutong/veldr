// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { withTestRoot } from '@workspace/ui/testing/teardown';
import { blocksText, type ChatEvent, type Conversation as State, type SourceEvent } from '@workspace/conversation/model';
import { ChatSourceCore, type ChatConn, type ChatSourceHost } from '@workspace/conversation/chatSourceCore';
import type { AttachedWindow, Event, SubHandler } from '@workspace/conversation/chatProtocol';
import type { ChatSource } from '@workspace/conversation/source';
import {
  MAX_HIDDEN_QUEUE_BYTES,
  MAX_HIDDEN_QUEUE_EVENTS,
  useConversation,
  type Taken,
} from '../src/conversation/view/useConversationStream';
import { createTranscriptSource, type TailResponse } from '../src/terminalPreview/transcript';

const ui = withTestRoot();

class TestChatSource implements ChatSource {
  readonly id = 'test-hidden-queue';
  readonly listeners = new Set<(ev: SourceEvent) => void>();
  readonly history: SourceEvent[] = [];
  subscribeCalls = 0;
  unsubscribeCalls = 0;
  resyncCalls = 0;
  withResync: boolean;

  constructor(withResync = true) {
    this.withResync = withResync;
    if (withResync) {
      this.resync = (fn) => {
        this.resyncCalls++;
        for (const ev of this.history) fn(ev);
      };
    }
  }

  resync?: (fn: (ev: SourceEvent) => void) => void;

  subscribe(fn: (ev: SourceEvent) => void): () => void {
    this.subscribeCalls++;
    this.listeners.add(fn);
    for (const ev of this.history) fn(ev);
    return () => {
      this.unsubscribeCalls++;
      this.listeners.delete(fn);
    };
  }

  push(...events: SourceEvent[]) {
    for (const ev of events) {
      if (ev.t === 'reset') this.history.length = 0;
      else if (ev.t !== 'reattach') this.history.push(ev);
      for (const fn of [...this.listeners]) fn(ev);
    }
  }

  send = vi.fn(async () => {});
  cancel = vi.fn(async () => {});
  respond = vi.fn(async () => {});
  answer = vi.fn(async () => {});
  setConfig = vi.fn(async () => {});
  cancelQueued = vi.fn(async () => {});
  compact = vi.fn(async () => {});
}

function liveText(
  text: string,
  opts: {
    item?: string;
    parent?: string;
    sessionUpdate?: 'agent_message_chunk' | 'agent_thought_chunk' | 'user_message_chunk';
    messageId?: string;
    annotations?: Record<string, unknown>;
    meta?: Record<string, unknown>;
  } = {},
): ChatEvent {
  const content: Record<string, unknown> = { type: 'text', text };
  if (opts.annotations) content.annotations = opts.annotations;
  const update: Record<string, unknown> = {
    sessionUpdate: opts.sessionUpdate ?? 'agent_message_chunk',
    content,
  };
  if (opts.messageId) update.messageId = opts.messageId;
  if (opts.meta) update._meta = opts.meta;
  const ev: Record<string, unknown> = { t: 'update', live: true, update };
  if (opts.item) ev.item = opts.item;
  if (opts.parent) ev.parent = opts.parent;
  return Object.freeze({ ...ev, update: Object.freeze({ ...update, content: Object.freeze(content) }) }) as unknown as ChatEvent;
}

function committedText(seq: number, text: string, opts: { item?: string; parent?: string } = {}): ChatEvent {
  return {
    seq,
    t: 'update',
    ...(opts.item ? { item: opts.item } : {}),
    ...(opts.parent ? { parent: opts.parent } : {}),
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
  };
}

describe('useConversation bounded hidden queue', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('coalesces plain-text live chunks without mutating originals, strips superseded live items, and preserves state/committed order', async () => {
    const src = new TestChatSource(true);
    const taken: Taken[] = [];
    let latestConv!: State;
    let renders = 0;

    function Harness({ shown }: { shown: boolean }) {
      renders++;
      latestConv = useConversation(src, shown, (what) => taken.push(what));
      return createElement('div', null, String(latestConv.items.length));
    }

    await ui.renderAsync(createElement(Harness, { shown: true }));
    await act(async () => src.push({ seq: 1, t: 'user', content: [{ type: 'text', text: 'hi' }] }));

    // Hide pane.
    await ui.renderAsync(createElement(Harness, { shown: false }));
    renders = 0;

    const c1 = liveText('alpha ', { item: 'm1' });
    const c2 = liveText('beta', { item: 'm1' });
    const c3 = liveText('gamma', { item: 'm2' });
    const c4 = liveText(' [meta]', { item: 'm2', meta: { foo: 1 } });

    await act(async () => {
      src.push(
        c1,
        c2,
        { seq: 2, t: 'state', state: 'working' },
        c3,
        c4,
        // Committed event for m1 strips earlier live chunks of m1 only.
        committedText(3, 'final-m1', { item: 'm1' }),
        // State event preserved strictly in order.
        { seq: 4, t: 'state', state: 'idle' },
      );
    });

    // Zero renders while hidden, and frozen input events were never mutated.
    expect(renders).toBe(0);
    expect(((c1.update as Record<string, unknown>).content as Record<string, unknown>).text).toBe('alpha ');
    expect(((c3.update as Record<string, unknown>).content as Record<string, unknown>).text).toBe('gamma');

    // Show pane: flushes in 1 commit with exact final conversation state.
    await ui.renderAsync(createElement(Harness, { shown: true }));
    expect(latestConv.state).toBe('idle');
    expect(latestConv.last).toBe(4);
    const texts = latestConv.items.map((it) => (it.kind === 'message' ? blocksText(it.content) : ''));
    expect(texts).toEqual(['hi', 'final-m1', 'gamma [meta]']);
    expect(taken).toEqual([]);
  });

  it('drops queued live events on reattach and clears queue on reset while hidden', async () => {
    const src = new TestChatSource(true);
    const taken: Taken[] = [];
    let latestConv!: State;

    function Harness({ shown }: { shown: boolean }) {
      latestConv = useConversation(src, shown, (what) => taken.push(what));
      return null;
    }

    await ui.renderAsync(createElement(Harness, { shown: true }));
    await act(async () => src.push(committedText(1, 'old', { item: 'i1' })));
    await ui.renderAsync(createElement(Harness, { shown: false }));

    await act(async () => {
      src.push(liveText('ephemeral', { item: 'live1' }), { t: 'reattach' }, committedText(2, 'kept', { item: 'i2' }));
    });
    await ui.renderAsync(createElement(Harness, { shown: true }));
    expect(latestConv.items.map((it) => (it.kind === 'message' ? blocksText(it.content) : ''))).toEqual(['old', 'kept']);

    // Now hide and emit reset + fresh message.
    await ui.renderAsync(createElement(Harness, { shown: false }));
    await act(async () => {
      src.push(committedText(3, 'discarded', { item: 'i3' }), { t: 'reset' }, committedText(1, 'fresh', { item: 'f1' }));
    });
    await ui.renderAsync(createElement(Harness, { shown: true }));
    expect(taken).toEqual([{ reset: true }]);
    expect(latestConv.items.map((it) => (it.kind === 'message' ? blocksText(it.content) : ''))).toEqual(['fresh']);
  });

  it('bounds hidden queue by event count and bytes, stays subscribed, resyncs on show, and preserves scroll on normal overflow', async () => {
    const src = new TestChatSource(true);
    const taken: Taken[] = [];
    let latestConv!: State;
    let renders = 0;

    function Harness({ shown }: { shown: boolean }) {
      renders++;
      latestConv = useConversation(src, shown, (what) => taken.push(what));
      return null;
    }

    await ui.renderAsync(createElement(Harness, { shown: true }));
    await act(async () => src.push(committedText(1, 'first', { item: 'i1' })));
    expect(latestConv.last).toBe(1);

    await ui.renderAsync(createElement(Harness, { shown: false }));
    renders = 0;

    // Exceed MAX_HIDDEN_QUEUE_EVENTS while hidden.
    await act(async () => {
      for (let seq = 2; seq <= MAX_HIDDEN_QUEUE_EVENTS + 50; seq++) {
        src.push(committedText(seq, `msg-${seq}`, { item: `i${seq}` }));
      }
    });

    // Zero renders while hidden, and STILL SUBSCRIBED (never called unsubscribe!).
    expect(renders).toBe(0);
    expect(src.unsubscribeCalls).toBe(0);
    expect(src.listeners.size).toBe(1);

    // Returning to visible resyncs from EMPTY without calling onTaken({ reset: true }) since next.last >= cur.last!
    await ui.renderAsync(createElement(Harness, { shown: true }));
    expect(src.resyncCalls).toBe(1);
    expect(src.unsubscribeCalls).toBe(0);
    expect(latestConv.last).toBe(MAX_HIDDEN_QUEUE_EVENTS + 50);
    expect(taken).toEqual([]);

    // Now test byte-cap overflow (> MAX_HIDDEN_QUEUE_BYTES) + rewind (next.last < cur.last -> DOES reset scroll).
    await ui.renderAsync(createElement(Harness, { shown: false }));
    const bigText = 'b'.repeat((MAX_HIDDEN_QUEUE_BYTES >> 1) + 1024);
    await act(async () => {
      src.push(committedText(MAX_HIDDEN_QUEUE_EVENTS + 51, bigText, { item: 'big' }));
    });
    expect(src.unsubscribeCalls).toBe(0);
    // Simulate rewind in source history to seq 10 without emitting reset.
    src.history.length = 0;
    src.history.push(committedText(10, 'rewound', { item: 'r10' }));

    await ui.renderAsync(createElement(Harness, { shown: true }));
    expect(src.resyncCalls).toBe(2);
    expect(latestConv.last).toBe(10);
    expect(taken).toEqual([{ reset: true }]);
  });

  it('falls back to unsubscribe + resubscribe on overflow when source lacks resync()', async () => {
    const src = new TestChatSource(false);
    const taken: Taken[] = [];
    let latestConv!: State;

    function Harness({ shown }: { shown: boolean }) {
      latestConv = useConversation(src, shown, (what) => taken.push(what));
      return null;
    }

    await ui.renderAsync(createElement(Harness, { shown: true }));
    await act(async () => src.push(committedText(1, 'init', { item: 'i1' })));
    await ui.renderAsync(createElement(Harness, { shown: false }));

    const huge = 'z'.repeat((MAX_HIDDEN_QUEUE_BYTES >> 1) + 1024);
    await act(async () => src.push(committedText(2, huge, { item: 'i2' })));
    // Still subscribed while hidden!
    expect(src.unsubscribeCalls).toBe(0);

    // On show, fallback calls off() + subscribe() and rebuilds cleanly without wiping scroll.
    await ui.renderAsync(createElement(Harness, { shown: true }));
    expect(src.unsubscribeCalls).toBe(1);
    expect(src.subscribeCalls).toBe(2);
    expect(latestConv.last).toBe(2);
    expect(taken).toEqual([]);
  });

  it('TranscriptSource implements resync() and keeps polling alive across hidden overflow', async () => {
    vi.useFakeTimers();
    const calls: Array<{ signal: AbortSignal; reply: (v: TailResponse) => void }> = [];
    const src = createTranscriptSource('m1', 'claude', '11111111-1111-4111-8111-111111111111', {
      active: true,
      fetchTail: (_url, signal) =>
        new Promise((reply) => {
          calls.push({ signal, reply });
        }),
    });
    try {
      let latestConv!: State;
      function Harness({ shown }: { shown: boolean }) {
        latestConv = useConversation(src, shown, () => {});
        return null;
      }

      await ui.renderAsync(createElement(Harness, { shown: true }));
      expect(calls).toHaveLength(1);
      await act(async () => {
        calls[0].reply({
          tails: [
            {
              kind: 'claude',
              session: '11111111-1111-4111-8111-111111111111',
              file: 'f1',
              first: 1,
              next: 10,
              events: [{ seq: 1, t: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hi' } } }],
            },
          ],
        });
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(latestConv.last).toBe(1);
      expect(calls).toHaveLength(2);
      expect(calls[1].signal.aborted).toBe(false);

      // Hide and overflow by bytes via transcript tail.
      await ui.renderAsync(createElement(Harness, { shown: false }));
      const huge = 't'.repeat((MAX_HIDDEN_QUEUE_BYTES >> 1) + 2048);
      await act(async () => {
        calls[1].reply({
          tails: [
            {
              kind: 'claude',
              session: '11111111-1111-4111-8111-111111111111',
              file: 'f1',
              first: 1,
              next: 20,
              events: [{ seq: 2, t: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: huge } } }],
            },
          ],
        });
        await vi.advanceTimersByTimeAsync(0);
      });

      // Crucial invariant: TranscriptSource poll MUST NOT have been aborted on overflow!
      expect(calls).toHaveLength(3);
      expect(calls[2].signal.aborted).toBe(false);

      // Showing uses TranscriptSource.resync() and restores the latest transcript state without restarting poll.
      await ui.renderAsync(createElement(Harness, { shown: true }));
      expect(calls).toHaveLength(3);
      expect(calls[2].signal.aborted).toBe(false);
      expect(latestConv.items).toHaveLength(1);
      expect(latestConv.items[0].kind === 'message' && blocksText(latestConv.items[0].content)).toBe(`hi${huge}`);
    } finally {
      src.dispose();
    }
  });

  it('defers overflow resync while ChatSourceCore is buffering replay (no partial snapshot or duplicate reset)', async () => {
    let handler!: SubHandler;
    const conn: ChatConn = {
      attach(_m, _chat, h) {
        handler = h;
        return { id: 'sub-buf', detach: vi.fn() };
      },
      command: vi.fn(async () => {}),
    };
    const host: ChatSourceHost = {
      conn,
      events: vi.fn(async () => ({ events: [], first: 1, last: 0, hasEarlier: false, hasLater: false })),
      viewOnly: () => false,
      knownSeq: () => 0,
      setLive: vi.fn(),
    };
    const core = new ChatSourceCore('m1', 'c-buf', host);
    const taken: Taken[] = [];
    let latestConv!: State;
    const msg = (seq: number, text: string): Event => ({
      seq,
      t: 'update',
      item: `i${seq}`,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
    });

    try {
      function Harness({ shown }: { shown: boolean }) {
        latestConv = useConversation(core, shown, (what) => taken.push(what));
        return null;
      }

      // Mount visible in historical window (seqs 1..2, hasLater: true).
      await ui.renderAsync(createElement(Harness, { shown: true }));
      await act(async () => {
        handler.attached({ id: 'c-buf', state: 'idle', seq: 20 }, 1, false, {
          replayFrom: 1,
          replayTo: 2,
          hasLater: true,
        } satisfies AttachedWindow);
        handler.event(msg(1, 'hist-1'));
        handler.event(msg(2, 'hist-2'));
      });
      expect(latestConv.last).toBe(2);

      // Hide and overflow the hidden queue by bytes.
      await ui.renderAsync(createElement(Harness, { shown: false }));
      const huge = 'q'.repeat((MAX_HIDDEN_QUEUE_BYTES >> 1) + 2048);
      await act(async () => {
        handler.event(msg(3, huge));
      });

      // Trigger jumpToLatest() which starts a buffering replay (target seq 20, batch starts with { t: 'reset' }).
      const jumpDone = core.jumpToLatest();
      handler.attached({ id: 'c-buf', state: 'idle', seq: 20 }, 1, false, {
        replayFrom: 18,
        replayTo: 20,
      } satisfies AttachedWindow);
      handler.event(msg(18, 'tail-18'));

      // Show pane MID-buffering: must NOT apply partial [18] or emit premature reset!
      await ui.renderAsync(createElement(Harness, { shown: true }));
      expect(latestConv.last).toBe(2);
      expect(taken).toEqual([]);

      // Complete buffering replay (19, 20): commits complete [18, 19, 20] atomically with exactly ONE { reset: true }!
      await act(async () => {
        handler.event(msg(19, 'tail-19'));
        handler.event(msg(20, 'tail-20'));
        await jumpDone;
      });
      expect(latestConv.items.map((it) => (it.kind === 'message' ? blocksText(it.content) : ''))).toEqual([
        'tail-18',
        'tail-19',
        'tail-20',
      ]);
      expect(taken).toEqual([{ reset: true }]);
    } finally {
      core.stop();
    }
  });

  it('does not flush stale old source into new source onTaken when source and isShown change on the same render', async () => {
    const srcA = new TestChatSource(true);
    const srcB = new TestChatSource(true);
    const takenA: Taken[] = [];
    const takenB: Taken[] = [];
    let latestConv!: State;

    function Harness({ source, shown, onTaken }: { source: ChatSource; shown: boolean; onTaken: (what: Taken) => void }) {
      latestConv = useConversation(source, shown, onTaken);
      return null;
    }

    await ui.renderAsync(createElement(Harness, { source: srcA, shown: true, onTaken: (w) => takenA.push(w) }));
    await act(async () => srcA.push(committedText(1, 'from-a', { item: 'a1' })));
    await ui.renderAsync(createElement(Harness, { source: srcA, shown: false, onTaken: (w) => takenA.push(w) }));

    // Queue a reset on hidden srcA.
    await act(async () => srcA.push({ t: 'reset' }, committedText(1, 'reset-a', { item: 'a2' })));
    srcB.history.push(committedText(1, 'from-b', { item: 'b1' }));

    // Switch source srcA -> srcB AND shown false -> true in the SAME render!
    await ui.renderAsync(createElement(Harness, { source: srcB, shown: true, onTaken: (w) => takenB.push(w) }));

    // srcA's queued reset must NOT leak into srcB's onTaken!
    expect(takenB).toEqual([]);
    expect(latestConv.items.map((it) => (it.kind === 'message' ? blocksText(it.content) : ''))).toEqual(['from-b']);
  });
});
