// What the phone reads of a Hub, and when (docs/features/53-mobile-pwa.md,
// Sync): a command on a chat no page shows replays none of it; a chat's page
// loads its last events, buffers their replay into one batch, pages earlier
// ones on demand and after a reconnect attaches from its last sequence
// number; connecting reads the chats' states, the machines and their layouts
// only; a terminal's attach asks the history that fills the screen, its
// output reaches its view as bytes, acknowledged once drawn, once a frame;
// the inbox's quick approval answers a permission read from the chat's last
// events.
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SourceEvent } from '@workspace/conversation/model';
import { App } from '../App.tsx';
import { PROBE_EVENTS } from '../app/approvalProbe.ts';
import { keepUiState, restoreUiState, UI_STATE_WRITE_MS } from '../app/uiState.ts';
import { scopedKey, setClientScope } from '@workspace/client-core/clientScope';
import { clearSavedScrolls, peekSavedScroll, setSavedScroll } from '@workspace/conversation/scrollState';
import { clearChatCache, openChatSource, chatConnectionOf } from '../chat/source.ts';
import { t } from '../i18n/index.ts';
import {
  ACK_FRAME_MS,
  ACK_MAX_BYTES,
  AFTER_ALL,
  ChatChannel,
  COMMAND_SUB_IDLE_MS,
  TermChannel,
  type HubChannelHost,
} from '../ops/hubChannels.ts';
import { MobileOpsClient, type MobileOpEventName } from '../ops/index.ts';
import { STALE_LAYOUT_MS } from '../app/hubController.ts';
import { parseHubLayout } from '../model/workspaces.ts';
import { useMobileStore } from '../state/mobileStore.ts';
import { MemoryIndexedDbDriver, MobileNamespaceStore } from '../storage/index.ts';
import { attachHistoryLines, HISTORY_MAX_LINES, HISTORY_STEPS, moreHistory } from '../terminal/fit.ts';
import type { HublinkChannel } from '../transport/index.ts';
import { HOME_STACK } from '../app/nav.ts';
import { navigate } from '../app/navigation.ts';
import { createFakeLink, type FakeLink } from './fakeLink.ts';
import { button, hold, openRow, row, startAt, useFakeClock } from './screens.ts';

const CHAT = 'c0123456789abcdef';

/** A Hub's channels by hand: what the phone sent on each, and the Hub's messages. */
function channelHost() {
  const sent: Array<Record<string, unknown> | Uint8Array> = [];
  const events: Array<{ event: MobileOpEventName; data: Record<string, unknown> }> = [];
  let deliver: (data: string | Uint8Array) => void = () => {};
  const host: HubChannelHost = {
    openChannel(_path, onMessage) {
      deliver = onMessage;
      const ch: HublinkChannel = {
        state: 'open',
        send: (data) => {
          sent.push(typeof data === 'string' ? (JSON.parse(data) as Record<string, unknown>) : data);
          return true;
        },
        close: () => {},
      };
      return Promise.resolve(ch);
    },
    emit: (event, data) => events.push({ event, data }),
  };
  const json = () => sent.filter((m): m is Record<string, unknown> => !(m instanceof Uint8Array));
  return {
    host,
    sent,
    json,
    events,
    hub: (msg: Record<string, unknown> | Uint8Array) => deliver(msg instanceof Uint8Array ? msg : JSON.stringify(msg)),
  };
}

const flush = () => act(async () => {});

