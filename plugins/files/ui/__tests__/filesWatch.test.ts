// @vitest-environment jsdom
//
// The files the page follows (plugins/files/gone.ts): the hub is asked to
// watch them (files.watch, panes first, at most MAX_PUSHED a machine, again
// after a reconnect); what it tells, and what polls find for the paths it
// does not watch, reaches the listeners once it settled (confirmed by one
// stat SETTLE_MS later, the wait doubling while it keeps changing); polls
// batch the paths of a machine into one request, skip the watched ones and
// stop while the page is hidden; a watched file gone for less than
// GONE_GRACE_MS (a rebuild) is not marked gone.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../renderer/src/lib/conn', () => ({ conn: { send: vi.fn(), setTheme: () => {}, connected: true } }));

import { MAX_PUSHED } from '../../shared/contract.ts';
import { readCounts } from '../reads';
import { createPluginHost, createServiceRegistry, type FileWatchApi } from '../../../../renderer/src/plugin-host/platform';
import { conn } from '../../../../renderer/src/lib/conn';
import { useStore } from '../../../../renderer/src/state/store';
import { transitionMachineConnection, type MachineState } from '@host/machine';
import {
  GONE_CHECK_MS,
  GONE_GRACE_MS,
  SAFETY_CHECK_MS,
  SETTLE_MS,
  createFileWatchApi,
  followFile,
  noteFile,
  recheckGone,
  isPushed,
  useGoneFiles,
  watchMessage,
  type FileState,
  type FollowOptions,
} from '../gone';

/** The machine's files by path, and the stat requests (their paths). */
let disk: Record<string, { size: number; mtime: number; stamp?: string }>;
let stats: string[][];
const send = conn.send as unknown as ReturnType<typeof vi.fn>;

const machine = (id: string): MachineState =>
  ({ id, label: id, kind: 'ssh', target: `${id}.example`, enabled: true, status: 'ready', updated_at: 1 }) as MachineState;

const offs: Array<() => void> = [];
const follow = (path: string, l?: (s: FileState) => void, opts?: FollowOptions) => {
  const off = followFile('m', path, l, opts);
  offs.push(off);
  return off;
};
const told = (path: string, d: Partial<FileState> & { exists: boolean }) =>
  watchMessage('m', { t: 'change', path, size: 0, mtime: 0, ...d });
const watching = (path: string) => watchMessage('m', { t: 'watch', path, state: 'watching' });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
  disk = {};
  stats = [];
  send.mockClear();
  useStore.setState({ machines: { m: machine('m') }, order: ['m'], connected: true });
  useGoneFiles.setState({ gone: {} });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string, init?: RequestInit) => {
      const paths = (JSON.parse(String(init?.body ?? '{}')) as { paths: string[] }).paths;
      stats.push(paths);
      const entries = paths.map((p) => (disk[p] ? { path: p, exists: true, ...disk[p] } : { path: p, exists: false, size: 0, mtime: 0 }));
      expect(input).toBe('/api/m/m/p/files/stat');
      return new Response(JSON.stringify({ entries }), { status: 200 });
    }),
  );
});

