// @vitest-environment jsdom
//
// Files of another machine dropped or pasted on the explorer
// (plugins/files/ops.ts): copied over through the page, folders with
// everything in them, each top path one upload of the status bar's transfers,
// names taken asked about as an upload's; the source stays. What a drop on
// a folder does is said before it is released (explorerDropVerdict).

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeUpload } from '../../../__tests__/fakeUpload';

vi.mock('../../../lib/conn', () => ({ conn: { setTheme: () => {}, send: () => {}, connected: true } }));
vi.mock('../../monaco', () => ({ createEditor: vi.fn(), loadMonaco: vi.fn() }));

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { useStore } from '../../../state/store';
import type { MachineState } from '../../../lib/machine';
import { pathRef, type ObjectRef } from '../../../objects';
import { useTransfers } from '../../../transfers/transfers';
import { endObjectDrag, startObjectDrag, type DragOffer } from '../../../ui/objectTransfer';
import { hideDropHint } from '../../../ui/DropTarget';
import { copyAcross, explorerDropVerdict, paste } from '../ops';
import { FilesPanel } from '../FilesPanel';
import { setClipboard, useTree } from '../tree';
import { FakeHub, settle } from '../../../__tests__/fakeTerms';
import { inPanel } from '../../../__tests__/inPanel';

/** What machine "gpu" holds. */
const GPU: Record<string, Array<{ name: string; is_dir: boolean; size: number }>> = {
  '/data': [
    { name: 'run', is_dir: true, size: 0 },
    { name: 'log.txt', is_dir: false, size: 4 },
  ],
  '/data/run': [
    { name: 'out', is_dir: true, size: 0 },
    { name: 'a.csv', is_dir: false, size: 2 },
  ],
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
  FakeUpload.reset();
  FakeUpload.reply = (url) => [200, { paths: [new URL(url, 'http://x').searchParams.get('path')] }];
  there = {};
  reads.length = 0;
  directCopies.length = 0;
  hubSupportsCopyFrom = true;
  stubFetch();
  localStorage.clear();
  useTransfers.setState({ active: [], history: [], panel: false });
  const s = useStore.getState();
  s.setViewOnly(false);
  useStore.setState({ toasts: [] });
  s.setMachines([
    { id: 'm', label: 'box', kind: 'ssh', status: 'ready', info: { home: '/home/u' } } as unknown as MachineState,
    { id: 'gpu', label: 'gpu', kind: 'ssh', status: 'ready', info: { home: '/home/g' } } as unknown as MachineState,
  ]);
  useTree.setState({
    m: 'm',
    root: '/r',
    dirs: { '/r': { entries: [] } },
    expanded: {},
    selection: [],
    cursor: undefined,
    clipboard: undefined,
  });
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

  it('copies another machine’s over, uploads the computer’s, and takes nothing on a view-only page', () => {
    expect(explorerDropVerdict('m', '/home/u/proj', offer([pathRef('gpu', '/data/run', true)]))).toEqual({
      text: 'Copy to box:~/proj',
      effect: 'copy',
    });
    expect(explorerDropVerdict('m', '/r', offer(undefined, { files: true }))).toBe('Upload into /r');
    useStore.getState().setViewOnly(true);
    expect(explorerDropVerdict('m', '/r', offer([pathRef('gpu', '/data/log.txt')]))).toEqual({ refuse: 'This page is view only.' });
  });
});

describe('copying from another machine', () => {
  it('copies files and folders directly on the hub without reading bytes through the page', async () => {
    await copyAcross('gpu', ['/data/run', '/data/log.txt'], 'm', '/r');
    expect(there['/r/run']).toBe(true);
    expect(there['/r/run/out']).toBe(true);
    expect(directCopies).toEqual([
      expect.objectContaining({
        from: 'gpu',
        fromPath: '/data/run/out/b.png',
        path: '/r/run/out/b.png',
        uploadId: expect.any(String),
        sourceFingerprint: 'remote:gpu:/data/run/out/b.png:3',
      }),
      expect.objectContaining({
        from: 'gpu',
        fromPath: '/data/run/a.csv',
        path: '/r/run/a.csv',
        uploadId: expect.any(String),
        sourceFingerprint: 'remote:gpu:/data/run/a.csv:2',
      }),
      expect.objectContaining({
        from: 'gpu',
        fromPath: '/data/log.txt',
        path: '/r/log.txt',
        uploadId: expect.any(String),
        sourceFingerprint: 'remote:gpu:/data/log.txt:4',
      }),
    ]);
    expect(uploads()).toEqual([]);
    expect(reads).toEqual([]);
    const done = useTransfers.getState().history.map((x) => [x.name, x.m, x.status]);
    expect(done).toEqual([
      ['log.txt', 'm', 'done'],
      ['run', 'm', 'done'],
    ]);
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
    expect(useTree.getState().clipboard).toBeUndefined();
  });

  it('takes another machine’s rows dropped on the tree, saying first where they go', async () => {
    const hub = new FakeHub();
    hub.machine('m', [FakeHub.term('p1', { cwd: '/home/u/src' })], {
      version: 2,
      workspaces: [{ id: 'w1w1w1w1', name: 'one', cwd: '', tabs: [{ root: { terminal: 'p1' }, focused: 'p1' }], selected: 0 }],
      selected: 0,
    });
    hub.install();
    useStore.getState().selectMachine('m');
    hub.model.subscribe('m');
    await settle();
    const host = document.createElement('div');
    document.body.append(host);
    const root: Root = createRoot(host);
    try {
      await act(async () => root.render(inPanel(FilesPanel)));
      await act(async () => settle());
      const tree = host.querySelector<HTMLElement>('.files-tree')!;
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
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });
});
