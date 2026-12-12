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

vi.mock('../../../lib/conn', () => ({ conn: { send: vi.fn(), setTheme: () => {}, connected: true } }));

import { conn } from '../../../lib/conn';
import { useStore } from '../../../state/store';
import type { MachineState } from '../../../lib/machine';
import {
  GONE_CHECK_MS,
  GONE_GRACE_MS,
  MAX_PUSHED,
  SAFETY_CHECK_MS,
  SETTLE_MS,
  followFile,
  hasUnpushed,
  isPushed,
  onPushChange,
  useGoneFiles,
  watchMessage,
  type FileState,
} from '../gone';

/** The machine's files by path, and the stat requests (their paths). */
let disk: Record<string, { size: number; mtime: number }>;
let stats: string[][];
const send = conn.send as unknown as ReturnType<typeof vi.fn>;

const machine = (id: string): MachineState =>
  ({ id, label: id, kind: 'ssh', target: `${id}.example`, enabled: true, status: 'ready', updated_at: 1 }) as MachineState;

const offs: Array<() => void> = [];
const follow = (path: string, l?: (s: FileState) => void) => {
  const off = followFile('m', path, l);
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

describe('the hub’s watches', () => {
  it('are asked for the paths followed, panes first, at most MAX_PUSHED, again after a reconnect', async () => {
    for (let i = 0; i < MAX_PUSHED + 2; i++) follow(`/t/${i}.txt`);
    follow('/p/paper.pdf', () => {});
    await vi.advanceTimersByTimeAsync(0);
    const last = send.mock.calls.at(-1)![0] as { t: string; m: string; paths: string[] };
    expect(last.t).toBe('files.watch');
    expect(last.m).toBe('m');
    expect(last.paths).toHaveLength(MAX_PUSHED);
    expect(last.paths[0]).toBe('/p/paper.pdf');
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

  it('a file a rebuild removes and writes again is not marked gone; one that stays gone is', async () => {
    const heard: FileState[] = [];
    follow('/p/fig.png', (s) => heard.push(s));
    await vi.advanceTimersByTimeAsync(0);
    watching('/p/fig.png');
    told('/p/fig.png', { exists: false });
    await vi.advanceTimersByTimeAsync(GONE_GRACE_MS / 2);
    disk['/p/fig.png'] = { size: 5, mtime: 9 };
    told('/p/fig.png', { exists: true, size: 5, mtime: 9 });
    await vi.advanceTimersByTimeAsync(GONE_GRACE_MS);
    expect(useGoneFiles.getState().gone).toEqual({});
    expect(heard.at(-1)).toEqual({ exists: true, size: 5, mtime: 9 });
    delete disk['/p/fig.png'];
    told('/p/fig.png', { exists: false });
    await vi.advanceTimersByTimeAsync(GONE_GRACE_MS);
    expect(useGoneFiles.getState().gone).toEqual({ 'm\n/p/fig.png': true });
    // Listeners keep what they show: not told of a file gone.
    await vi.advanceTimersByTimeAsync(SETTLE_MS * 4);
    expect(heard.at(-1)).toEqual({ exists: true, size: 5, mtime: 9 });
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

  it('stops the 5s fallback poller once all followed paths are pushed and notifies push listeners', async () => {
    const pushEvents: boolean[] = [];
    const offPush = onPushChange(() => pushEvents.push(hasUnpushed()));
    try {
      follow('/p/only.txt');
      await vi.advanceTimersByTimeAsync(0);
      expect(hasUnpushed()).toBe(true);
      watching('/p/only.txt');
      expect(hasUnpushed()).toBe(false);
      expect(pushEvents).toEqual([false]);
      stats = [];
      // No 5s fallback wakeups while everything is push-watched.
      await vi.advanceTimersByTimeAsync(GONE_CHECK_MS * 5);
      expect(stats).toEqual([]);
      // Drop push watch -> 5s fallback resumes automatically.
      watchMessage('m', { t: 'watch', path: '/p/only.txt', state: 'polling' });
      expect(hasUnpushed()).toBe(true);
      expect(pushEvents).toEqual([false, true]);
      await vi.advanceTimersByTimeAsync(GONE_CHECK_MS);
      expect(stats).toEqual([['/p/only.txt']]);
    } finally {
      offPush();
    }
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
    const off = followFile('m', '/dir', (s) => heard.push(s), { dir: true, notifyGone: true, immediateOnPoll: true });
    offs.push(off);
    // Fallback stat poll settles /dir first with rev=undefined.
    await vi.advanceTimersByTimeAsync(GONE_CHECK_MS);
    expect(heard).toEqual([{ exists: true, size: 64, mtime: 100 }]);
    // Now push watch attaches and an in-place file edit increments rev without changing dir mtime/size.
    watching('/dir');
    told('/dir', { exists: true, size: 64, mtime: 100, rev: 1 });
    await vi.advanceTimersByTimeAsync(SETTLE_MS);
    expect(heard.at(-1)).toEqual({ exists: true, size: 64, mtime: 100, rev: 1 });
    // Directory removed externally: notifyGone listener hears exists=false after GONE_GRACE_MS.
    delete disk['/dir'];
    told('/dir', { exists: false });
    await vi.advanceTimersByTimeAsync(GONE_GRACE_MS);
    expect(heard.at(-1)).toEqual({ exists: false, size: 0, mtime: 0 });
  });
});