describe('a chat command on a chat no page shows', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('uses the narrowest choice, refuses substitution and ignores late options after completion', async () => {
    const { host, hub, json } = channelHost();
    const ch = new ChatChannel(host, 30_000);
    const connected = ch.subscribe('m1', CHAT);
    await vi.advanceTimersByTimeAsync(0);
    const sub = json().find((m) => m.op === 'attach')!.sub;
    hub({ t: 'attached', sub, chat: { id: CHAT }, first: 1 });
    await connected;
    const announce = (seq: number) =>
      hub({
        t: 'event',
        sub,
        ev: {
          t: 'permission',
          seq,
          id: 'p',
          options: [
            { optionId: 'always', kind: 'allow_always' },
            { optionId: 'allow_session', kind: 'allow_always' },
            { optionId: 'no', kind: 'reject_once' },
          ],
        },
      });
    announce(5);
    const answer = (option?: string) => ch.permissionAnswer('m1', CHAT, 'p', true, option);
    expect(answer()).toEqual({ op: 'permission', request: 'p', option: 'allow_session' });
    expect(() => answer('gone')).toThrow();
    expect(() => answer('no')).toThrow();
    hub({ t: 'event', sub, ev: { t: 'permission_done', seq: 6, id: 'p' } });
    announce(5);
    expect(() => answer('always')).toThrow();
    hub({ t: 'event', sub, ev: { t: 'reset', seq: 1, live: true } });
    announce(2);
    expect(answer('always')).toMatchObject({ option: 'always' });
    expect(json().some((m) => m.op === 'command')).toBe(false);
  });

  it('attaches after every stored event (no replay), reuses that subscription, and ends it once idle', async () => {
    const { host, json, events, hub } = channelHost();
    const ch = new ChatChannel(host, 30_000);
    const approve = ch.command('m1', CHAT, () => ch.permissionAnswer('m1', CHAT, 'p1', true, 'opt_allow'));
    await vi.advanceTimersByTimeAsync(0);
    const attach = json().find((m) => m.op === 'attach')!;
    // from: AFTER_ALL, no window: the Hub replays none of the chat's events.
    expect(attach).toEqual({ op: 'attach', sub: attach.sub, m: 'm1', chat: CHAT, from: AFTER_ALL });
    expect(AFTER_ALL).toBe(Number.MAX_SAFE_INTEGER);
    expect(json().some((m) => m.op === 'command')).toBe(false);

    hub({ t: 'attached', sub: attach.sub, chat: { id: CHAT, seq: 900 }, first: 1 });
    await vi.advanceTimersByTimeAsync(0);
    const cmd = json().find((m) => m.op === 'command')!;
    expect(cmd.cmd).toEqual({ op: 'permission', request: 'p1', option: 'opt_allow' });
    hub({ t: 'ack', id: cmd.id });
    await expect(approve).resolves.toEqual({});

    // A second command goes on the same subscription.
    const send = ch.command('m1', CHAT, (id) => ({ op: 'prompt', content: [{ type: 'text', text: 'hi' }], clientId: id }));
    await vi.advanceTimersByTimeAsync(0);
    expect(json().filter((m) => m.op === 'attach')).toHaveLength(1);
    const cmd2 = json().filter((m) => m.op === 'command')[1]!;
    hub({ t: 'ack', id: cmd2.id });
    await expect(send).resolves.toEqual({});

    // Nothing of the chat was told: no view asked for it.
    expect(events.filter((e) => e.event === 'chat.event' || e.event === 'chat.attached')).toEqual([]);
    // Idle, the subscription ends.
    await vi.advanceTimersByTimeAsync(COMMAND_SUB_IDLE_MS - 1);
    expect(json().some((m) => m.op === 'detach')).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(json().filter((m) => m.op === 'detach')).toEqual([{ op: 'detach', sub: attach.sub }]);
  });

  it('goes on the subscription of the page that shows the chat', async () => {
    const { host, json, events, hub } = channelHost();
    const ch = new ChatChannel(host, 30_000);
    const attached = ch.subscribe('m1', CHAT, { tail: 300 }, 'v1');
    await vi.advanceTimersByTimeAsync(0);
    const view = json().find((m) => m.op === 'attach')!;
    expect(view).toEqual({ op: 'attach', sub: view.sub, m: 'm1', chat: CHAT, tail: 300 });
    hub({ t: 'attached', sub: view.sub, chat: { id: CHAT, seq: 5 }, first: 1, replayFrom: 3, replayTo: 5 });
    hub({ t: 'event', sub: view.sub, ev: { t: 'user', seq: 3 } });
    await expect(attached).resolves.toMatchObject({ first: 1, replayFrom: 3, replayTo: 5 });
    // The view hears its attach's answer before its events, by its name.
    expect(events.map((e) => [e.event, e.data.ref])).toEqual([
      ['chat.attached', 'v1'],
      ['chat.event', 'v1'],
    ]);

    const cancel = ch.command('m1', CHAT, () => ({ op: 'cancel' }));
    await vi.advanceTimersByTimeAsync(0);
    expect(json().filter((m) => m.op === 'attach')).toHaveLength(1);
    const cmd = json().find((m) => m.op === 'command')!;
    hub({ t: 'ack', id: cmd.id });
    await expect(cancel).resolves.toEqual({});

    // A lost host reply can arrive as an ack while the phone stays online.
    const ops = new MobileOpsClient();
    ops.attachLink({
      ...createFakeLink().link,
      execute: (_op, { text }) => ch.command('m1', CHAT, () => ({ op: 'prompt', content: [{ type: 'text', text }] })),
    });
    for (const code of ['busy', 'lost', 'offline', 'not_attached']) {
      const sent = ops.call('chat.send', { machineId: 'm1', chatId: CHAT, text: code });
      await vi.advanceTimersByTimeAsync(0);
      hub({ t: 'ack', id: json().at(-1)!.id, error: { code } });
      if (code === 'busy') await expect(sent.promise).resolves.toMatchObject({ ok: false, error: code });
      else await expect(sent.promise).rejects.toMatchObject({ code: 'action_outcome_uncertain' });
    }
    expect(
      ops
        .getUncertainActions()
        .map((item) => item.payload?.text)
        .sort(),
    ).toEqual(['lost', 'not_attached', 'offline']);
  });
});

