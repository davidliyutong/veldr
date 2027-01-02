import { describe, expect, it, vi } from 'vitest';
import { MAX_CONCURRENT_ATTACHES, TermConnection, type Socket, type StreamHandler } from '@workspace/terminal/connection';
import {
  decodeFrame,
  directoryOf,
  displayName,
  encodeFrame,
  frameGrid,
  parseOpen,
  FrameKind,
  statusOf,
  TermError,
} from '@workspace/terminal/protocol';
import { TerminalStore } from '@workspace/terminal/store';

describe('terminal protocol', () => {
  it('encodes and decodes frames', () => {
    const frame = encodeFrame(0x01020304, FrameKind.Automatic, new TextEncoder().encode('ab'));
    expect([...frame]).toEqual([4, 3, 2, 1, 6, 97, 98]);
    expect(decodeFrame(frame)).toEqual({ stream: 0x01020304, kind: 6, payload: new Uint8Array([97, 98]) });
    expect(decodeFrame(new Uint8Array([1, 2, 3, 4]))).toBeNull();
    // A frame inside a larger buffer keeps its own offset.
    const inside = new Uint8Array([9, 9, ...encodeFrame(7, FrameKind.Resize, new Uint8Array([100, 0, 30, 1]))]).subarray(2);
    expect(frameGrid(decodeFrame(inside)!)).toEqual({ cols: 100, rows: 286 });
    expect(frameGrid(decodeFrame(encodeFrame(7, FrameKind.Data, new Uint8Array([1, 0, 2, 0])))!)).toBeNull();
  });

  it('names terminals', () => {
    expect(displayName({ address: 't1', name: 'build', title: 'x' })).toBe('build');
    expect(displayName({ address: 't1', title: 'vim a.txt' })).toBe('vim a.txt');
    expect(displayName({ address: 't1', foreground: { name: 'zsh' } })).toBe('zsh');
    expect(displayName({ address: 't1', argv: ['/bin/bash', '-l'] })).toBe('bash');
    expect(displayName({ address: 't1' })).toBe('t1');
    expect(statusOf({ address: 't1', status: { state: 'working' } })).toBe('working');
    expect(statusOf({ address: 't1', status: null })).toBeUndefined();
    expect(directoryOf({ address: 't1', cwd: '/a', foreground: { cwd: '/b' } })).toBe('/b');
    expect(directoryOf({ address: 't1', cwd: '/a' })).toBe('/a');
  });
});

describe('terminal store', () => {
  it('applies snapshots and events', () => {
    const store = new TerminalStore();
    expect(store.apply({ t: 'pong' })).toBe(false);
    store.apply({ t: 'backend', m: 'x', state: 'ready', code: '', version: '0.1.22' });
    expect(store.backends.get('x')).toEqual({ phase: 'ready', code: '', version: '0.1.22' });
    store.apply({
      t: 'snapshot',
      m: 'x',
      terminals: [
        { address: 't2', state: 'live', created_ms: 20, pid: 5, foreground: { name: 'zsh' } },
        { address: 't1', state: 'live', created_ms: 10, future_field: 7 },
      ],
    });
    expect(store.terminals('x').map((t) => t.address)).toEqual(['t1', 't2']);
    const event = (type: string, terminal: string, data: unknown) => store.apply({ t: 'event', m: 'x', type, terminal, data });
    event('status', 't1', { status: { state: 'working' }, records: {}, reported: true });
    expect(statusOf(store.terminal('x', 't1')!)).toBe('working');
    event('status', 't1', { status: null, records: {}, reported: true });
    expect(statusOf(store.terminal('x', 't1')!)).toBeUndefined();
    expect(store.terminal('x', 't1')!.future_field).toBe(7);
    event('title', 't1', { title: 'make' });
    event('size', 't1', { cols: 120, rows: 40 });
    expect(store.terminal('x', 't1')).toMatchObject({ title: 'make', cols: 120 });
    event('foreground', 't1', { pid: 9, name: 'vim', argv: ['vim'], cwd: '/' });
    expect(displayName({ ...store.terminal('x', 't1')!, title: '' })).toBe('vim');
    event('foreground', 't1', null);
    expect(store.terminal('x', 't1')!.foreground).toBeUndefined();
    event('finished', 't2', { reason: 'exited', exit_code: 0 });
    expect(store.terminal('x', 't2')).toMatchObject({ state: 'finished', reason: 'exited' });
    expect(store.terminal('x', 't2')!.foreground).toBeUndefined();
    event('created', 't3', { address: 't3', state: 'live', created_ms: 30 });
    event('labels', 't3', { labels: { app: 'x' } });
    expect(store.terminal('x', 't3')!.labels).toEqual({ app: 'x' });
    expect(event('removed', 't2', {})).toBe(true);
    expect(store.terminals('x').map((t) => t.address)).toEqual(['t1', 't3']);
    expect(event('title', 't9', { title: 'x' })).toBe(false);
    store.apply({ t: 'backend', m: 'x', state: 'error', code: 'disconnected', version: '' });
    expect(store.terminals('x')).toEqual([]);
  });
});

