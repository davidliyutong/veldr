// @vitest-environment jsdom
//
// Files of another machine dropped or pasted on the explorer
// (plugins/files/ops.ts): copied over through the page, folders with
// everything in them, each top path one upload of the status bar's transfers,
// names taken asked about as an upload's; the source stays. What a drop on
// a folder does is said before it is released (explorerDropVerdict).

import { setClipboard, useFileClipboard } from '../clipboard';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withTransfers } from '@test/transfers';
import { answerConfirm } from '@test/dialog';
import { FakeUpload } from '@test/upload';

const transfers = withTransfers();

vi.mock('../../../../renderer/src/lib/conn', () => ({ conn: { setTheme: () => {}, send: () => {}, connected: true } }));
vi.mock('../../../../renderer/src/editor/monaco', () => ({ createEditor: vi.fn(), loadMonaco: vi.fn() }));

import { act } from 'react';
import { useStore } from '../../../../renderer/src/state/store';
import type { MachineState } from '@host/machine';
import { pathRef, type ObjectRef } from '@workspace/ui/objects';
import { endObjectDrag, startObjectDrag, type DragOffer } from '@workspace/ui/objectTransfer';
import { hideDropHint } from '@workspace/ui/DropTarget';
import { copyAcross, explorerDropVerdict, paste } from '../ops';
import { inTree, MAX_PANE_TREES, treeOf } from '../tree';
import { settle } from '@test/hub';
import { resetTransferTree, withTransferTree } from './transferTree';

/** What machine "gpu" holds. */
const GPU: Record<string, Array<{ name: string; is_dir: boolean; size: number }>> = {
  '/data': [
    { name: 'run', is_dir: true, size: 0 },
    { name: 'log.txt', is_dir: false, size: 4 },
    { name: 'fail.txt', is_dir: false, size: 4 },
  ],
  '/data/run': [
    { name: 'out', is_dir: true, size: 0 },
    { name: 'a.csv', is_dir: false, size: 2 },
  ],
  '/other': [{ name: 'log.txt', is_dir: false, size: 7 }],
  '/other/run': [{ name: 'new.txt', is_dir: false, size: 5 }],
  '/partial': [{ name: 'gone', is_dir: true, size: 0 }],
  '/data/run/out': [{ name: 'b.png', is_dir: false, size: 3 }],
};
/** What machine "m" has, by path: true for a folder. */
let there: Record<string, boolean>;
const reads: string[] = [];
const directCopies: Array<{ from: string; fromPath: string; path: string; replace?: boolean }> = [];
let hubSupportsCopyFrom = true;

const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { 'Content-Type': 'application/json' } });
const ndjson = (lines: unknown[]) =>
  new Response(lines.map((l) => `${JSON.stringify(l)}\n`).join(''), {
    status: 200,
    headers: { 'Content-Type': 'application/x-ndjson; charset=utf-8' },
  });

function stubFetch() {
  vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
    if (init?.body instanceof ReadableStream) return FakeUpload.fetch(input, init);
    const url = new URL(input, 'http://x');
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    const path = url.searchParams.get('path') ?? '';
    if (url.pathname === '/api/m/m/p/files/copy-from') {
      if (!hubSupportsCopyFrom) return new Response('404 Not Found', { status: 404, headers: { 'Content-Type': 'text/plain' } });
      directCopies.push(body);
      if (body.fromPath === '/data/fail.txt') return json({ error: 'denied' }, 403);
      return ndjson([
        { t: 'progress', sent: 1, total: 2 },
        { t: 'sent', sent: 2, total: 2 },
        { t: 'done', result: { paths: [body.path] } },
      ]);
    }
    if (url.pathname === '/api/m/gpu/list')
      return GPU[path] ? json({ dir: { path }, entries: GPU[path] }) : json({ error: 'not_found' }, 404);
    if (url.pathname === '/api/m/gpu/file') {
      reads.push(path);
      return new Response('bytes');
    }
    if (url.pathname === '/api/m/gpu/p/files/stat')
      return json({ entries: body.paths.map((p: string) => ({ path: p, exists: true, is_dir: !!GPU[p], size: 1, mtime: 1 })) });
    if (url.pathname === '/api/m/m/p/files/stat')
      return json({ entries: body.paths.map((p: string) => ({ path: p, exists: p in there, is_dir: !!there[p], size: 0, mtime: 1 })) });
    if (url.pathname === '/api/m/m/p/files/mkdir') {
      there[body.path] = true;
      return json({ paths: [body.path] });
    }
    if (url.pathname === '/api/m/m/p/files/mkdirs') {
      for (const p of body.paths) there[p] = true;
      return json({ paths: body.paths });
    }
    if (url.pathname === '/api/m/m/list') return json({ dir: { path }, entries: [] });
    return json({ paths: [] });
  });
}