describe('a chat page’s source on the phone', () => {
  let fake: FakeLink;
  let ops: MobileOpsClient;
  beforeEach(() => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    clearChatCache();
    useMobileStore.getState().resetNamespaceData();
    ops = new MobileOpsClient();
    fake = createFakeLink();
    ops.attachLink(fake.link);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const attached = (link: FakeLink, ref: string, data: Record<string, unknown>) =>
    link.emit({ v: 1, event: 'chat.attached', data: { machineId: 'm1', chatId: CHAT, ref, ...data } });
  const event = (link: FakeLink, ref: string, ev: Record<string, unknown>) =>
    link.emit({ v: 1, event: 'chat.event', data: { machineId: 'm1', chatId: CHAT, ref, ev } });

  it('retries a failed channel open on a live link without retiring its replacement', async () => {
    useFakeClock();
    const source = openChatSource(ops, 'm1', CHAT);
    try {
      fake.sent[0]!.lose('channel closed before opening');
      await vi.advanceTimersByTimeAsync(1);
      expect(fake.sent.map((s) => s.params.ref)).toEqual(['v1', 'v2']);
      const next = createFakeLink();
      ops.attachLink(next.link);
      // Replacing the link rejects the old v2 call after its successor starts.
      await vi.advanceTimersByTimeAsync(3000);
      expect(next.sent.map((s) => s.params.ref)).toEqual(['v2']);
      attached(next, 'v2', { chat: { id: CHAT, seq: 1 }, first: 1 });
      event(next, 'v2', { t: 'user', seq: 1, content: [] });
      expect(source.lastSeq()).toBe(1);
    } finally {
      source.close();
      vi.useRealTimers();
    }
  });

  it('loads the chat’s last events in one batch, pages earlier ones with before, and after a reconnect asks only what came since', async () => {
    const source = openChatSource(ops, 'm1', CHAT);
    const batches: SourceEvent[][] = [];
    let batch: SourceEvent[] = [];
    source.subscribe((ev) => batch.push(ev));
    const cut = () => {
      if (batch.length) batches.push(batch);
      batch = [];
    };
    await flush();

    // Cold: its last events, no replay of the whole chat.
    const sub = fake.sent.find((s) => s.op === 'chat.subscribe')!;
    expect(sub.params).toEqual({ machineId: 'm1', chatId: CHAT, tail: 300, ref: 'v1' });
    attached(fake, 'v1', { chat: { id: CHAT, seq: 500, state: 'idle' }, first: 1, replayFrom: 201, replayTo: 203 });
    event(fake, 'v1', { t: 'user', seq: 201, content: [{ type: 'text', text: 'a' }] });
    event(fake, 'v1', { t: 'turn', seq: 202, state: 'start' });
    // Buffered until the window's last event came: nothing given yet.
    expect(batch).toEqual([]);
    event(fake, 'v1', { t: 'turn', seq: 203, state: 'end' });
    cut();
    expect(batches).toHaveLength(1);
    expect(batches[0]!.map((e) => (e as { t: string }).t)).toEqual(['info', 'user', 'turn', 'turn']);
    sub.resolve({});
    await flush();
    expect(source.lastSeq()).toBe(203);

    // Scrolled to the top: the page before the first event it has.
    const earlier = source.loadEarlier!();
    await flush();
    const read = fake.sent.find((s) => s.op === 'chat.read')!;
    expect(read.params).toEqual({ machineId: 'm1', chatId: CHAT, before: 201, limit: 200 });
    read.resolve({ events: [{ t: 'user', seq: 200, content: [{ type: 'text', text: 'z' }] }], first: 1, last: 203, hasEarlier: true });
    await expect(earlier).resolves.toBe(true);

    // The session drops and comes back: the subscription attaches after its
    // last stored event.
    act(() => fake.disconnect('wifi_drop'));
    const next = createFakeLink();
    act(() => ops.attachLink(next.link));
    await flush();
    const again = next.sent.find((s) => s.op === 'chat.subscribe')!;
    expect(again.params).toEqual({ machineId: 'm1', chatId: CHAT, from: 203, ref: 'v1' });
    source.close();

    // A rewind while the page was away invalidates even the first attach
    // made from a detached snapshot. Its old events cannot refill the view.
    const back = openChatSource(ops, 'm1', CHAT);
    try {
      expect(back.lastSeq()).toBe(203);
      const latest = () => next.sent.findLast((s) => s.op === 'chat.subscribe')!;
      expect(latest().params).toMatchObject({ from: 203, ref: 'v2' });
      attached(next, 'v2', { chat: { id: CHAT, seq: 2 }, first: 1 });
      event(next, 'v2', { t: 'user', seq: 204, content: [] });
      await flush();
      expect(back.lastSeq()).toBe(0);
      expect(latest().params).toMatchObject({ tail: 300, ref: 'v3' });
      attached(next, 'v3', { chat: { id: CHAT, seq: 2 }, first: 1, replayFrom: 1, replayTo: 2 });
      event(next, 'v3', { t: 'user', seq: 1, content: [] });
      event(next, 'v3', { t: 'turn', seq: 2, state: 'end' });
      expect(back.lastSeq()).toBe(2);
    } finally {
      back.close();
    }
  });

  it('restores and resets only the reading position of the current pairing', async () => {
    setClientScope('a');
    const position = { atEnd: false, scrollTop: 80, limit: 300, anchorSeq: 50 };
    setSavedScroll(scopedKey(CHAT, 'b'), { ...position, anchorSeq: 90 });
    setSavedScroll(scopedKey(CHAT), position);
    const source = openChatSource(ops, 'm1', CHAT);
    try {
      await flush();
      const sub = fake.sent.find((s) => s.op === 'chat.subscribe')!;
      expect(sub.params).toMatchObject({ chatId: CHAT, around: 50 });
      attached(fake, 'v1', { chat: { id: CHAT, seq: 80 }, first: 1, replayFrom: 50, replayTo: 50 });
      sub.resolve({});
      event(fake, 'v1', { t: 'user', seq: 50, content: [] });
      event(fake, 'v1', { t: 'reset', live: true });
      await flush();
      expect(peekSavedScroll(source.id)).toBeUndefined();
      expect(peekSavedScroll(scopedKey(CHAT, 'b'))?.anchorSeq).toBe(90);
    } finally {
      source.close();
      clearSavedScrolls();
      setClientScope('');
    }
  });

  it('ends a chat on scope change before React cleanup even when the old scope returns', async () => {
    setClientScope('a');
    const source = openChatSource(ops, 'm1', CHAT);
    try {
      await flush();
      expect(chatConnectionOf(ops).size).toBe(1);
      setClientScope('b');
      setClientScope('a');
      expect(chatConnectionOf(ops).size).toBe(0);
      expect(source.viewOnly).toBe(true);
      await expect(source.send([{ type: 'text', text: 'stale' }], 'stale')).rejects.toThrow();
      expect(fake.sent.some((s) => s.op === 'chat.send')).toBe(false);
    } finally {
      source.close();
      setClientScope('');
    }
  });

  it('answers a permission with the option chosen, and sends a message under its client id through the phone’s operations', async () => {
    const source = openChatSource(ops, 'm1', CHAT);
    await flush();
    const sub = fake.sent.find((s) => s.op === 'chat.subscribe')!;
    attached(fake, 'v1', { chat: { id: CHAT, seq: 2 }, first: 1 });
    event(fake, 'v1', {
      t: 'permission',
      seq: 2,
      id: 'p9',
      toolCall: { toolCallId: 't1', title: 'Bash' },
      options: [
        { optionId: 'o_yes', name: 'Yes', kind: 'allow_once' },
        { optionId: 'o_no', name: 'No', kind: 'reject_once' },
      ],
    });
    sub.resolve({});
    await flush();

    await expect(source.respond('p9', { option: 'missing' })).rejects.toThrow();
    expect(fake.sent.some((s) => s.op === 'chat.approve')).toBe(false);
    const deny = source.respond('p9', { option: 'o_no' });
    await flush();
    const op = fake.sent.find((s) => s.op === 'chat.deny')!;
    expect(op.params).toEqual({ machineId: 'm1', chatId: CHAT, approvalId: 'p9', optionId: 'o_no' });
    op.resolve({});
    await expect(deny).resolves.toBeUndefined();

    const sent = source.send([{ type: 'text', text: 'ship it' }], 'cid-1');
    await flush();
    const send = fake.sent.find((s) => s.op === 'chat.send')!;
    expect(send.params).toEqual({ machineId: 'm1', chatId: CHAT, text: 'ship it', clientId: 'cid-1' });
    // The session ends before the answer: unsure, and not sent again by itself.
    act(() => fake.disconnect('wifi_drop'));
    await expect(sent).rejects.toMatchObject({ unsure: true });
    expect(ops.getUncertainActions().map((u) => u.kind)).toEqual(['chat']);
    const next = createFakeLink();
    act(() => ops.attachLink(next.link));
    await flush();
    expect(next.sent.some((s) => s.op === 'chat.send')).toBe(false);
    source.close();
  });
});

describe('terminal output', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const frame = (s: number, bytes: number) => {
    const f = new Uint8Array(5 + bytes).fill(0x61);
    new DataView(f.buffer).setUint32(0, s, true);
    f[4] = 0;
    return f;
  };

  it('reaches its view as bytes, its stream known before its first frame', async () => {
    const { host, json, hub, events } = channelHost();
    const term = new TermChannel(host, 30_000, 30_000);
    const attached = term.attach('m1', 't1', 0, 0, 40);
    await vi.advanceTimersByTimeAsync(0);
    expect(json().find((m) => m.t === 'sub')).toEqual({ t: 'sub', m: 'm1' });
    hub({ t: 'backend', m: 'm1', state: 'ready' });
    await vi.advanceTimersByTimeAsync(0);
    const ask = json().find((m) => m.t === 'attach')!;
    // 0 × 0: the terminal keeps its size.
    expect(ask).toMatchObject({ t: 'attach', m: 'm1', terminal: 't1', cols: 0, rows: 0, history: 40 });
    // The answer and the first frame in one read.
    hub({ t: 'attached', rid: ask.rid, s: 7, cols: 80, rows: 24 });
    hub(frame(7, 100));
    expect(events.filter((e) => e.event === 'terminal.attached').map((e) => e.data)).toEqual([
      { machineId: 'm1', terminal: 't1', s: 7, cols: 80, rows: 24 },
    ]);
    expect(events.filter((e) => e.event === 'terminal.output').map((e) => [e.data.s, (e.data.data as Uint8Array).length])).toEqual([
      [7, 100],
    ]);
    await expect(attached).resolves.toMatchObject({ stream: 7, cols: 80, rows: 24 });
    // An observed terminal's new size, in the stream.
    const resize = new Uint8Array([7, 0, 0, 0, 3, 120, 0, 40, 0]);
    hub(resize);
    expect(events.filter((e) => e.event === 'terminal.resize').map((e) => e.data)).toEqual([
      { machineId: 'm1', terminal: 't1', s: 7, cols: 120, rows: 40 },
    ]);
  });

  it('is acknowledged once drawn, all of a frame’s together, at once past a bound, and answers as automatic input', async () => {
    const { host, json, hub, sent } = channelHost();
    const term = new TermChannel(host, 30_000, 30_000);
    const attached = term.attach('m1', 't1', 0, 0, 0);
    await vi.advanceTimersByTimeAsync(0);
    hub({ t: 'backend', m: 'm1', state: 'ready' });
    await vi.advanceTimersByTimeAsync(0);
    const ask = json().find((m) => m.t === 'attach')!;
    hub({ t: 'attached', rid: ask.rid, s: 7, cols: 80, rows: 24 });
    await attached;
    for (const n of [100, 200, 300]) hub(frame(7, n));
    // Nothing is acknowledged before the view drew it.
    await vi.advanceTimersByTimeAsync(ACK_FRAME_MS);
    expect(json().filter((m) => m.t === 'ack')).toEqual([]);
    for (const n of [100, 200, 300]) term.ack(7, n);
    expect(json().filter((m) => m.t === 'ack')).toEqual([]);
    await vi.advanceTimersByTimeAsync(ACK_FRAME_MS);
    expect(json().filter((m) => m.t === 'ack')).toEqual([{ t: 'ack', s: 7, n: 600 }]);
    term.ack(7, ACK_MAX_BYTES);
    expect(
      json()
        .filter((m) => m.t === 'ack')
        .at(-1),
    ).toEqual({ t: 'ack', s: 7, n: ACK_MAX_BYTES });
    // A stream it does not have is not acknowledged.
    term.ack(9, 10);
    await vi.advanceTimersByTimeAsync(ACK_FRAME_MS);
    expect(json().filter((m) => m.t === 'ack')).toHaveLength(2);
    // The emulator's answers to the program: kind 6 frames.
    await term.answer(7, new TextEncoder().encode('\x1b[?62c'));
    const answer = sent.filter((m): m is Uint8Array => m instanceof Uint8Array).at(-1)!;
    expect([...answer.subarray(0, 5)]).toEqual([7, 0, 0, 0, 6]);
    expect(new TextDecoder().decode(answer.subarray(5))).toBe('\x1b[?62c');
  });

  it('asks the history that fills the phone’s screen, and more at the top of it', () => {
    expect(attachHistoryLines(700)).toBe(50);
    expect(attachHistoryLines(4000)).toBe(HISTORY_MAX_LINES);
    expect(attachHistoryLines(0)).toBe(0);
    expect(moreHistory(attachHistoryLines(700))).toBe(HISTORY_STEPS[0]);
    expect(moreHistory(HISTORY_STEPS[0]!)).toBe(HISTORY_STEPS[1]);
    expect(moreHistory(HISTORY_STEPS.at(-1)!)).toBeUndefined();
  });

  // Reading follows a machine passively: the Hub starts no terminal core for
  // it and says none runs; attaching a terminal there has one brought up.
  it('reads a machine passively, and has its core brought up only to attach', async () => {
    const { host, json, hub, events } = channelHost();
    const term = new TermChannel(host, 30_000, 30_000);
    const read = term.ready('m1', true);
    await vi.advanceTimersByTimeAsync(0);
    expect(json()).toEqual([{ t: 'sub', m: 'm1', passive: true }]);
    hub({ t: 'backend', m: 'm1', state: 'starting', code: '' });
    hub({ t: 'backend', m: 'm1', state: 'error', code: 'no_core' });
    hub({ t: 'snapshot', m: 'm1', terminals: [] });
    await expect(read).rejects.toMatchObject({ code: 'no_core' });
    expect(events.filter((e) => e.event === 'terminal.update').map((e) => (e.data.msg as { t: string }).t)).toEqual([
      'backend',
      'backend',
      'snapshot',
    ]);
    // Read again: the same answer, nothing sent.
    await expect(term.ready('m1', true)).rejects.toMatchObject({ code: 'no_core' });
    expect(json()).toHaveLength(1);
    // A terminal to attach: subscribed again without passive, the core is
    // brought up; a no_core the Hub told before that is not its answer.
    const attached = term.attach('m1', 't1', 0, 0, 0);
    await vi.advanceTimersByTimeAsync(0);
    expect(json().at(-1)).toEqual({ t: 'sub', m: 'm1' });
    hub({ t: 'backend', m: 'm1', state: 'error', code: 'no_core' });
    hub({ t: 'backend', m: 'm1', state: 'starting', code: '' });
    hub({ t: 'backend', m: 'm1', state: 'ready', code: '' });
    await vi.advanceTimersByTimeAsync(0);
    const ask = json().find((m) => m.t === 'attach')!;
    hub({ t: 'attached', rid: ask.rid, s: 3, cols: 80, rows: 24 });
    await expect(attached).resolves.toMatchObject({ stream: 3 });
    // Reading once it is followed so asks nothing more.
    await expect(term.ready('m1', true)).resolves.toBeUndefined();
    expect(json().filter((m) => m.t === 'sub')).toHaveLength(2);
  });

  it('stops following a machine on unwatch, keeping nothing waiting', async () => {
    const { host, json } = channelHost();
    const term = new TermChannel(host, 30_000, 30_000);
    const ready = term.ready('m2');
    await vi.advanceTimersByTimeAsync(0);
    await term.unwatch('m2');
    await expect(ready).rejects.toMatchObject({ code: 'unwatched' });
    expect(json()).toEqual([
      { t: 'sub', m: 'm2' },
      { t: 'unsub', m: 'm2' },
    ]);
  });
});