afterEach(async () => {
  for (const off of offs.splice(0)) off();
  await vi.advanceTimersByTimeAsync(0);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function holdStat() {
  let signal: AbortSignal | null | undefined;
  let finish!: (value: Response) => void;
  vi.mocked(fetch).mockImplementationOnce((_input, init) => {
    signal = init?.signal;
    return new Promise<Response>((resolve) => {
      finish = resolve;
    });
  });
  return {
    get signal() {
      return signal;
    },
    reply: (entries: unknown[]) => finish(Response.json({ entries })),
  };
}

describe('the hub’s watches', () => {
  it('confirms a replacement with the same size and modification time by its stamp', async () => {
    const path = '/p/section.tex';
    const notified = vi.fn();
    follow(path, notified);
    watching(path);
    for (const stamp of ['a'.repeat(32), 'b'.repeat(32)]) {
      disk[path] = { size: 4, mtime: 7, stamp };
      told(path, { exists: true, ...disk[path] });
      await vi.advanceTimersByTimeAsync(SETTLE_MS);
    }
    expect(notified.mock.calls.map(([s]) => s.stamp)).toEqual(['a'.repeat(32), 'b'.repeat(32)]);
  });

  it('retires subscriptions with the provider even when the consumer keeps its old handle', async () => {
    const host = createPluginHost({ services: createServiceRegistry() });
    let api!: FileWatchApi;
    host.register({
      id: 'files',
      activate(ctx) {
        api = createFileWatchApi(ctx);
      },
    });
    await host.activate('files');
    const stale = api;
    const off = stale.followFile('m', '/stale');
    await recheckGone();
    host.deactivate('files');
    await recheckGone();
    await host.activate('files');
    stale.followFile('m', '/ignored');
    await recheckGone();
    const current = api.followFile('m', '/stale');
    off();
    await recheckGone();
    current();
    await recheckGone();
    expect(stats).toEqual([['/stale'], ['/stale']]);
    host.reset();
  });

  it('disposes identical listeners separately and skips a listener removed during dispatch', async () => {
    const heard = vi.fn();
    const removed = vi.fn();
    const opts = { immediateOnPoll: true };
    const first = follow('/a', heard, opts);
    follow('/a', heard, opts);
    first();
    follow('/a', () => off(), opts);
    const off = follow('/a', removed, opts);
    disk['/a'] = { size: 1, mtime: 1 };
    await recheckGone();
    expect(heard).toHaveBeenCalledTimes(1);
    expect(removed).not.toHaveBeenCalled();
  });

  it('cancels a shared stat batch only after its last path leaves', async () => {
    const before = readCounts();
    const a = follow('/one');
    const b = follow('/two');
    const stat = holdStat();
    const pending = recheckGone();
    expect(readCounts().poll).toBe(before.poll + 1);
    a();
    expect(stat.signal?.aborted).toBe(false);
    b();
    expect(stat.signal?.aborted).toBe(true);
    stat.reply([{ path: '/one', exists: false }]);
    await pending;
    expect(readCounts()).toMatchObject({ poll: before.poll, cancelled: before.cancelled + 1 });
    expect(useGoneFiles.getState().gone).toEqual({});
  });

  it('retires checks on disconnect and reconciles missed changes once on return', async () => {
    const heard = vi.fn();
    follow('/existing', heard, { immediateOnPoll: true });
    follow('/removed');
    const stat = holdStat();
    told('/existing', { exists: true, size: 1, mtime: 2 });
    told('/removed', { exists: false });
    await vi.advanceTimersByTimeAsync(SETTLE_MS);
    expect(stat.signal?.aborted).toBe(false);
    useStore.setState({ connected: false });
    expect(stat.signal?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(GONE_GRACE_MS);
    expect(heard).not.toHaveBeenCalled();
    expect(useGoneFiles.getState().gone).toEqual({});

    disk['/existing'] = { size: 5, mtime: 3 };
    useStore.setState({ connected: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(useGoneFiles.getState().gone).toEqual({ 'm\n/removed': true });
    expect(heard).toHaveBeenCalledExactlyOnceWith({ exists: true, ...disk['/existing'] });
    stat.reply([{ path: '/existing', exists: true, size: 1, mtime: 2 }]);
    watching('/existing');
    useStore.setState({ machines: { m: transitionMachineConnection(machine('m'), { status: 'connecting' }) } });
    expect(isPushed('m', '/existing')).toBe(false);
    useStore.setState({ machines: { m: machine('m') } });
    await vi.advanceTimersByTimeAsync(GONE_GRACE_MS);
    expect(readCounts().confirmation).toBe(0);
    expect(stats).toHaveLength(2);
    expect(heard).toHaveBeenCalledTimes(1);
  });

  it('ignores a poll after reopening the same name or receiving a newer observation', async () => {
    const heard = vi.fn();
    const opts = { immediateOnPoll: true };
    const stop = follow('/a', heard, opts);
    const old = recheckGone();
    stop();
    follow('/a', heard, opts);
    await old;
    expect(heard).not.toHaveBeenCalled();
    const pending = recheckGone();
    disk['/a'] = { size: 5, mtime: 2 };
    told('/a', { exists: true, ...disk['/a'] });
    await pending;
    expect(heard).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(SETTLE_MS);
    expect(heard).toHaveBeenCalledExactlyOnceWith({ exists: true, size: 5, mtime: 2 });
  });

  it('prioritizes active panes, splits and directories under the watch cap and resends after reconnect', async () => {
    for (let i = 0; i < MAX_PUSHED + 2; i++) follow(`/t/${i}.txt`);
    const paths = async () => {
      await vi.advanceTimersByTimeAsync(0);
      const last = send.mock.calls.at(-1)![0];
      expect(last).toMatchObject({ t: 'files.watch', m: 'm' });
      expect(last.paths).toHaveLength(MAX_PUSHED);
      return last.paths as string[];
    };
    follow('/dir', vi.fn(), { dir: true });
    follow('/a'); // The tab title remains after its pane closes.
    const pane = follow('/a', vi.fn());
    follow('/b', vi.fn());
    expect((await paths()).slice(0, 3)).toEqual(['/a', '/b', '/dir']);
    watching('/a');
    const split = follow('/b', vi.fn());
    expect((await paths())[0]).toBe('/b');
    split();
    expect((await paths())[0]).toBe('/a');
    pane();
    expect(await paths()).not.toContain('/a');
    expect(isPushed('m', '/a')).toBe(false);
    watching('/a');
    expect(isPushed('m', '/a')).toBe(false);
    // The page reconnects: asked again.
    send.mockClear();
    useStore.setState({ connected: false });
    useStore.setState({ connected: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('a path followed again in the same task keeps its watch; one let go is dropped from the set', async () => {
    const off = follow('/p/a.png', () => {});
    await vi.advanceTimersByTimeAsync(0);
    watching('/p/a.png');
    expect(isPushed('m', '/p/a.png')).toBe(true);
    off();
    follow('/p/a.png', () => {});
    await vi.advanceTimersByTimeAsync(0);
    expect(isPushed('m', '/p/a.png')).toBe(true);
    send.mockClear();
    for (const o of offs.splice(0)) o();
    await vi.advanceTimersByTimeAsync(0);
    expect(send).toHaveBeenCalledWith({ t: 'files.watch', m: 'm', paths: [] });
    expect(isPushed('m', '/p/a.png')).toBe(false);
  });
});

describe('settled changes', () => {
  it('a change told by the hub reaches the listener after one confirming stat', async () => {
    const heard: FileState[] = [];
    follow('/p/paper.pdf', (s) => heard.push(s));
    await vi.advanceTimersByTimeAsync(0);
    watching('/p/paper.pdf');
    disk['/p/paper.pdf'] = { size: 10, mtime: 1 };
    told('/p/paper.pdf', { exists: true, size: 10, mtime: 1 });
    await vi.advanceTimersByTimeAsync(SETTLE_MS - 1);
    expect(heard).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(stats).toEqual([['/p/paper.pdf']]);
    expect(heard).toEqual([{ exists: true, size: 10, mtime: 1 }]);
    // The build writes it again, in steps: told once it stopped changing.
    disk['/p/paper.pdf'] = { size: 20, mtime: 2 };
    told('/p/paper.pdf', { exists: true, size: 0, mtime: 2 });
    told('/p/paper.pdf', { exists: true, size: 12, mtime: 2 });
    await vi.advanceTimersByTimeAsync(SETTLE_MS);
    // The stat saw it still changing: waited for twice as long.
    expect(heard).toHaveLength(1);
    told('/p/paper.pdf', { exists: true, size: 20, mtime: 2 });
    await vi.advanceTimersByTimeAsync(SETTLE_MS);
    expect(heard).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(SETTLE_MS);
    expect(heard).toEqual([
      { exists: true, size: 10, mtime: 1 },
      { exists: true, size: 20, mtime: 2 },
    ]);
    // Watched paths cost no polls.
    const before = stats.length;
    await vi.advanceTimersByTimeAsync(GONE_CHECK_MS * 3);
    expect(stats.length).toBe(before);
  });

  it('shares one deletion grace period across titles, listeners and simultaneous polls', async () => {
    const path = '/p/fig.png';
    const heard = vi.fn();
    const notify = vi.fn();
    follow(path, heard, { immediateOnPoll: true });
    follow(path, notify, { notifyGone: true, immediateOnPoll: true });
    watching(path);
    const missing = { exists: false, size: 0, mtime: 0 };
    told(path, missing);
    await vi.advanceTimersByTimeAsync(SETTLE_MS);
    await recheckGone();
    noteFile('m', path, false);
    expect(useGoneFiles.getState().gone).toEqual({});
    expect(notify).not.toHaveBeenCalled();

    disk[path] = { size: 5, mtime: 9 };
    const restored = { exists: true, ...disk[path] };
    told(path, restored);
    await vi.advanceTimersByTimeAsync(SETTLE_MS);
    expect(heard).toHaveBeenCalledExactlyOnceWith(restored);
    expect(notify).toHaveBeenCalledExactlyOnceWith(restored);
    expect(useGoneFiles.getState().gone).toEqual({});

    delete disk[path];
    told(path, missing);
    await vi.advanceTimersByTimeAsync(GONE_GRACE_MS - 1);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(useGoneFiles.getState().gone).toEqual({});
    await vi.advanceTimersByTimeAsync(1);
    expect(useGoneFiles.getState().gone).toEqual({ ['m\n' + path]: true });
    told(path, missing);
    await vi.advanceTimersByTimeAsync(GONE_GRACE_MS);
    expect(notify.mock.calls).toEqual([[restored], [missing]]);
    expect(heard).toHaveBeenCalledTimes(1);
  });

  it('a failed confirmation keeps the last state and a save retires the retry', async () => {
    const heard = vi.fn();
    follow('/a', heard, { notifyGone: true });
    watching('/a');
    const first = holdStat();
    told('/a', { exists: false });
    await vi.advanceTimersByTimeAsync(GONE_GRACE_MS);
    first.reply([{ path: '/a', exists: false, error: 'denied' }]);
    const retry = holdStat();
    await vi.advanceTimersByTimeAsync(2 * GONE_GRACE_MS);
    expect(heard).not.toHaveBeenCalled();
    expect(useGoneFiles.getState().gone).toEqual({});
    expect(retry.signal?.aborted).toBe(false);
    noteFile('m', '/a', true);
    expect(retry.signal?.aborted).toBe(true);
    retry.reply([{ path: '/a', exists: false, size: 0, mtime: 0 }]);
    await vi.advanceTimersByTimeAsync(GONE_GRACE_MS);
    expect(useGoneFiles.getState().gone).toEqual({});
    expect(heard).not.toHaveBeenCalled();
  });
});

describe('polls', () => {
  it('batch the paths of a machine, leave the watched ones to their watch, and check those too now and then', async () => {
    disk['/a.txt'] = { size: 1, mtime: 1 };
    disk['/b.png'] = { size: 2, mtime: 2 };
    follow('/a.txt');
    follow('/b.png', () => {});
    await vi.advanceTimersByTimeAsync(GONE_CHECK_MS);
    expect(stats[0].sort()).toEqual(['/a.txt', '/b.png']);
    watching('/b.png');
    // (b's first state is confirmed for its listener.)
    await vi.advanceTimersByTimeAsync(SETTLE_MS);
    stats = [];
    await vi.advanceTimersByTimeAsync(GONE_CHECK_MS * 2);
    expect(stats.every((paths) => !paths.includes('/b.png'))).toBe(true);
    expect(stats.some((paths) => paths.includes('/a.txt'))).toBe(true);
    stats = [];
    await vi.advanceTimersByTimeAsync(SAFETY_CHECK_MS);
    expect(stats.filter((paths) => paths.includes('/b.png'))).toHaveLength(1);
  });

  it('do not run while the page is hidden and clear all polling timers until visible', async () => {
    follow('/a.txt');
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(1);
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(GONE_CHECK_MS * 4);
    expect(stats).toEqual([]);
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(0);
    expect(stats).toEqual([['/a.txt']]);
  });

  it('switches between push coverage and fallback polling', async () => {
    follow('/p/only.txt');
    watching('/p/only.txt');
    await vi.advanceTimersByTimeAsync(GONE_CHECK_MS * 5);
    expect(stats).toEqual([]);
    watchMessage('m', { t: 'watch', path: '/p/only.txt', state: 'polling' });
    await vi.advanceTimersByTimeAsync(GONE_CHECK_MS);
    expect(stats).toEqual([['/p/only.txt']]);
  });

  it('a change a poll finds is confirmed before listeners hear it', async () => {
    disk['/a.png'] = { size: 1, mtime: 1 };
    const heard: FileState[] = [];
    follow('/a.png', (s) => heard.push(s));
    await vi.advanceTimersByTimeAsync(GONE_CHECK_MS + SETTLE_MS);
    expect(heard).toEqual([{ exists: true, size: 1, mtime: 1 }]);
    disk['/a.png'] = { size: 3, mtime: 2 };
    await vi.advanceTimersByTimeAsync(GONE_CHECK_MS - SETTLE_MS);
    expect(heard).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(SETTLE_MS);
    expect(heard.at(-1)).toEqual({ exists: true, size: 3, mtime: 2 });
  });

  it('does not swallow directory rev updates after an earlier stat settled without rev, and delivers notifyGone for directories', async () => {
    disk['/dir'] = { size: 64, mtime: 100 };
    const heard: FileState[] = [];
    follow('/dir', (s) => heard.push(s), { dir: true, notifyGone: true, immediateOnPoll: true });
    // Fallback stat poll settles /dir first with rev=undefined.
    await vi.advanceTimersByTimeAsync(GONE_CHECK_MS);
    expect(heard).toEqual([{ exists: true, size: 64, mtime: 100 }]);
    // Now push watch attaches and an in-place file edit increments rev without changing dir mtime/size.
    watching('/dir');
    told('/dir', { exists: true, size: 64, mtime: 100, rev: 1 });
    await recheckGone();
    expect(heard).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(SETTLE_MS);
    expect(heard.at(-1)).toEqual({ exists: true, size: 64, mtime: 100, rev: 1 });
    await recheckGone();
    expect(heard).toHaveLength(2);
    // Directory removed externally: notifyGone listener hears exists=false after GONE_GRACE_MS.
    delete disk['/dir'];
    told('/dir', { exists: false });
    await vi.advanceTimersByTimeAsync(GONE_GRACE_MS);
    expect(heard.at(-1)).toEqual({ exists: false, size: 0, mtime: 0 });
  });

  it('does not record orphan gone markers for unfollowed paths via noteFile', () => {
    noteFile('m', '/unfollowed.txt', false);
    expect(useGoneFiles.getState().gone).toEqual({});

    const off = follow('/followed.txt');
    noteFile('m', '/followed.txt', false);
    expect(useGoneFiles.getState().gone).toEqual({ 'm\n/followed.txt': true });

    off();
    expect(useGoneFiles.getState().gone).toEqual({});
  });

  it('clears useGoneFiles when the file watch provider deactivates', async () => {
    const host = createPluginHost({ services: createServiceRegistry() });
    host.register({
      id: 'files',
      activate(ctx) {
        createFileWatchApi(ctx);
      },
    });
    await host.activate('files');
    useGoneFiles.setState({ gone: { 'm\n/stale.txt': true } });
    host.deactivate('files');
    expect(useGoneFiles.getState().gone).toEqual({});
    host.reset();
  });
});
