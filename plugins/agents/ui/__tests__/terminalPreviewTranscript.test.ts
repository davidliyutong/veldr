// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { SourceEvent } from '@workspace/conversation/model';
import { createTranscriptSource, type TailResponse } from '@workspace/session-views/terminalPreview/transcript';

const session = '11111111-1111-4111-8111-111111111111';
type Tail = TailResponse['tails'][number];
const message = (seq: number, text: string) => ({
  seq,
  t: 'update',
  update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
});

// Deliver responses explicitly, including ones whose transport ignored cancellation.
function preview(active = false, kind = 'claude') {
  const calls: { cursor: string; signal: AbortSignal; reply: (value: TailResponse) => void }[] = [];
  const source = createTranscriptSource('m', kind, session, {
    active,
    fetchTail: (url, signal) =>
      new Promise((reply) => {
        const cursor = url.split(`/api/m/m/p/agents/tail?s=${kind}~${session}~`)[1];
        calls.push({ cursor, signal, reply });
      }),
  });
  onTestFinished(() => source.dispose());
  const received: SourceEvent[] = [];
  const off = source.subscribe((ev) => received.push(ev));
  const cursors = () => calls.map((c) => c.cursor);
  const answer = async (i: number, first: number, next: number, extra: Partial<Tail> = {}) => {
    calls[i].reply({ tails: [{ kind, session, file: 'f1', first, next, events: [], ...extra }] });
    await vi.advanceTimersByTimeAsync(0);
  };
  return { source, received, calls, cursors, answer, off };
}

describe('Agent transcript cursor and polling', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each(['compressed', 'bad_request', 'too_large'])('stops polling on %s', async (code) => {
    const { source, cursors, answer } = preview(true);
    const errors = vi.fn();
    source.subscribeError(errors);
    await answer(0, 0, 0, { code });
    source.wake();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(cursors()).toEqual(['0~b']);
    expect(errors).toHaveBeenLastCalledWith(code);
  });

  it('backs off while the transcript is missing and resets the delay after progress', async () => {
    const { source, calls, answer, cursors } = preview(true);
    async function retry(delay: number, from: number, extra: Partial<Tail>) {
      const count = calls.length;
      await answer(count - 1, from, from, extra);
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(calls).toHaveLength(count);
      await vi.advanceTimersByTimeAsync(1);
      expect(calls).toHaveLength(count + 1);
    }
    for (const delay of [1000, 2000, 4000, 8000, 10000, 10000]) await retry(delay, 0, { code: 'not_found' });
    await answer(calls.length - 1, 0, 10);
    expect(source.getError()).toBeUndefined();
    // A final line without its newline cannot advance the cursor yet.
    await retry(1000, 10, { more: true });
    source.setActive(false);
    await retry(1000, 10, { more: true });
    expect(cursors().slice(-4)).toEqual(['10&wait=10000', '10&wait=10000', '10', '10']);
  });

  it('pauses quiet and hidden polls, resuming from the last accepted cursor', async () => {
    const hidden = vi.spyOn(document, 'hidden', 'get');
    onTestFinished(() => hidden.mockRestore());
    const visible = (shown: boolean) => {
      hidden.mockReturnValue(!shown);
      document.dispatchEvent(new Event('visibilitychange'));
    };
    const { source, calls, received, answer, cursors } = preview();
    await answer(0, 0, 10, { events: [message(0, 'Start')] });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(cursors()).toEqual(['0~b']);

    source.setActive(true);
    expect(calls[1].signal.aborted).toBe(false);
    visible(false);
    expect(calls[1].signal.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(cursors()).toEqual(['0~b', '10&wait=10000']);

    visible(true);
    await answer(1, 10, 20, { events: [message(10, 'Stale')] });
    expect(calls[2].signal.aborted).toBe(false);
    source.setActive(false);
    expect(calls[2].signal.aborted).toBe(true);
    await answer(3, 10, 11, { events: [message(10, 'Done')] });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(cursors()).toEqual(['0~b', '10&wait=10000', '10&wait=10000', '10']);

    source.wake();
    await answer(4, 11, 12, { events: [message(11, 'Later')] });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(cursors().slice(4)).toEqual(['11']);
    expect(received).toMatchObject([message(0, 'Start'), { ...message(10, 'Done'), live: true }, message(11, 'Later')]);
  });

  it('prepends history once, keeps the live cursor and retires unfinished reads with the last subscriber', async () => {
    const { source, calls, answer, cursors, off } = preview(true);
    await answer(0, 100, 200, { more: true, events: [message(100, 'Start')] });
    const first = source.loadEarlier!();
    await answer(2, 50, 100, { more: true, events: [message(50, 'Earlier'), message(100, 'Duplicate')] });
    expect(await first).toBe(true);
    await answer(1, 200, 210, { events: [message(200, 'Live')] });
    const replay: SourceEvent[] = [];
    const last = source.subscribe((ev) => replay.push(ev));
    expect(replay).toMatchObject([message(50, 'Earlier'), message(100, 'Start'), message(200, 'Live')]);

    const earlier = source.loadEarlier!();
    expect(cursors()).toEqual(['0~b', '200&wait=10000', '100~b', '210&wait=10000', '50~b']);
    off();
    expect(calls[4].signal.aborted).toBe(false);
    last();
    expect(calls[3].signal.aborted).toBe(true);
    expect(calls[4].signal.aborted).toBe(true);
    source.dispose();
    await answer(4, 0, 50);
    expect(await earlier).toBe(false);
  });

  it.each(['replacement', 'truncation'])('isolates a late history page across transcript %s', async (change) => {
    const { source, calls, answer, cursors, received } = preview(false, 'agy');
    await answer(0, 50, 100, { more: true, events: [message(50, 'Compact')] });
    const earlier = source.loadEarlier!();
    source.wake();
    const file = change === 'replacement' ? 'f2' : 'f1';
    await answer(2, 0, change === 'replacement' ? 120 : 80, { file, events: [message(50, 'Partial')] });
    expect(calls[1].signal.aborted).toBe(true);
    expect(cursors()).toEqual(['0~b', '50~b', '100', '0~b']);
    await answer(3, 0, 80, { file, events: [message(50, 'Fresh')] });
    await answer(1, 0, 50, { events: [message(1, 'Stale')] });
    expect(await earlier).toBe(false);
    expect(received).toMatchObject([message(50, 'Compact'), { t: 'reset' }, message(50, 'Fresh')]);
  });
});