describe('the app reading a Hub', () => {
  let root: Root | null = null;
  let container: HTMLDivElement | null = null;
  afterEach(() => {
    if (root) act(() => root!.unmount());
    root = null;
    container?.remove();
    container = null;
  });

  async function mountConnected(): Promise<FakeLink> {
    useMobileStore.getState().resetNamespaceData();
    startAt();
    const storage = new MobileNamespaceStore(new MemoryIndexedDbDriver());
    const pairing = await storage.savePairing({
      accountId: 'local',
      hubId: 'hub_sync',
      hubName: 'A',
      hubPubkey: 'key',
      deviceId: 'device',
      deviceName: 'Phone',
      directEndpoints: [],
      pushPubkey: null,
      pushRoutingId: null,
      pairedAt: 1,
      revoked: false,
    });
    useMobileStore.setState({
      locale: 'en',
      account: null,
      pairings: [pairing],
      activeHubId: 'hub_sync',
      connectionStatus: 'connected',
      uncertainActions: [],
      statusMessage: null,
    });
    let ops: MobileOpsClient | null = null;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(<App cloud={null} store={storage} autoConnect={false} onOpsClientReady={(c) => (ops = c)} />);
    });
    const fake = createFakeLink();
    act(() => ops!.attachLink(fake.link));
    return fake;
  }

  it('reads the chats’ states, the machines and their layouts only; no machine is followed and no chat list read', async () => {
    const fake = await mountConnected();
    // The menu's refresh reads the Hub again.
    await act(async () => {
      button(container!, t('menu.title'))!.click();
    });
    await openRow(container!, 'refresh');
    await act(async () => {
      fake.sent.findLast((s) => s.op === 'inbox.subscribe')!.resolve({ subscribed: true });
    });
    await act(async () => {
      for (const req of fake.sent) {
        if (req.op === 'machines.list')
          req.resolve([
            { id: 'm1', label: 'One', kind: 'ssh', status: 'ready' },
            { id: 'm2', label: 'Two', kind: 'ssh', status: 'ready' },
            { id: 'm3', label: 'Three', kind: 'ssh', status: 'offline' },
          ]);
        else if (req.op === 'inbox.list') req.resolve({ machines: {} });
      }
    });
    await act(async () => {
      for (const req of fake.sent) if (req.op === 'terminal.layout') req.resolve({ version: 0, value: null });
    });
    await act(async () => {});
    const ops = fake.sent.map((s) => `${s.op}${typeof s.params.machineId === 'string' ? `:${s.params.machineId}` : ''}`);
    expect(ops.sort()).toEqual(
      [
        'inbox.list',
        'inbox.subscribe',
        'machines.list',
        'terminal.layout:m1',
        'terminal.layout:m2',
        'terminal.unwatch:m1',
        'terminal.unwatch:m2',
      ].sort(),
    );
  });

  // A machine where no terminal core runs: its layout's read starts none
  // (no_core), and the home list says no session is open there until the Hub
  // connects to a core someone started, when the layout is read again.
  it('shows a machine without a terminal core as having no session open, and reads it again once one runs', async () => {
    vi.useFakeTimers();
    try {
      const fake = await mountConnected();
      await act(async () => {
        button(container!, t('menu.title'))!.click();
      });
      await openRow(container!, 'refresh');
      await act(async () => {
        fake.sent.findLast((s) => s.op === 'inbox.subscribe')!.resolve({ subscribed: true });
      });
      await act(async () => {
        for (const req of fake.sent) {
          if (req.op === 'machines.list') req.resolve([{ id: 'm1', label: 'One', kind: 'ssh', status: 'ready' }]);
          else if (req.op === 'inbox.list') req.resolve({ machines: {} });
        }
      });
      await act(async () => {
        for (const req of fake.sent) if (req.op === 'terminal.layout') req.refuse('no_core');
      });
      await act(async () => vi.advanceTimersByTimeAsync(0));
      expect(useMobileStore.getState().coreless).toEqual({ m1: true });
      act(() => navigate({ page: 'home' }));
      const r = row(container!, 'machine:m1');
      expect(r?.textContent).toContain('One');
      expect(r?.textContent).toContain(t('home.corelessHint'));
      expect(container!.textContent).toContain(t('home.coreless'));
      const reads = () => fake.sent.filter((s) => s.op === 'terminal.layout').length;
      expect(reads()).toBe(1);

      // The Hub connected to a core (the desktop started one): read again.
      act(() =>
        fake.emit({
          v: 1,
          event: 'machines.update',
          data: { full: false, state: { id: 'm1', label: 'One', kind: 'ssh', status: 'ready', hc: { state: 'ready' } } },
        }),
      );
      await act(async () => vi.advanceTimersByTimeAsync(STALE_LAYOUT_MS));
      expect(reads()).toBe(2);
      await act(async () => {
        fake.sent
          .filter((s) => s.op === 'terminal.layout')
          .at(-1)!
          .resolve({ version: 2, workspaces: [{ id: 'w', name: 'main', tabs: [{ root: { terminal: 't1' } }] }] });
      });
      await act(async () => vi.advanceTimersByTimeAsync(0));
      expect(useMobileStore.getState().coreless).toEqual({});
      expect(row(container!, 'machine:m1')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('reads a machine’s layout again when the Hub tells of a session the phone does not know there, at most once a while', async () => {
    vi.useFakeTimers();
    try {
      const fake = await mountConnected();
      act(() =>
        useMobileStore.setState({
          machines: [
            { id: 'm1', label: 'One', kind: 'ssh', status: 'ready' },
            { id: 'm2', label: 'Two', kind: 'ssh', status: 'ready' },
          ],
          layouts: { m1: parseHubLayout({ version: 2, workspaces: [{ id: 'w', tabs: [{ root: { terminal: 't1' } }] }] }) },
          terminalRecords: { m1: { t1: { address: 't1', state: 'live' } } },
          chatStates: { m2: { [CHAT]: { id: CHAT, kind: 'claude', title: 'old', cwd: '/w', state: 'idle', status: 'idle' } as never } },
        }),
      );
      const layoutReads = () => fake.sent.filter((s) => s.op === 'terminal.layout').map((s) => s.params.machineId);
      const emit = (event: MobileOpEventName, data: Record<string, unknown>) => act(() => fake.emit({ v: 1, event, data }));
      // A terminal it shows, a chat it knows: nothing to read.
      emit('agent.update', { machineId: 'm1', terminal: 't1', agent: 'claude', agent_status: 'working' });
      emit('inbox.update', {
        machineId: 'm2',
        full: true,
        rev: 1,
        states: [{ id: CHAT, kind: 'claude', title: 'old', state: 'working', status: 'working' }],
      });
      await act(async () => vi.advanceTimersByTimeAsync(STALE_LAYOUT_MS * 2));
      expect(layoutReads()).toEqual([]);
      // An agent in a terminal it does not know, twice: one read of its machine.
      emit('agent.update', { machineId: 'm1', terminal: 't9', agent: 'codex', agent_status: 'working' });
      emit('agent.update', { machineId: 'm1', terminal: 't8', agent: 'codex', agent_status: 'working' });
      await act(async () => vi.advanceTimersByTimeAsync(0));
      expect(layoutReads()).toEqual(['m1']);
      // A chat it does not know: its machine's.
      emit('inbox.update', {
        machineId: 'm2',
        rev: 2,
        states: [{ id: 'c9999999999999999', kind: 'codex', title: 'new', state: 'working', status: 'working' }],
      });
      await act(async () => vi.advanceTimersByTimeAsync(0));
      expect(layoutReads()).toEqual(['m1', 'm2']);
      // Soon after a read, the next waits.
      emit('agent.update', { machineId: 'm1', terminal: 't7', agent: 'codex', agent_status: 'working' });
      await act(async () => vi.advanceTimersByTimeAsync(STALE_LAYOUT_MS - 100));
      expect(layoutReads()).toEqual(['m1', 'm2']);
      await act(async () => vi.advanceTimersByTimeAsync(100));
      expect(layoutReads()).toEqual(['m1', 'm2', 'm1']);
      // Both m1 reads share a single passive subscription. Its earlier
      // reply cannot change core availability or release the later read.
      const reads = fake.sent.filter((req) => req.op === 'terminal.layout');
      reads[0]!.refuse('no_core');
      await act(async () => vi.advanceTimersByTimeAsync(0));
      expect(useMobileStore.getState().coreless.m1).toBeUndefined();
      expect(fake.sent.some((s) => s.op === 'terminal.unwatch')).toBe(false);
      for (const req of reads.slice(1)) req.resolve({ version: 0, value: null });
      await act(async () => vi.advanceTimersByTimeAsync(0));
      expect(fake.sent.some((s) => s.op === 'terminal.watch')).toBe(false);
      expect(
        fake.sent
          .filter((s) => s.op === 'terminal.unwatch')
          .map((s) => s.params.machineId)
          .sort(),
      ).toEqual(['m1', 'm2']);

      // Passive /ws plugin events for `terminals` (`t: 'doc'` or `t: 'changed'`) mark layout stale.
      await act(async () => vi.advanceTimersByTimeAsync(STALE_LAYOUT_MS));
      emit('plugin.event' as MobileOpEventName, { plugin: 'terminals', machineId: 'm1', data: { t: 'doc', name: 'layout' } });
      await act(async () => vi.advanceTimersByTimeAsync(0));
      expect(layoutReads()).toEqual(['m1', 'm2', 'm1', 'm1']);
      fake.sent
        .filter((s) => s.op === 'terminal.layout')
        .at(-1)!
        .resolve({ version: 0, value: null });
      await act(async () => vi.advanceTimersByTimeAsync(STALE_LAYOUT_MS));
      emit('plugin.event' as MobileOpEventName, { plugin: 'terminals', m: 'm2', data: { t: 'changed' } });
      await act(async () => vi.advanceTimersByTimeAsync(0));
      expect(layoutReads()).toEqual(['m1', 'm2', 'm1', 'm1', 'm2']);
      fake.sent
        .filter((s) => s.op === 'terminal.layout')
        .at(-1)!
        .resolve({ version: 0, value: null });
      await act(async () => vi.advanceTimersByTimeAsync(0));
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not restore a deleted chat from a late snapshot', async () => {
    const fake = await mountConnected();
    const chat = { id: CHAT, kind: 'claude', title: 'Test', cwd: '/w', state: 'idle', updated: '', seq: 41 };
    await act(async () => {
      fake.emit({ v: 1, event: 'inbox.update', data: { machineId: 'm1', rev: 10, full: true, states: [chat] } });
    });
    await act(async () => {
      button(container!, t('menu.title'))!.click();
    });
    await openRow(container!, 'refresh');
    await act(async () => {
      fake.sent.find((s) => s.op === 'inbox.subscribe')!.resolve({ subscribed: true });
    });
    expect(fake.sent.some((s) => s.op === 'inbox.list')).toBe(true);
    await act(async () => {
      fake.emit({
        v: 1,
        event: 'inbox.update',
        data: { machineId: 'm1', rev: 11, full: false, states: [{ ...chat, state: 'deleted', seq: 42 }] },
      });
      for (const req of fake.sent) {
        if (req.op === 'machines.list') req.resolve([{ id: 'm1', label: 'One', kind: 'local', status: 'offline' }]);
        if (req.op === 'inbox.list') req.resolve({ machines: { m1: { rev: 10, states: [chat] } } });
      }
    });
    expect(useMobileStore.getState().chatStates.m1?.[CHAT]).toBeUndefined();
  });

  it('refreshes a replaced wait without an intervening idle event and ignores a late probe after an answer', async () => {
    useFakeClock();
    const fake = await mountConnected();
    let revision = 0;
    const blocked = (seq: number) =>
      fake.emit({
        v: 1,
        event: 'inbox.update',
        data: {
          machineId: 'm1',
          full: true,
          rev: ++revision,
          states: [{ id: CHAT, kind: 'claude', title: 'Test', state: 'waiting', status: 'blocked', seq }],
        },
      });
    const event = (ev: Record<string, unknown>) => fake.emit({ v: 1, event: 'chat.event', data: { machineId: 'm1', chatId: CHAT, ev } });
    const reads = () => fake.sent.filter((s) => s.op === 'chat.read');
    const current = () => useMobileStore.getState().pendingApprovals['m1:' + CHAT]?.approvalId;
    await act(async () => blocked(41));
    await act(async () => reads()[0]!.resolve({ events: [{ t: 'permission', seq: 42, id: 'first' }] }));
    expect(current()).toBe('first');
    await act(async () => blocked(41));
    expect(reads()).toHaveLength(1);
    await act(async () => blocked(48));
    expect(current()).toBeUndefined();
    expect(reads()).toHaveLength(2);
    await act(async () => event({ t: 'permission_done', seq: 50, id: 'next' }));
    await act(async () => reads()[1]!.resolve({ events: [{ t: 'permission', seq: 49, id: 'next' }] }));
    await act(async () => event({ t: 'permission', seq: 49, id: 'next' }));
    expect(current()).toBeUndefined();
    await act(async () => {
      event({ t: 'permission', seq: 58, id: 'latest' });
      blocked(57);
      event({ t: 'permission', seq: 42, id: 'first' });
    });
    expect(current()).toBe('latest');
    expect(reads()).toHaveLength(2);
  });

  it('discards a permission read from a settled wait', async () => {
    useFakeClock();
    const fake = await mountConnected();
    let revision = 0;
    const state = (seq: number, waiting: boolean) =>
      fake.emit({
        v: 1,
        event: 'inbox.update',
        data: {
          machineId: 'm1',
          full: true,
          rev: ++revision,
          states: [
            {
              id: CHAT,
              kind: 'claude',
              title: 'Test',
              cwd: '/w',
              state: waiting ? 'waiting' : 'working',
              status: waiting ? 'blocked' : 'working',
              updated: '',
              seq,
            },
          ],
        },
      });
    await act(async () => {
      state(41, true);
      state(44, false);
    });
    await act(async () => {
      fake.sent
        .find((s) => s.op === 'chat.read')!
        .resolve({ events: [{ t: 'permission', seq: 42, id: 'p41', options: [{ optionId: 'a', kind: 'allow_once' }] }] });
    });
    await act(async () => {
      state(46, true);
    });
    expect(fake.sent.filter((s) => s.op === 'chat.read')).toHaveLength(2);
    expect(Object.values(useMobileStore.getState().pendingApprovals)).toEqual([]);
  });

  it('answers the permission a waiting chat asks from its last events, attaching nothing', async () => {
    useFakeClock();
    const fake = await mountConnected();
    await act(async () => {
      fake.emit({
        v: 1,
        event: 'machines.update',
        data: { full: true, list: [{ id: 'm1', label: 'Studio', kind: 'local', status: 'offline' }] },
      });
      fake.emit({
        v: 1,
        event: 'inbox.update',
        data: {
          machineId: 'm1',
          full: true,
          rev: 1,
          states: [{ id: CHAT, kind: 'claude', title: 'Fix it', cwd: '/w', state: 'waiting', status: 'blocked', updated: '', seq: 41 }],
        },
      });
    });
    // Its last events: the permission is stored after the state that told the chat waits.
    const read = fake.sent.find((s) => s.op === 'chat.read')!;
    expect(read.params).toEqual({ machineId: 'm1', chatId: CHAT, before: Number.MAX_SAFE_INTEGER, limit: PROBE_EVENTS });
    await act(async () => {
      read.resolve({
        events: [
          { t: 'permission', seq: 38, id: 'old', options: [{ optionId: 'x', kind: 'allow_once' }] },
          { t: 'permission_done', seq: 39, id: 'old' },
          { t: 'turn', seq: 41, state: 'start' },
          {
            t: 'permission',
            seq: 43,
            id: 'p41',
            toolCall: { title: 'Bash', rawInput: { command: 'rm -rf build' } },
            options: [
              { optionId: 'o_allow', name: 'Allow', kind: 'allow_once' },
              { optionId: 'o_reject', name: 'Reject', kind: 'reject_once' },
            ],
          },
        ],
        first: 1,
        last: 43,
        hasEarlier: true,
      });
    });
    // The home list's first group: the permission, answered from there.
    const item = row(container!, `attention:chat:m1:${CHAT}`)!;
    expect(item.textContent).toContain('rm -rf build');
    // Approve is held: a tap in passing grants nothing.
    await hold(button(item, t('chat.approve'))!);
    const op = fake.sent.find((s) => s.op === 'chat.approve')!;
    expect(op.params).toEqual({ machineId: 'm1', chatId: CHAT, approvalId: 'p41', optionId: 'o_allow' });
    // Nothing of the chat was attached for it.
    expect(fake.sent.some((s) => s.op === 'chat.subscribe')).toBe(false);
  });

  it('shows an error state with Retry instead of "No panes open" when machines.list or terminal.layout fails', async () => {
    const fake = await mountConnected();
    act(() => navigate({ page: 'menu', menu: 'root' }));
    await openRow(container!, 'refresh');
    await act(async () => {
      fake.sent.findLast((s) => s.op === 'inbox.subscribe')!.resolve({ subscribed: true });
    });
    await act(async () => {
      for (const s of fake.sent) {
        if (s.op === 'inbox.list') s.resolve({ machines: {} });
        else if (s.op === 'machines.list') s.refuse('forbidden');
      }
    });
    // Back on HomePage: shows ErrorState rather than empty state.
    act(() => useMobileStore.getState().setNav(HOME_STACK));
    expect(container!.querySelector('.ui-error')?.textContent).toContain(t('error.forbidden'));
    expect(container!.textContent).not.toContain(t('home.emptyTitle'));

    // Clicking Retry triggers a fresh sync; when machines.list succeeds but terminal.layout fails (non-no_core), shows ErrorState.
    const before = fake.sent.length;
    await act(async () => {
      (container!.querySelector('.ui-error button') as HTMLButtonElement).click();
    });
    await act(async () => {
      fake.sent.findLast((s) => s.op === 'inbox.subscribe')!.resolve({ subscribed: true });
    });
    await act(async () => {
      for (const s of fake.sent.slice(before)) {
        if (s.op === 'inbox.list') s.resolve({ machines: {} });
        else if (s.op === 'machines.list') s.resolve([{ id: 'm1', label: 'Studio', kind: 'local', status: 'ready' }]);
      }
    });
    await act(async () => {
      for (const s of fake.sent.slice(before)) {
        if (s.op === 'terminal.layout') s.refuse('timeout');
      }
    });
    expect(container!.querySelector('.ui-error')?.textContent).toContain(t('error.timeout'));
    expect(container!.textContent).not.toContain(t('home.emptyTitle'));
  });
});

describe('where the user was on a Hub', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('is kept and shown again at the next start', async () => {
    const storage = new MobileNamespaceStore(new MemoryIndexedDbDriver());
    useMobileStore.getState().resetNamespaceData();
    useMobileStore.setState({ nav: HOME_STACK });
    const pairing = await storage.savePairing({
      accountId: 'local',
      hubId: 'hub_a',
      hubName: 'A',
      hubPubkey: 'key',
      deviceId: 'device',
      deviceName: 'Phone',
      directEndpoints: [],
      pushPubkey: null,
      pushRoutingId: null,
      pairedAt: 1,
      revoked: false,
    });
    useMobileStore.getState().setPairings([pairing]);
    useMobileStore.getState().setActiveHub(pairing.hubId, pairing.nsKey);
    const stop = keepUiState(storage, pairing);
    navigate({ page: 'chat', machineId: 'm1', chatId: CHAT });
    // A layer over the chat (its menu) is a passing place: the chat is kept.
    navigate({ page: 'sessionMenu' });
    await vi.advanceTimersByTimeAsync(UI_STATE_WRITE_MS);
    stop();
    const ui = (await storage.getUiState('local', 'hub_a'))!;
    expect(ui).toMatchObject({ activeTab: 'chat', selectedChatId: CHAT, selectedChatMachineId: 'm1', selectedTerminalId: null });

    // Shown again above the home list, so that going back leads there.
    useMobileStore.getState().resetNamespaceData();
    useMobileStore.setState({ nav: HOME_STACK });
    restoreUiState(ui);
    expect(useMobileStore.getState().nav).toEqual([{ page: 'home' }, { page: 'chat', machineId: 'm1', chatId: CHAT }]);

    // Not once the user went elsewhere meanwhile.
    useMobileStore.setState({ nav: [{ page: 'home' }, { page: 'menu', menu: 'root' }] });
    restoreUiState(ui);
    expect(useMobileStore.getState().nav).toEqual([{ page: 'home' }, { page: 'menu', menu: 'root' }]);
  });
});