const uploads = () => FakeUpload.requests.map((r) => new URL(r.url, 'http://x').searchParams.get('path'));
const copiedPaths = () => directCopies.map((c) => c.path);
const toasts = () => useStore.getState().toasts.map((x) => x.msg);

beforeEach(() => {
  there = {};
  reads.length = 0;
  directCopies.length = 0;
  hubSupportsCopyFrom = true;
  stubFetch();
  resetTransferTree({ id: 'gpu', label: 'gpu', kind: 'ssh', status: 'ready', info: { home: '/home/g' } } as unknown as MachineState);
});
afterEach(() => {
  vi.unstubAllGlobals();
  endObjectDrag();
  hideDropHint();
});

const offer = (refs?: ObjectRef[], o: Partial<DragOffer> = {}): DragOffer => ({
  refs,
  kinds: new Set(refs?.map((r) => r.kind) ?? []),
  files: false,
  alt: false,
  ...o,
});

describe('what a drop on a folder does', () => {
  it('moves rows of its machine, copies them with Alt, and says when they are there already', () => {
    expect(explorerDropVerdict('m', '/home/u/proj', offer([pathRef('m', '/home/u/a.txt')]))).toEqual({
      text: 'Move into ~/proj',
      effect: 'move',
    });
    expect(explorerDropVerdict('m', '/home/u/proj', offer([pathRef('m', '/home/u/a.txt')], { alt: true }))).toEqual({
      text: 'Copy into ~/proj',
      effect: 'copy',
    });
    expect(explorerDropVerdict('m', '/home/u', offer([pathRef('m', '/home/u/a.txt')]))).toEqual({ refuse: 'Already there' });
    expect(explorerDropVerdict('m', '/home/u/d/e', offer([pathRef('m', '/home/u/d', true)]))).toEqual({ refuse: 'Already there' });
  });

  it('copies another machine’s over, uploads the computer’s, ', () => {
    expect(explorerDropVerdict('m', '/home/u/proj', offer([pathRef('gpu', '/data/run', true)]))).toEqual({
      text: 'Copy to box:~/proj',
      effect: 'copy',
    });
    expect(explorerDropVerdict('m', '/r', offer(undefined, { files: true }))).toBe('Upload into /r');
  });
});

