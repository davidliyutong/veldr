// A board's live session (live.ts): one window draws, the others follow in
// the hub's order, strokes are acknowledged only once stored, the lock
// moves by claim, by take-over with a hand-over and its deadline, and ends
// when its window lets go, closes or the board goes; a window back after a
// reconnect carries on only if the board did not change.
import { describe, expect, jest, test } from 'bun:test';
import { setImmediate as delivered } from 'node:timers/promises';
import { join } from 'node:path';
import type { Channel } from '../../../../backend/kernel/channel.ts';
import { discard } from '../../../../backend/shared/lib/log.ts';
import { running, testHub, waitFor } from '../../../../backend/kernel/testing.ts';
import { tempDir } from '../../../../backend/shared/testdata/tempdir.ts';
import type { LiveEvent, LivePosition } from '../../shared/contract.ts';
import { whiteboardPlugin, type WhiteboardOptions } from '../index.ts';
import { LiveScene } from '../scene.ts';
import { MemoryWhiteboardStore } from '../store.ts';
import { WorkerWhiteboardStore } from '../store-worker.ts';
import type { SaveBoardInput, SaveBoardResult, WhiteboardPersistence, WhiteboardRecord } from '../types.ts';

const SWITCH = 'plugins.whiteboard.enabled';

/** A store whose scene writes wait until let() is called. */
class HeldStore extends MemoryWhiteboardStore {
  held = false;
  readonly saves: SaveBoardInput[] = [];
  #waiting: Array<() => void> = [];