/** A socket the test drives: what the client sent, and messages from the hub. */
class FakeSocket implements Socket {
  binaryType = '';
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  sent: Array<Record<string, unknown> | Uint8Array> = [];
  send(data: string | Uint8Array) {
    this.sent.push(typeof data === 'string' ? JSON.parse(data) : data);
  }
  close() {
    this.onclose?.();
  }
  text(msg: unknown) {
    this.onmessage?.({ data: JSON.stringify(msg) });
  }
  frame(stream: number, kind: number, payload: string | number[]) {
    const bytes = typeof payload === 'string' ? new TextEncoder().encode(payload) : new Uint8Array(payload);
    this.onmessage?.({ data: encodeFrame(stream, kind, bytes).buffer });
  }
}

function terminalConnection() {
  const sockets: FakeSocket[] = [];
  const conn = new TermConnection(() => {
    const socket = new FakeSocket();
    sockets.push(socket);
    return socket;
  });
  return { conn, sockets };
}

describe('terminal connection', () => {
  it("tells the hub, on each connection, that the page shows the files its terminals' command asks for", () => {
    vi.useFakeTimers();
    const { conn, sockets } = terminalConnection();
    const messages: unknown[] = [];
    conn.onMessage = (m) => messages.push(m);
    conn.subscribe('x');
    conn.start();
    sockets[0].onopen!();
    expect(sockets[0].sent).toEqual([{ t: 'sub', m: 'x' }]);
    conn.acceptOpens();
    conn.acceptOpens();
    expect(sockets[0].sent).toEqual([{ t: 'sub', m: 'x' }, { t: 'opens' }]);
    const open = { t: 'open', m: 'x', terminal: 't1', files: [{ path: '/a' }] };
    sockets[0].text(open);
    expect(messages).toEqual([open]);
    sockets[0].close();
    vi.advanceTimersByTime(10_000);
    sockets[1].onopen!();
    sockets[1].onopen!();
    sockets[0].text(open);
    sockets[0].close();
    expect(messages).toEqual([open]);
    expect(conn.connected).toBe(true);
    expect(sockets[1].sent).toEqual([{ t: 'opens' }, { t: 'sub', m: 'x' }]);
    conn.close();
    vi.useRealTimers();
  });

  it("reads the hub's open messages, and nothing of another form", () => {
    const files = [
      { path: '/srv/a.go', line: 3, col: 9 },
      { path: '/srv', dir: true },
      { path: '/b', col: 2 },
      { path: '/c', line: 0 },
    ];
    expect(parseOpen({ t: 'open', m: 'x', terminal: 't1', files })).toEqual({
      m: 'x',
      terminal: 't1',
      files: [{ path: '/srv/a.go', line: 3, col: 9 }, { path: '/srv', dir: true }, { path: '/b' }, { path: '/c' }],
    });
    for (const bad of [
      { t: 'event', m: 'x', terminal: 't1', files },
      { t: 'open', terminal: 't1', files },
      { t: 'open', m: 'x', files },
      { t: 'open', m: 'x', terminal: 't1', files: [] },
      { t: 'open', m: 'x', terminal: 't1', files: Array.from({ length: 17 }, () => ({ path: '/a' })) },
      { t: 'open', m: 'x', terminal: 't1', files: [{ path: 'a' }] },
      { t: 'open', m: 'x', terminal: 'x/t1', files },
      { t: 'open', m: 'x', terminal: 't1', files: [{ path: '/a/../b' }] },
      { t: 'open', m: 'x', terminal: 't1', files: ['/a'] },
    ])
      expect(parseOpen(bad)).toBeNull();
  });

  it('tells the hub the display a viewer answers programs with, but not for an observer', async () => {
    const socket = new FakeSocket();
    const conn = new TermConnection(() => socket);
    conn.start();
    socket.onopen!();
    const handler: StreamHandler = { output: () => {}, resized: () => {}, closed: () => {} };
    const display = { fg: '#1f1f1f', bg: '#fafafa', cursor: '#333333', cell: [16, 34] as [number, number] };
    const viewer = conn.attach({ machine: 'x', terminal: 't1', cols: 80, rows: 24, display }, handler);
    expect(socket.sent.at(-1)).toMatchObject({ t: 'attach', terminal: 't1', display });
    socket.text({ t: 'attached', rid: 1, s: 7 });
    const s = await viewer;
    conn.facts(s, { ...display, bg: '#000000' });
    expect(socket.sent.at(-1)).toEqual({ t: 'facts', s: 7, display: { ...display, bg: '#000000' } });
    void conn.attach({ machine: 'x', terminal: 't2', cols: 80, rows: 24, observe: true, display }, handler).catch(() => {});
    expect(socket.sent.at(-1)).not.toHaveProperty('display');
    conn.close();
  });

  it('subscribes, calls, attaches and moves bytes', async () => {
    const { conn, sockets } = terminalConnection();
    const messages: unknown[] = [];
    const ups: boolean[] = [];
    conn.onMessage = (m) => messages.push(m);
    conn.onConnection = (up) => ups.push(up);
    conn.subscribe('x');
    await expect(conn.call('x', 'terminal.list')).rejects.toMatchObject({ kind: 'unavailable' });
    conn.start();
    const s = sockets[0];
    expect(s.binaryType).toBe('arraybuffer');
    s.onopen!();
    expect(s.sent).toEqual([{ t: 'sub', m: 'x' }]);
    conn.subscribe('x'); // once
    conn.subscribe('y');
    expect(s.sent.slice(1)).toEqual([{ t: 'sub', m: 'y' }]);
    s.text({ t: 'snapshot', m: 'x', terminals: [] });
    expect(messages).toEqual([{ t: 'snapshot', m: 'x', terminals: [] }]);

    const listed = conn.call('x', 'terminal.list', { all: true });
    expect(s.sent[2]).toEqual({ t: 'call', rid: 1, m: 'x', method: 'terminal.list', params: { all: true } });
    s.text({ t: 'res', rid: 1, result: { terminals: [] } });
    await expect(listed).resolves.toEqual({ terminals: [] });
    const killed = conn.call('x', 'terminal.kill', { terminal: 't9' });
    s.text({ t: 'res', rid: 2, error: { kind: 'not_found', message: 'no terminal t9' } });
    await expect(killed).rejects.toBeInstanceOf(TermError);
    await expect(killed).rejects.toMatchObject({ kind: 'not_found' });

    const events: string[] = [];
    const handler: StreamHandler = {
      output: (d) => events.push('out:' + new TextDecoder().decode(d)),
      resized: (c, r) => events.push(`size:${c}x${r}`),
      closed: (reason, code) => events.push(`closed:${reason}:${code}`),
    };
    const attached = conn.attach({ machine: 'x', terminal: 't1', cols: 80, rows: 24, history: 100 }, handler);
    expect(s.sent[4]).toEqual({ t: 'attach', rid: 3, m: 'x', terminal: 't1', cols: 80, rows: 24, history: 100, observe: false });
    // The reply and the stream's first frames arrive together.
    s.text({ t: 'attached', rid: 3, s: 5 });
    s.frame(5, FrameKind.Resize, [100, 0, 30, 0]);
    s.frame(5, FrameKind.Data, 'paint');
    s.frame(9, FrameKind.Data, 'for a stream nobody has');
    expect(await attached).toBe(5);
    expect(events).toEqual(['size:100x30', 'out:paint']);

    conn.write(5, new TextEncoder().encode('ls\r'));
    conn.write(5, new Uint8Array([27]), true);
    conn.ack(5, 5);
    conn.ack(5, 0);
    conn.resize(5, 120, 40);
    conn.focus(5, true);
    conn.write(6, new Uint8Array([1])); // not a stream of ours
    expect(s.sent.slice(5)).toEqual([
      encodeFrame(5, FrameKind.Data, new TextEncoder().encode('ls\r')),
      encodeFrame(5, FrameKind.Automatic, new Uint8Array([27])),
      new Uint8Array([5, 0, 0, 0, 1, 5, 0, 0, 0]),
      { t: 'resize', s: 5, cols: 120, rows: 40 },
      { t: 'focus', s: 5, focused: true },
    ]);
    s.text({ t: 'closed', s: 5, reason: 'exited', exit_code: 3 });
    expect(events[2]).toBe('closed:exited:3');
    conn.write(5, new Uint8Array([1]));
    expect(s.sent.length).toBe(10);

    // The connection goes: calls and streams end, and it comes back subscribed.
    const again = conn.attach({ machine: 'x', terminal: 't1', cols: 80, rows: 24 }, handler);
    s.text({ t: 'attached', rid: 4, s: 6 });
    await again;
    const pending = conn.call('x', 'terminal.list');
    // The wait before connecting again passes on a fake clock.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.5);
    s.onclose!();
    await expect(pending).rejects.toMatchObject({ kind: 'unavailable' });
    expect(events[3]).toBe('closed:disconnected:undefined');
    expect(ups).toEqual([true, false]);
    expect(conn.connected).toBe(false);
    vi.advanceTimersByTime(499);
    expect(sockets.length).toBe(1);
    vi.advanceTimersByTime(1);
    random.mockRestore();
    expect(sockets.length).toBe(2);
    sockets[1].onopen!();
    expect(sockets[1].sent).toEqual([
      { t: 'sub', m: 'x' },
      { t: 'sub', m: 'y' },
    ]);
    conn.detach(6); // gone with the old connection: nothing is sent
    conn.unsubscribe('y');
    expect(sockets[1].sent[2]).toEqual({ t: 'unsub', m: 'y' });
    conn.close();
    vi.advanceTimersByTime(10_000);
    vi.useRealTimers();
    expect(sockets.length).toBe(2);
  });

  it('never exceeds MAX_CONCURRENT_ATTACHES when new attaches interleave with dequeued microtasks', async () => {
    const { conn, sockets } = terminalConnection();
    conn.start();
    const socket = sockets[0];
    socket.onopen!();
    const handler: StreamHandler = { output: () => {}, resized: () => {}, closed: () => {} };
    const sentAttaches = (s: FakeSocket) =>
      s.sent.filter((m): m is Record<string, unknown> => !(m instanceof Uint8Array) && m.t === 'attach');

    const promises = Array.from({ length: 12 }, (_, i) => conn.attach({ machine: 'x', terminal: `t${i}`, cols: 80, rows: 24 }, handler));
    expect(sentAttaches(socket)).toHaveLength(MAX_CONCURRENT_ATTACHES);

    // Complete 4 in-flight attaches and synchronously fire 4 new attaches BEFORE
    // dequeued waiters resume their microtasks.
    let replied = 0;
    for (let i = 0; i < 4; i++) {
      const msg = sentAttaches(socket)[replied++];
      socket.text({ t: 'attached', rid: msg.rid, s: replied });
    }
    await Promise.resolve(); // The next four slots are reserved, but their callers have not resumed.
    for (let i = 12; i < 20; i++) {
      promises.push(conn.attach({ machine: 'x', terminal: `t${i}`, cols: 80, rows: 24 }, handler));
    }
    await Promise.resolve();
    await Promise.resolve();
    expect(sentAttaches(socket).length - replied).toBeLessThanOrEqual(MAX_CONCURRENT_ATTACHES);

    // Drain remaining attaches verifying in-flight never exceeds the cap.
    while (replied < promises.length) {
      const batch = sentAttaches(socket).slice(replied);
      expect(batch.length).toBeGreaterThan(0);
      expect(batch.length).toBeLessThanOrEqual(MAX_CONCURRENT_ATTACHES);
      for (const msg of batch) {
        replied++;
        socket.text({ t: 'attached', rid: msg.rid, s: replied });
      }
      await Promise.resolve();
      await Promise.resolve();
    }
    expect(await Promise.all(promises)).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));

    // If a socket drops right after transferring a slot to a waiter and reconnects
    // before the waiter resumes, the stale waiter must reject cleanly without corrupting the new socket.
    const burst = Array.from({ length: MAX_CONCURRENT_ATTACHES + 1 }, (_, i) =>
      conn.attach({ machine: 'x', terminal: `drop${i}`, cols: 80, rows: 24 }, handler).catch((e: unknown) => e),
    );
    const firstMsg = sentAttaches(socket)[replied];
    socket.text({ t: 'attached', rid: firstMsg.rid, s: 99 }); // transfers slot to waiter #9
    await Promise.resolve();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    socket.onclose!();
    vi.advanceTimersByTime(10_000);
    vi.useRealTimers();
    sockets[1].onopen!();
    const results = await Promise.all(burst);
    expect(results[0]).toBe(99);
    expect(results[MAX_CONCURRENT_ATTACHES]).toBeInstanceOf(TermError);
    expect(sentAttaches(sockets[1])).toHaveLength(0);
    conn.close();
  });

  it('opts into setBinaryViewMode(true) when available and decodes zero-slice Uint8Array subviews', async () => {
    const viewModes: boolean[] = [];
    const socket = Object.assign(new FakeSocket(), {
      setBinaryViewMode(enabled: boolean) {
        viewModes.push(enabled);
      },
    });
    const conn = new TermConnection(() => socket);
    conn.start();
    socket.onopen!();
    expect(socket.binaryType).toBe('arraybuffer');
    expect(viewModes).toEqual([true]);

    const got: Uint8Array[] = [];
    const attached = conn.attach({ machine: 'x', terminal: 't1', cols: 80, rows: 24 }, { output: (d) => got.push(d), closed: () => {} });
    const req = socket.sent[0] as { rid: number };
    socket.text({ t: 'attached', rid: req.rid, s: 7 });
    await attached;

    // Deliver a Uint8Array subview backed by a larger batch slab (simulating PortSocket raw batch).
    const slab = new Uint8Array(4096);
    const frame = encodeFrame(7, FrameKind.Data, new TextEncoder().encode('hello-view'));
    slab.set(frame, 128);
    const subview = slab.subarray(128, 128 + frame.byteLength);
    socket.onmessage!({ data: subview });

    expect(got).toHaveLength(1);
    expect(new TextDecoder().decode(got[0]!)).toBe('hello-view');
    expect(got[0]!.buffer).toBe(slab.buffer);
    conn.close();
  });
});