describe('copying from another machine', () => {
  it('consumes a cut only once across overlapping pastes and releases it on failure', async () => {
    setClipboard({ m: 'gpu', paths: ['/data/fail.txt'], cut: true });
    await Promise.all([paste('m', '/r'), paste('m', '/r')]);
    expect(directCopies).toHaveLength(1);
    await paste('m', '/r');
    expect(directCopies).toHaveLength(2);
  });

  it.each(['active', 'evicted'])('preserves a newer cut while resolving a conflict from an %s explorer', async (state) => {
    setClipboard({ m: 'gpu', paths: ['/data/log.txt', '/other/log.txt'], cut: true });
    const pending = state === 'evicted' ? inTree(treeOf('cut-source'), () => paste('m', '/r')) : paste('m', '/r');
    if (state === 'evicted') for (let i = 0; i < MAX_PANE_TREES; i++) treeOf('replacement-' + i);
    const next = { m: 'gpu', paths: ['/data/run'], cut: true };
    setClipboard(next);
    await answerConfirm();
    await pending;
    expect(useFileClipboard.getState()).toBe(next);
  });

  it('keeps a cancelled cut intact even when two directories have the same name', async () => {
    const cut = { m: 'gpu', paths: ['/data/run', '/other/run'], cut: true };
    setClipboard(cut);
    const pending = paste('m', '/r');
    await answerConfirm(false);
    await pending;
    expect(there).toEqual({});
    expect(directCopies).toEqual([]);
    expect(useFileClipboard.getState()).toEqual(cut);
  });

  it('releases only the chosen source after resolving a duplicate across machines', async () => {
    const cut = { m: 'gpu', paths: ['/data/log.txt', '/other/log.txt', '/unreadable'], cut: true };
    setClipboard(cut);
    const pending = paste('m', '/r');
    await answerConfirm();
    await pending;
    expect(directCopies.map((c) => c.fromPath)).toEqual(['/other/log.txt']);
    expect(useFileClipboard.getState()).toEqual({ ...cut, paths: ['/data/log.txt', '/unreadable'] });
  });

  it('keeps an incompletely listed tree but releases a copied sibling and its descendants', async () => {
    const cut = { m: 'gpu', paths: ['/partial', '/data/run', '/data/run/a.csv'], cut: true };
    setClipboard(cut);
    await paste('m', '/r');
    expect(there['/r/partial/gone']).toBeUndefined();
    expect(useFileClipboard.getState()).toEqual({ ...cut, paths: ['/partial'] });
  });

  it('retains a failed transfer without copying a successful sibling again', async () => {
    const cut = { m: 'gpu', paths: ['/data/fail.txt', '/data/log.txt'], cut: true };
    setClipboard(cut);
    await paste('m', '/r');
    expect(useFileClipboard.getState()).toEqual({ ...cut, paths: ['/data/fail.txt'] });
    await paste('m', '/r');
    expect(directCopies.map((c) => c.fromPath)).toEqual(['/data/fail.txt', '/data/log.txt', '/data/fail.txt']);
  });

  it('merges a remote folder when a destination subdirectory conflicts with a file and keeps the cut intact', async () => {
    there = { '/r/run': true, '/r/run/out': false };
    const origFetch = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
      const url = new URL(input, 'http://x');
      if (url.pathname === '/api/m/m/p/files/mkdirs') {
        const body = JSON.parse(String(init?.body)) as { paths: string[] };
        const failed: Record<string, string> = {};
        const paths: string[] = [];
        for (const p of body.paths) {
          if (p === '/r/run/out') failed[p] = 'exists';
          else {
            there[p] = true;
            paths.push(p);
          }
        }
        return json({ paths, failed });
      }
      return origFetch(input, init);
    });
    const cut = { m: 'gpu', paths: ['/data/run'], cut: true };
    setClipboard(cut);
    const pending = paste('m', '/r');
    await answerConfirm(); // Replace (merge) /r/run
    await pending;
    // Blocked subdir file /r/run/out/b.png is NOT sent; sibling /r/run/a.csv still copies.
    expect(directCopies.map((c) => c.path)).toEqual(['/r/run/a.csv']);
    expect(transfers.errors).toHaveLength(1);
    // Incomplete merge never clears the cut clipboard.
    expect(useFileClipboard.getState()).toEqual(cut);
  });

  it('retains the cut clipboard and reports an error when an empty subdirectory fails during merge', async () => {
    GPU['/data/empty-merge'] = [{ name: 'blocked', is_dir: true, size: 0 }];
    GPU['/data/empty-merge/blocked'] = [];
    there = { '/r/empty-merge': true, '/r/empty-merge/blocked': false };
    const origFetch = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
      const url = new URL(input, 'http://x');
      if (url.pathname === '/api/m/m/p/files/mkdirs') {
        return json({ paths: [], failed: { '/r/empty-merge/blocked': 'exists' } });
      }
      return origFetch(input, init);
    });
    try {
      const cut = { m: 'gpu', paths: ['/data/empty-merge'], cut: true };
      setClipboard(cut);
      const pending = paste('m', '/r');
      await answerConfirm(); // Replace (merge)
      await pending;
      expect(useFileClipboard.getState()).toEqual(cut);
      expect(toasts()).toContain('That name is taken.');
    } finally {
      delete GPU['/data/empty-merge'];
      delete GPU['/data/empty-merge/blocked'];
    }
  });

  it('copies files and folders directly on the hub without reading bytes through the page', async () => {
    const copy = () => copyAcross('gpu', ['/data/run', '/data/log.txt'], 'm', '/r');
    const { machines, setMachines } = useStore.getState();
    for (const changed of ['gpu', 'm']) {
      const pending = copy();
      setMachines(Object.values(machines).filter((item) => item.id !== changed));
      setMachines(Object.values(machines));
      expect(await pending).toBeUndefined();
      expect(directCopies).toEqual([]);
    }
    await copy();
    expect(there['/r/run']).toBe(true);
    expect(there['/r/run/out']).toBe(true);
    const copied = (name: string, index: number) =>
      expect.objectContaining({
        from: 'gpu',
        fromPath: `/data/${name}`,
        path: `/r/${name}`,
        uploadId: `fake-id:${index}`,
        sourceFingerprint: `fake-fp:${name.slice(name.lastIndexOf('/') + 1)}`,
      });
    expect(directCopies).toEqual([copied('run/out/b.png', 1), copied('run/a.csv', 2), copied('log.txt', 3)]);
    expect(uploads()).toEqual([]);
    expect(reads).toEqual([]);
    expect(transfers.placed.map((x) => [x.name, x.m, x.dir, x.path, x.sizes])).toEqual([
      ['run', 'm', '/r', '/r/run', [3, 2]],
      ['log.txt', 'm', '/r', undefined, [4]],
    ]);
    expect(transfers.errors).toEqual([]);
    expect(toasts()).toContain('Copying 3 file(s) from gpu into /r on box…');
  });

  it('falls back to page-relayed streaming when an older hub lacks copy-from', async () => {
    hubSupportsCopyFrom = false;
    await copyAcross('gpu', ['/data/log.txt'], 'm', '/r');
    expect(directCopies).toEqual([]);
    expect(uploads()).toEqual(['/r/log.txt']);
    expect(reads).toEqual(['/data/log.txt']);
  });

  it('pastes the explorers’ clipboard of another machine as a copy; a cut leaves the clipboard once copied', async () => {
    setClipboard({ m: 'gpu', paths: ['/data/log.txt'], cut: true });
    await paste('m', '/r');
    expect(copiedPaths()).toEqual(['/r/log.txt']);
    expect(useFileClipboard.getState()).toBeUndefined();
  });

  it('takes another machine’s rows dropped on the tree, saying first where they go', async () => {
    await withTransferTree(async (tree) => {
      const data = new Map<string, string>();
      const dt = {
        dropEffect: 'none',
        get types() {
          return [...data.keys()];
        },
        setData: (k: string, v: string) => void data.set(k, v),
        getData: (k: string) => data.get(k) ?? '',
        items: [],
      } as unknown as DataTransfer;
      startObjectDrag(dt, [pathRef('gpu', '/data/log.txt')]);
      const fire = (type: string) => {
        const ev = new Event(type, { bubbles: true, cancelable: true });
        Object.defineProperty(ev, 'dataTransfer', { value: dt });
        tree.dispatchEvent(ev);
        return ev;
      };
      await act(async () => void fire('dragover'));
      expect(dt.dropEffect).toBe('copy');
      expect(document.querySelector('.ui-drop-hint')?.textContent).toBe('Copy to box:~/src');
      await act(async () => void fire('drop'));
      for (let i = 0; i < 20 && !copiedPaths().length; i++) await act(async () => settle());
      expect(copiedPaths()).toEqual(['/home/u/src/log.txt']);
    });
  });
});