  override async save(id: string, input: SaveBoardInput): Promise<SaveBoardResult> {
    this.saves.push(structuredClone(input));
    if (this.held) await new Promise<void>((r) => this.#waiting.push(r));
    return super.save(id, input);
  }

  let(): void {
    this.held = false;
    for (const r of this.#waiting.splice(0)) r();
  }
}

type Event = LiveEvent | { t: 'changed'; kind: string; boardId: string; version?: number };

function harness(o: Partial<WhiteboardOptions> & { store?: WhiteboardPersistence } = {}) {
  const store = o.store ?? new MemoryWhiteboardStore();
  const h = testHub({
    catalog: [whiteboardPlugin({ writeIntervalMs: 0, handoverMs: 40, retryMs: [5], ...o, store })],
    settings: { [SWITCH]: true },
  });
  /** A window's /ws page: the desktop app's own by default, else a paired device's. */
  const page = (device?: string, window = `w${Math.random().toString(36).slice(2)}`) => {
    const events: Event[] = [];
    const ch: Channel = {
      send: (d) => {
        const m = JSON.parse(String(d));
        if (m.t === 'plugin' && m.plugin === 'whiteboard') events.push(m.data);
      },
      buffered: 0,
      close() {},
    };
    const handlers = h.hub.pages.connect(ch, device ? { client: 'remote', who: {}, deviceId: device } : { client: 'desktop', who: {} });
    // The in-memory transport delivers a batch and its replies as microtasks.
    // Await only the last message of a burst before observing the replies.
    const send = (msg: Record<string, unknown>) => {
      handlers.message(JSON.stringify(msg));
      return delivered();
    };
    const of = <T extends Event['t']>(t: T) => events.filter((e): e is Extract<Event, { t: T }> => e.t === t);
    return {
      window,
      events,
      of,
      last: <T extends Event['t']>(t: T) => of(t).at(-1),
      open: (board: string) => send({ t: 'whiteboard.open', board, window }),
      close: (board: string) => send({ t: 'whiteboard.close', board }),
      claim: (board: string, at: LivePosition, version?: number) =>
        send({ t: 'whiteboard.claim', board, at, ...(version !== undefined ? { version } : {}) }),
      take: (board: string) => send({ t: 'whiteboard.take', board }),
      release: (board: string) => send({ t: 'whiteboard.release', board }),
      stroke: (board: string, n: number, elements: unknown[], appState?: Record<string, unknown>) =>
        send({ t: 'whiteboard.stroke', board, n, elements, ...(appState ? { appState } : {}) }),
      disconnect: () => {
        handlers.close?.(1000, '');
        return delivered();
      },
      /** The board's place when the page joined. */
      joined: () => of('joined').at(-1)!,
    };
  };
  const board = async (elements: unknown[] = []) => {
    await h.hub.ready;
    const made = await (store as MemoryWhiteboardStore).create({ title: 'Live', data: { elements, appState: {}, files: {} } });
    if (!made.ok) throw Error('create failed');
    return made.board;
  };
  const read = async (id: string) =>
    (await (await h.request('GET', `/api/p/whiteboard/boards/${id}`)).json()) as WhiteboardRecord & { live?: LivePosition };
  return { ...h, store, page, board, read };
}

const el = (id: string, version = 1, more: Record<string, unknown> = {}) => ({ id, type: 'rectangle', version, ...more });

describe('one window draws, the others follow', () => {
  test('a claim of the free board is granted; strokes reach the other windows in order and are acknowledged only once stored', async () => {
    const store = new HeldStore();
    const h = harness({ store });
    const b = await h.board();
    const a = h.page('laptop');
    const v = h.page('tablet');
    a.open(b.id);
    v.open(b.id);
    await waitFor('both joined', () => !!a.of('joined').length && !!v.of('joined').length);
    const at = a.joined().at;
    expect(a.joined()).toMatchObject({ board: b.id, at: { seq: 0 }, version: 1, by: { kind: 'nobody' } });

    store.held = true;
    await a.claim(b.id, at);
    expect(a.last('claim')).toEqual({ t: 'claim', board: b.id, granted: true, seq: 0 });
    expect(v.last('drawing')).toEqual({ t: 'drawing', board: b.id, by: { kind: 'elsewhere', device: 'laptop' }, seq: 0 });
    a.stroke(b.id, 1, [el('r1')]);
    await a.stroke(b.id, 2, [el('r1', 2, { x: 5 }), el('r2')], { gridModeEnabled: true, theme: 'dark' });
    expect(v.of('stroke')).toEqual([
      { t: 'stroke', board: b.id, seq: 1, elements: [el('r1')] },
      // The settings a board keeps, and nothing else of appState.
      { t: 'stroke', board: b.id, seq: 2, elements: [el('r1', 2, { x: 5 }), el('r2')], appState: { gridModeEnabled: true } },
    ]);

    // Written, not yet stored: nothing acknowledged.
    await waitFor('the write', () => store.saves.length > 0);
    expect(a.of('saved')).toEqual([]);
    // What the session holds is what a window reads, with its place in it.
    const live = await h.read(b.id);
    expect(live).toMatchObject({
      version: 1,
      live: { session: at.session, seq: 2 },
      data: { elements: [el('r1', 2, { x: 5 }), el('r2')] },
    });

    store.let();
    await waitFor('the acknowledgement', () => a.of('saved').at(-1)?.n === 2);
    const stored = (await store.get(b.id))!;
    expect(a.last('saved')).toEqual({ t: 'saved', board: b.id, n: 2, version: stored.version });
    expect(stored.data).toMatchObject({ elements: [el('r1', 2, { x: 5 }), el('r2')], appState: { gridModeEnabled: true } });
    expect(v.of('saved')).toEqual([]);
    expect(h.audit.records()).toContainEqual(expect.objectContaining({ event: 'whiteboard.draw', boardId: b.id }));
  });

  test('a window of the same device takes over by drawing, once the drawing window sent what it has and let go; another device does not, and a stale claim of a free board is refused', async () => {
    const h = harness();
    const b = await h.board();
    const one = h.page();
    const two = h.page();
    const other = h.page('phone-like');
    for (const p of [one, two, other]) p.open(b.id);
    await waitFor('joined', () => [one, two, other].every((p) => p.of('joined').length));
    const at = one.joined().at;
    one.claim(b.id, at);
    await one.stroke(b.id, 1, [el('a')]);
    expect(two.last('drawing')?.by).toEqual({ kind: 'here' });

    // Window two draws: window one is asked to let go, nobody is asked, and
    // what window one still sends (the last keys typed) counts and reaches
    // window two before the lock does.
    await two.claim(b.id, at);
    expect(one.last('release')).toEqual({ t: 'release', board: b.id });
    expect(two.of('claim')).toEqual([]);
    await one.stroke(b.id, 2, [el('typed')]);
    expect(two.last('stroke')).toMatchObject({ seq: 2, elements: [el('typed')] });
    await one.release(b.id);
    expect(two.last('claim')).toMatchObject({ granted: true, seq: 2 });
    expect(one.last('drawing')).toEqual({ t: 'drawing', board: b.id, by: { kind: 'here' }, seq: 2 });
    // What window one sends now is refused.
    await one.stroke(b.id, 3, [el('late')]);
    expect(one.last('refused')).toEqual({ t: 'refused', board: b.id, n: 3, code: 'not_drawing' });
    // Another device does not take over by drawing.
    await other.claim(b.id, { session: at.session, seq: 2 });
    expect(other.last('claim')).toEqual({ t: 'claim', board: b.id, granted: false });

    // A window that does not let go loses the lock at the deadline.
    jest.useFakeTimers();
    try {
      await one.claim(b.id, { session: at.session, seq: 2 });
      expect(two.last('release')).toEqual({ t: 'release', board: b.id });
      jest.advanceTimersByTime(40);
      await delivered();
      expect(one.last('claim')).toMatchObject({ granted: true, seq: 2 });
    } finally {
      jest.useRealTimers();
    }
    // Nobody draws: a claim from before the last stroke is refused.
    one.release(b.id);
    await other.claim(b.id, at);
    expect(other.last('claim')).toEqual({ t: 'claim', board: b.id, granted: false });
    expect((await h.read(b.id)).data.elements).toEqual([el('a'), el('typed')]);
  });

  test('another device takes over: the drawing window sends what it has and lets go, or loses the lock at the deadline', async () => {
    const h = harness({ writeIntervalMs: 60_000 });
    const b = await h.board();
    const a = h.page('a');
    const bb = h.page('b');
    a.open(b.id);
    bb.open(b.id);
    await waitFor('joined', () => !!a.of('joined').length && !!bb.of('joined').length);
    a.claim(b.id, a.joined().at);
    a.stroke(b.id, 1, [el('one')]);

    await bb.take(b.id);
    expect(a.last('release')).toEqual({ t: 'release', board: b.id });
    // Until it lets go, its last strokes still count.
    await a.stroke(b.id, 2, [el('last')]);
    expect(bb.last('stroke')).toMatchObject({ seq: 2, elements: [el('last')] });
    await a.release(b.id);
    expect(bb.last('claim')).toMatchObject({ granted: true, seq: 2 });
    expect(a.last('drawing')).toEqual({ t: 'drawing', board: b.id, by: { kind: 'elsewhere', device: 'b' }, seq: 2 });
    // Letting go writes at once, though writes are a minute apart.
    await waitFor('stored on letting go', () => a.of('saved').some((s) => s.n === 2));

    // A window that does not answer loses the lock at the deadline.
    await bb.stroke(b.id, 1, [el('b1')]);
    const claims = a.of('claim').length;
    const drawings = bb.of('drawing').length;
    jest.useFakeTimers();
    try {
      await a.take(b.id);
      expect(bb.last('release')).toBeDefined();
      jest.advanceTimersByTime(39);
      await delivered();
      expect(a.of('claim').length).toBe(claims);
      jest.advanceTimersByTime(1);
      await delivered();
    } finally {
      jest.useRealTimers();
    }
    expect(a.last('claim')).toMatchObject({ granted: true, seq: 3 });
    expect(bb.of('drawing').length).toBe(drawings + 1);
    expect(bb.last('drawing')?.by).toEqual({ kind: 'elsewhere', device: 'a' });
    await bb.stroke(b.id, 2, [el('too-late')]);
    expect(bb.last('refused')).toMatchObject({ n: 2, code: 'not_drawing' });
    expect((await h.read(b.id)).data.elements).toEqual([el('one'), el('last'), el('b1')]);
  });

  test('the drawing window lets go when it no longer shows the board and when its page closes; the last to leave ends the session after a final write', async () => {
    const store = new HeldStore();
    const h = harness({ store, writeIntervalMs: 60_000 });
    const b = await h.board();
    const a = h.page('a');
    const v = h.page('v');
    a.open(b.id);
    v.open(b.id);
    await waitFor('joined', () => !!a.of('joined').length && !!v.of('joined').length);
    a.claim(b.id, a.joined().at);
    a.stroke(b.id, 1, [el('x')]);
    await a.close(b.id);
    expect(v.last('drawing')?.by).toEqual({ kind: 'nobody' });
    // Its strokes are written at once and acknowledged though it left.
    await waitFor('acknowledged after leaving', () => a.of('saved').some((s) => s.n === 1));

    await v.claim(b.id, { session: a.joined().at.session, seq: 1 });
    expect(v.last('claim')).toMatchObject({ granted: true });
    const w = h.page('w');
    w.open(b.id);
    await waitFor('joined', () => !!w.of('joined').length);
    expect(w.joined().by).toEqual({ kind: 'elsewhere', device: 'v' });
    v.stroke(b.id, 1, [el('y')]);
    store.held = true;
    await v.disconnect();
    expect(w.last('drawing')?.by).toEqual({ kind: 'nobody' });

    // The last window leaves: its stroke is stored before the session ends.
    w.disconnect();
    await waitFor('the final write', () => store.saves.length === 2);
    expect((await h.read(b.id)).live).toBeDefined();
    store.let();
    await waitFor('ended', async () => (await h.read(b.id)).live === undefined);
    expect((await store.get(b.id))!.data.elements).toEqual([el('x'), el('y')]);
  });
});

describe('limits and endings', () => {
  test('a stroke or an image that would take the scene past the limit is refused and changes nothing', async () => {
    const h = harness({ maxPayloadBytes: 600 });
    const b = await h.board();
    const a = h.page();
    a.open(b.id);
    await waitFor('joined', () => !!a.of('joined').length);
    a.claim(b.id, a.joined().at);
    a.stroke(b.id, 1, [el('small')]);
    await a.stroke(b.id, 2, [el('big', 1, { text: 'x'.repeat(600) })]);
    expect(a.last('refused')).toEqual({ t: 'refused', board: b.id, n: 2, code: 'payload_too_large' });
    expect((await h.read(b.id)).live?.seq).toBe(1);

    const file = { id: 'img1', mimeType: 'image/png', dataURL: 'data:image/png;base64,' + 'A'.repeat(700), created: 1 };
    const put = await h.request('PUT', `/api/p/whiteboard/boards/${b.id}/files/img1`, { body: JSON.stringify(file) });
    expect(put.status).toBe(413);
    expect(await put.json()).toMatchObject({ error: 'payload_too_large' });
    expect((await h.request('GET', `/api/p/whiteboard/boards/${b.id}/files/img1`)).status).toBe(404);
  });

  test('images go apart from strokes and are stored with the elements that reference them', async () => {
    const h = harness();
    const b = await h.board();
    const file = { id: 'img1', mimeType: 'image/png', dataURL: 'data:image/png;base64,AAAA', created: 1 };
    // Only an open board takes images.
    const closed = await h.request('PUT', `/api/p/whiteboard/boards/${b.id}/files/img1`, { body: JSON.stringify(file) });
    expect(closed.status).toBe(409);
    expect(await closed.json()).toMatchObject({ error: 'not_open' });
    const a = h.page();
    a.open(b.id);
    await waitFor('joined', () => !!a.of('joined').length);
    expect((await h.request('PUT', `/api/p/whiteboard/boards/${b.id}/files/img1`, { body: JSON.stringify(file) })).status).toBe(200);
    expect(await (await h.request('GET', `/api/p/whiteboard/boards/${b.id}/files/img1`)).json()).toEqual(file);
    a.claim(b.id, a.joined().at);
    a.stroke(b.id, 1, [el('pic', 1, { type: 'image', fileId: 'img1' })]);
    await waitFor('stored', () => a.of('saved').length > 0);
    expect((await h.store.get(b.id))!.data.files).toEqual({ img1: file });
    expect(new LiveScene((await h.store.get(b.id))!.data, 1 << 20).file('img1')).toEqual(file);
  });

  test('a window opening the board again while it draws stays the window drawing, so closing it lets go', async () => {
    const h = harness();
    const b = await h.board();
    const a = h.page('laptop');
    const other = h.page('phone');
    a.open(b.id);
    other.open(b.id);
    await waitFor('joined', () => !!a.of('joined').length && !!other.of('joined').length);
    a.claim(b.id, a.joined().at);
    // A refused stroke or image has the window read the board again.
    a.open(b.id);
    await waitFor('joined again', () => a.of('joined').length === 2);
    expect(a.joined().by).toEqual({ kind: 'you' });
    await a.close(b.id);
    expect(other.last('drawing')?.by).toEqual({ kind: 'nobody' });
    await other.claim(b.id, other.joined().at);
    expect(other.last('claim')).toMatchObject({ granted: true });
  });

  test('an image keeps the content it was first given, and no id reads anything but an image', async () => {
    const h = harness();
    const b = await h.board();
    const a = h.page();
    a.open(b.id);
    await waitFor('joined', () => !!a.of('joined').length);
    const put = (file: Record<string, unknown>) =>
      h.request('PUT', `/api/p/whiteboard/boards/${b.id}/files/${String(file.id)}`, { body: JSON.stringify(file) });
    const get = (id: string) => h.request('GET', `/api/p/whiteboard/boards/${b.id}/files/${id}`);
    const first = { id: 'img1', mimeType: 'image/png', dataURL: 'data:image/png;base64,AAAA', created: 1 };
    // Excalidraw names an image by its content: the same id is the same image.
    expect((await put(first)).status).toBe(200);
    expect((await put({ ...first, dataURL: 'data:image/png;base64,BBBB' })).status).toBe(200);
    expect(await (await get('img1')).json()).toEqual(first);

    // Names of an object's own machinery are no images of a board, open or not.
    expect((await get('__proto__')).status).toBe(404);
    a.claim(b.id, a.joined().at);
    a.stroke(b.id, 1, [el('pic', 1, { type: 'image', fileId: 'img1' })]);
    await waitFor('stored', () => a.of('saved').length > 0);
    a.close(b.id);
    await waitFor('ended', async () => (await h.read(b.id)).live === undefined);
    expect(await (await get('img1')).json()).toEqual(first);
    for (const id of ['__proto__', 'constructor', 'toString']) expect((await get(id)).status).toBe(404);
  });

  test('deleting a live board ends its session: its windows are told, unstored strokes go, nothing more is applied', async () => {
    const store = new HeldStore();
    const h = harness({ store, writeIntervalMs: 60_000 });
    const b = await h.board();
    const a = h.page();
    const v = h.page('v');
    a.open(b.id);
    v.open(b.id);
    await waitFor('joined', () => !!a.of('joined').length && !!v.of('joined').length);
    a.claim(b.id, a.joined().at);
    await a.stroke(b.id, 1, [el('doomed')]);
    expect((await h.request('DELETE', `/api/p/whiteboard/boards/${b.id}`)).status).toBe(200);
    expect(a.last('gone')).toEqual({ t: 'gone', board: b.id });
    expect(v.last('gone')).toEqual({ t: 'gone', board: b.id });
    await a.stroke(b.id, 2, [el('after')]);
    expect(a.last('refused')).toMatchObject({ n: 2, code: 'not_drawing' });
    expect(store.saves).toEqual([]);
    // Opening it again finds no board.
    const late = h.page();
    late.open(b.id);
    await waitFor('told', () => late.of('gone').length > 0);
    expect((await h.request('GET', `/api/p/whiteboard/boards/${b.id}`)).status).toBe(404);
  });

  test('turning the plugin off flushes without late replies and only refuses opens while off', async () => {
    const h = harness({ writeIntervalMs: 60_000 });
    const b = await h.board();
    const a = h.page();
    a.open(b.id);
    await waitFor('joined', () => !!a.of('joined').length);
    a.claim(b.id, a.joined().at);
    a.stroke(b.id, 1, [el('kept')]);
    await h.setSetting(SWITCH, false);
    expect(a.of('saved')).toHaveLength(0);
    expect((await h.store.get(b.id))!.data.elements).toEqual([el('kept')]);
    a.stroke(b.id, 2, [el('ignored')]);
    a.open(b.id);
    expect(a.of('unavailable')).toEqual([{ t: 'unavailable', board: b.id, code: 'plugin_disabled', transient: false }]);
    await h.setSetting(SWITCH, true);
    const previous = a.joined().at.session;
    a.open(b.id);
    await waitFor('a new session on the same page', () => a.joined().at.session !== previous);
    expect((await h.read(b.id)).data.elements).toEqual([el('kept')]);
  });

  test('a hub that stops stores what its sessions hold, and the next one serves it', async () => {
    const file = join(tempDir('wb-live-'), 'hub.db');
    const first = new WorkerWhiteboardStore(file, discard);
    const h = harness({ store: first, writeIntervalMs: 60_000 });
    const stop = running(h.hub);
    const made = await first.create({ title: 'Kept' });
    if (!made.ok) throw Error('create failed');
    const a = h.page();
    a.open(made.board.id);
    await waitFor('joined', () => !!a.of('joined').length);
    a.claim(made.board.id, a.joined().at);
    a.stroke(made.board.id, 1, [el('survives')]);
    await stop();

    const second = new WorkerWhiteboardStore(file, discard);
    try {
      const again = harness({ store: second });
      expect((await again.read(made.board.id)).data.elements).toEqual([el('survives')]);
    } finally {
      await second.close();
    }
  });
});

describe('a window back after a reconnect', () => {
  test('carries on with its strokes the hub did not apply when nobody drew since', async () => {
    const h = harness({ writeIntervalMs: 60_000 });
    const b = await h.board();
    const a = h.page('a', 'window-a');
    const v = h.page('v');
    a.open(b.id);
    v.open(b.id);
    await waitFor('joined', () => !!a.of('joined').length && !!v.of('joined').length);
    const at = a.joined().at;
    a.claim(b.id, at);
    a.stroke(b.id, 1, [el('applied')]);
    // Its page closes before stroke 2 arrives: the lock lapses at once.
    await a.disconnect();
    expect(v.last('drawing')?.by).toEqual({ kind: 'nobody' });

    const back = h.page('a', 'window-a');
    back.open(b.id);
    await waitFor('joined', () => !!back.of('joined').length);
    expect(back.joined()).toMatchObject({ at: { session: at.session, seq: 1 }, applied: 1 });
    await back.claim(b.id, at);
    expect(back.last('claim')).toMatchObject({ granted: true, applied: 1 });
    await back.stroke(b.id, 2, [el('resent')]);
    expect(v.last('stroke')).toMatchObject({ seq: 2, elements: [el('resent')] });
  });

  test('is refused once another window drew since, and when the board was stored and opened again by its own last stroke it carries on', async () => {
    const h = harness({ writeIntervalMs: 60_000 });
    const b = await h.board();
    const a = h.page('a', 'window-a');
    const v = h.page('v');
    a.open(b.id);
    v.open(b.id);
    await waitFor('joined', () => !!a.of('joined').length && !!v.of('joined').length);
    const at = a.joined().at;
    a.claim(b.id, at);
    a.stroke(b.id, 1, [el('mine')]);
    a.disconnect();
    v.claim(b.id, { session: at.session, seq: 1 });
    v.stroke(b.id, 1, [el('theirs')]);
    const back = h.page('a', 'window-a');
    back.open(b.id);
    await waitFor('joined', () => !!back.of('joined').length);
    await back.claim(b.id, at);
    expect(back.last('claim')).toEqual({ t: 'claim', board: b.id, granted: false });

    // Alone on another board: its page closes, the session stores its
    // stroke and ends; opened again, the board is still as it left it.
    const solo = await h.board();
    const s = h.page('s', 'window-s');
    s.open(solo.id);
    await waitFor('joined', () => !!s.of('joined').length);
    const soloAt = s.joined().at;
    s.claim(solo.id, soloAt);
    s.stroke(solo.id, 1, [el('stored')]);
    s.disconnect();
    await waitFor('ended', async () => (await h.read(solo.id)).live === undefined);
    const sBack = h.page('s', 'window-s');
    sBack.open(solo.id);
    await waitFor('joined', () => !!sBack.of('joined').length);
    expect(sBack.joined()).toMatchObject({ at: { seq: 0 }, applied: 1, stored: 1 });
    await sBack.claim(solo.id, soloAt);
    expect(sBack.last('claim')).toMatchObject({ granted: true, applied: 1 });
    sBack.stroke(solo.id, 2, [el('next')]);
    await waitFor('applied', async () => (await h.read(solo.id)).live?.seq === 1);
  });
});

describe('a window back after the hub restarted', () => {
  test('carries on with its strokes when nothing was stored since the version it knows, and is refused when something was', async () => {
    const store = new HeldStore();
    const first = harness({ store });
    const b = await first.board();
    const a = first.page('a', 'window-a');
    a.open(b.id);
    await waitFor('joined', () => !!a.of('joined').length);
    const at = a.joined().at;
    a.claim(b.id, at);
    a.stroke(b.id, 1, [el('stored')]);
    await waitFor('stored', () => a.of('saved').length > 0);
    const known = a.last('saved')!.version;
    // Applied, then the hub dies while writing it.
    store.held = true;
    a.stroke(b.id, 2, [el('applied, not stored')]);
    await waitFor('writing', () => store.saves.length === 2);
    store.held = false;

    const second = harness({ store });
    await second.hub.ready;
    const stale = second.page('z', 'window-z');
    stale.open(b.id);
    await waitFor('joined', () => !!stale.of('joined').length);
    await stale.claim(b.id, at, known - 1);
    expect(stale.last('claim')).toEqual({ t: 'claim', board: b.id, granted: false });
    const back = second.page('a', 'window-a');
    back.open(b.id);
    await waitFor('joined', () => !!back.of('joined').length);
    expect(back.joined()).toEqual({
      t: 'joined',
      board: b.id,
      at: { session: expect.any(String), seq: 0 },
      version: known,
      by: { kind: 'nobody' },
    });
    await back.claim(b.id, at, known);
    expect(back.last('claim')).toEqual({ t: 'claim', board: b.id, granted: true, seq: 0 });
    back.stroke(b.id, 3, [el('applied, not stored')]);
    await waitFor('stored again', () => back.of('saved').length > 0);
    expect((await store.get(b.id))!.data.elements).toEqual([el('stored'), el('applied, not stored')]);
  });
});

describe('the scene a session holds', () => {
  test('counts exactly the bytes a write stores', () => {
    const data = {
      elements: [el('a', 1, { text: 'ünïcödé' }), el('b', 3, { fileId: 'f1', index: 'a1' })],
      appState: { gridModeEnabled: true },
      files: { f1: { id: 'f1', mimeType: 'image/png', dataURL: 'data:,x', created: 1 }, unused: { id: 'unused' } },
      source: 'kept as stored',
    };
    const scene = new LiveScene(data, 1 << 20);
    const size = () => Buffer.byteLength(JSON.stringify(scene.toData()));
    expect(scene.bytes()).toBe(size());
    expect(scene.toData()).toMatchObject({ source: 'kept as stored', files: { f1: data.files.f1 } });
    expect(scene.apply([el('b', 4, { isDeleted: true })], undefined).ok).toBe(true);
    expect(scene.bytes()).toBe(size());
    expect(scene.toData().files).toEqual({});
    expect(scene.apply([el('c', 1, { index: 'a0' }), el('d', 1, { index: 'Zz' })], { viewBackgroundColor: '#000' }).ok).toBe(true);
    expect(scene.bytes()).toBe(size());
    expect(scene.apply([], undefined).ok).toBe(true);
    expect(new LiveScene({ elements: [] }, 1 << 20).bytes()).toBe(
      Buffer.byteLength(JSON.stringify(new LiveScene({ elements: [] }, 1 << 20).toData())),
    );
  });

  test('autosaves skip already-persisted file blobs, prune deleted images, and re-persist on undo', async () => {
    const store = new HeldStore();
    const h = harness({ store });
    const b = await h.board();
    const a = h.page();
    a.open(b.id);
    await waitFor('joined', () => !!a.of('joined').length);

    const file = { id: 'img1', mimeType: 'image/png', dataURL: 'data:image/png;base64,' + 'A'.repeat(256), created: 1 };
    expect((await h.request('PUT', `/api/p/whiteboard/boards/${b.id}/files/img1`, { body: JSON.stringify(file) })).status).toBe(200);

    a.claim(b.id, a.joined().at);
    // Stroke 1 adds image element: first save persists img1 in data.files (not unchangedFiles).
    a.stroke(b.id, 1, [el('pic', 1, { type: 'image', fileId: 'img1' })]);
    await waitFor('first save', () => a.of('saved').at(-1)?.n === 1);
    expect(store.saves[0]?.data.files).toEqual({ img1: file });
    expect(store.saves[0]?.unchangedFiles).toBeUndefined();

    // Stroke 2 adds a rectangle: second save omits img1 from data.files and lists it in unchangedFiles!
    a.stroke(b.id, 2, [el('r1', 1)]);
    await waitFor('second save', () => a.of('saved').at(-1)?.n === 2);
    expect(store.saves[1]?.data.files).toEqual({});
    expect(store.saves[1]?.unchangedFiles).toEqual(['img1']);
    expect(await store.getFile(b.id, 'img1')).toEqual(file);

    // Stroke 3 deletes the image element: third save omits img1 from both, pruning it from storage.
    a.stroke(b.id, 3, [el('pic', 2, { isDeleted: true })]);
    await waitFor('third save', () => a.of('saved').at(-1)?.n === 3);
    expect(store.saves[2]?.data.files).toEqual({});
    expect(store.saves[2]?.unchangedFiles).toBeUndefined();
    expect(await store.getFile(b.id, 'img1')).toBeUndefined();

    // Stroke 4 restores (undoes) the image element: fourth save re-sends img1 in data.files!
    a.stroke(b.id, 4, [el('pic', 3, { type: 'image', fileId: 'img1' })]);
    await waitFor('fourth save', () => a.of('saved').at(-1)?.n === 4);
    expect(store.saves[3]?.data.files).toEqual({ img1: file });
    expect(store.saves[3]?.unchangedFiles).toBeUndefined();
    expect(await store.getFile(b.id, 'img1')).toEqual(file);
  });

  test('keeps non-BoardFile and invalid-fileId entries inline across live autosaves in both SQLite and memory stores', async () => {
    const validFile = { id: 'img1', mimeType: 'image/png', dataURL: 'data:image/png;base64,AAAA', created: 1 };
    const nonBoardFile = { custom: true, note: 'arbitrary inline metadata' };
    const invalidIdFile = { id: 'bad/id', mimeType: 'image/png', dataURL: 'data:image/png;base64,BBBB', created: 2 };
    const initialData = {
      elements: [
        el('pic1', 1, { type: 'image', fileId: 'img1' }),
        el('pic2', 1, { type: 'image', fileId: 'custom1' }),
        el('pic3', 1, { type: 'image', fileId: 'bad/id' }),
      ],
      appState: {},
      files: {
        img1: validFile,
        custom1: nonBoardFile,
        'bad/id': invalidIdFile,
      },
    };

    // LiveScene only tracks split-eligible BoardFile entries in unchangedFiles/persistedFiles.
    const scene = new LiveScene(initialData, 1 << 20);
    const payload = scene.toSavePayload();
    expect(payload.unchangedFiles).toEqual(['img1']);
    expect(payload.persistedFiles).toEqual(['img1']);
    expect(payload.data.files).toEqual({
      custom1: nonBoardFile,
      'bad/id': invalidIdFile,
    });

    // End-to-end live autosaves succeed cleanly against both MemoryWhiteboardStore and SQLite WorkerWhiteboardStore.
    const sqliteFile = join(tempDir('wb-inline-'), 'hub.db');
    const sqliteStore = new WorkerWhiteboardStore(sqliteFile, discard);
    try {
      for (const store of [new MemoryWhiteboardStore(), sqliteStore]) {
        const h = harness({ store });
        await h.hub.ready;
        const made = await store.create({ title: 'Inline entries', data: structuredClone(initialData) });
        if (!made.ok) throw Error('create failed');

        const a = h.page();
        a.open(made.board.id);
        await waitFor('joined', () => !!a.of('joined').length);
        a.claim(made.board.id, a.joined().at);

        a.stroke(made.board.id, 1, [el('r1', 1)]);
        await waitFor('first save', () => a.of('saved').at(-1)?.n === 1);
        a.stroke(made.board.id, 2, [el('r2', 1)]);
        await waitFor('second save', () => a.of('saved').at(-1)?.n === 2);

        expect(a.of('unavailable')).toEqual([]);
        const stored = (await store.get(made.board.id))!;
        expect(stored.data.files).toEqual({
          img1: validFile,
          custom1: nonBoardFile,
          'bad/id': invalidIdFile,
        });
        expect(await store.getFile(made.board.id, 'img1')).toEqual(validFile);
      }
    } finally {
      await sqliteStore.close();
    }
  });
});
