// @vitest-environment jsdom
//
// Uploads into the file explorer (plugins/files/upload.ts): dropped folders
// read with their contents, the folders made before their files, names
// taken asked about once (replace, keep both, skip, for all), a folder as
// one upload of the uploads panel, the menus' entries, and rows dragged
// out of the page as downloads.

import { setClipboard, useFileClipboard } from '../clipboard';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TransfersService } from '../../../../renderer/src/plugin-host/platform/contracts';
import { serviceRegistry } from '../../../../renderer/src/plugin-host/platform/services';
import { fileCopyUri, workingCopies } from '../../../../renderer/src/editor/workingCopy';
import { withTransfers } from '@test/transfers';
import { FakeUpload } from '@test/upload';

const transfers = withTransfers();

vi.mock('../../../../renderer/src/lib/conn', () => ({ conn: { setTheme: () => {}, send: () => {}, connected: true } }));
vi.mock('../../../../renderer/src/editor/monaco', () => ({ createEditor: vi.fn(), loadMonaco: vi.fn() }));

import { useStore } from '../../../../renderer/src/state/store';
import type { MachineState } from '@host/machine';
import { isItem, type MenuItem } from '@workspace/ui/contextMenu';
import { useDialog, type DialogRequest } from '@workspace/ui/dialogState';
import { t } from '@host/i18n';
import { act } from 'react';
import { innerFolders, readEntries, uploadInto, type Picked } from '../upload';
import { getCachedFile, putCachedFile, resetFileCache } from '../fileCache';
import { filesApi, FilesError, type Result } from '../api';
import { paste, clip, copyInto, menuFor, moveInto, numbered, panelMenu, pasteFiles, remove, trash } from '../ops';
import { useSettings } from '@host/settings';
import { readyMachine } from '@test/hub';
import { dragOutUrl } from '../FilesPanel';
import { useTree } from '../tree';
import { settle } from '@test/hub';
import { resetTransferTree, withTransferTree } from './transferTree';

const file = (name: string, size = 3) => new File([new Uint8Array(size)], name);
const pick = (rel: string, size = 3): Picked => ({ rel, file: file(rel.split('/').pop()!, size) });

/** What the machine has, by path: true for a folder. */
let there: Record<string, boolean>;
const posts: Array<[string, unknown]> = [];
/** Answers of actions, by action, instead of the default. */
let acts: Record<string, (body: never) => unknown>;

function stubFetch() {
  vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
    if (init?.body instanceof ReadableStream) return FakeUpload.fetch(input, init);
    const url = new URL(input, 'http://x');
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    const action = url.pathname.replace('/api/m/m/p/files/', '');
    posts.push([action, body]);
    const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { 'Content-Type': 'application/json' } });
    if (action === 'stat')
      return json({ entries: body.paths.map((p: string) => ({ path: p, exists: p in there, is_dir: !!there[p], size: 0, mtime: 1 })) });
    if (action === 'mkdir') {
      let p = body.path;
      for (let i = 1; body.unique && p in there; i++) p = `${body.path}-${i}`;
      there[p] = true;
      return json({ paths: [p] });
    }
    if (acts[action]) return json(acts[action](body as never));
    if (action === 'mkdirs') {
      for (const p of body.paths) there[p] = true;
      return json({ paths: body.paths });
    }
    return json({ dir: { path: '/r' }, entries: [] });
  });
}

/** The uploads sent: path and whether they replace. */
const uploads = () =>
  FakeUpload.requests.map((r) => {
    const q = new URL(r.url, 'http://x').searchParams;
    return [q.get('path'), q.get('replace') === '1'];
  });

/** Answers the dialog shown: replace, keep, skip or cancel, with the box. */
async function answer(how: 'replace' | 'keep' | 'skip' | 'cancel', all = false) {
  for (let i = 0; i < 50 && !useDialog.getState().current; i++) await new Promise((r) => setTimeout(r));
  const req = useDialog.getState().current as Extract<DialogRequest, { kind: 'confirm' }>;
  expect(req?.kind).toBe('confirm');
  useDialog.setState({ current: undefined });
  req.resolve(how === 'replace', all, how === 'keep', how === 'skip');
  return req;
}

beforeEach(() => {
  there = {};
  acts = {};
  posts.length = 0;
  stubFetch();
  resetTransferTree();
  useDialog.setState({ current: undefined });
});
afterEach(() => {
  vi.unstubAllGlobals();
});

/** A folder entry whose reader answers in batches of two. */
const dirEntry = (name: string, children: FileSystemEntry[]): FileSystemEntry =>
  ({
    name,
    isFile: false,
    isDirectory: true,
    createReader: () => {
      let at = 0;
      return {
        readEntries: (ok: (b: FileSystemEntry[]) => void) => {
          const batch = children.slice(at, at + 2);
          at += 2;
          setTimeout(() => ok(batch));
        },
      };
    },
  }) as unknown as FileSystemEntry;
const fileEntry = (name: string, fail = false): FileSystemEntry =>
  ({
    name,
    isFile: true,
    isDirectory: false,
    file: (ok: (f: File) => void, err: (e: Error) => void) => (fail ? err(new Error('denied')) : ok(file(name))),
  }) as unknown as FileSystemEntry;

describe('reading a drop', () => {
  it('accepts a File from the document that received the drop', async () => {
    const frame = document.body.appendChild(document.createElement('iframe'));
    try {
      const child = frame.contentWindow as Window & typeof globalThis;
      const picked = new child.File(['contents'], 'child.txt', { type: 'text/plain' });
      const result = await readEntries([picked]);
      expect(result.unreadable).toBe(0);
      expect(result.picked[0]?.rel).toBe('child.txt');
      expect(result.picked[0]?.file).toBe(picked);
    } finally {
      frame.remove();
    }
  });

  it('takes folders with everything in them, read in batches', async () => {
    const tree = dirEntry('photos', [
      fileEntry('a.jpg'),
      dirEntry('2024', [fileEntry('b.jpg'), fileEntry('c.jpg'), fileEntry('d.jpg')]),
      dirEntry('empty', []),
      fileEntry('secret', true),
    ]);
    const { picked, unreadable } = await readEntries([tree, file('top.txt')]);
    expect(picked.map((p) => [p.rel, !!p.file])).toEqual([
      ['photos', false],
      ['photos/a.jpg', true],
      ['photos/2024', false],
      ['photos/2024/b.jpg', true],
      ['photos/2024/c.jpg', true],
      ['photos/2024/d.jpg', true],
      ['photos/empty', false],
      ['top.txt', true],
    ]);
    expect(unreadable).toBe(1);
  });

  it('makes only the deepest folders, which make those above', () => {
    expect(innerFolders([{ rel: 'p' }, pick('p/a/b/x'), { rel: 'p/a' }, { rel: 'p/e' }, pick('p/y')])).toEqual(['a/b', 'e']);
  });
});

describe('uploading into a folder', () => {
  it('preflights duplicate local names and preserves both uploads when requested', async () => {
    const done = uploadInto('m', '/r', [pick('report.txt', 3), pick('report.txt', 7)]);
    await answer('keep');
    await done;
    expect(uploads()).toHaveLength(2);
    expect(transfers.placed.map((h) => h.sizes.reduce((sum, n) => sum + n, 0)).sort((a, b) => a - b)).toEqual([3, 7]);
  });
  it('identifies each selected tree and finishes all decisions before creating a directory', async () => {
    there = { '/r/photos': true };
    const picked = [{ rel: 'photos' }, pick('photos/a'), { rel: 'photos' }, pick('photos/b'), { rel: 'photos' }, pick('photos/c')];
    const done = uploadInto('m', '/r', picked);
    expect((await answer('replace')).message).toBe(t('files.upload.duplicateSource', { name: 'photos', first: 1, next: 2 }));
    expect((await answer('skip')).message).toBe(t('files.upload.duplicateSource', { name: 'photos', first: 2, next: 3 }));
    expect((await answer('keep')).message).toBe(t('files.upload.folderExists', { name: 'photos', dir: '/r' }));
    await done;
    expect(uploads()).toEqual([['/r/photos-1/b', false]]);
    expect(useStore.getState().toasts.some((x) => x.msg === t('files.upload.skippedSources', { skipped: 2, total: 3 }))).toBe(true);
    FakeUpload.reset();
    posts.length = 0;
    const cancelled = uploadInto('m', '/r', picked);
    await answer('keep');
    await answer('keep');
    await answer('cancel');
    await cancelled;
    expect(uploads()).toEqual([]);
    expect(posts.some(([op]) => op === 'mkdir' || op === 'mkdirs')).toBe(false);
  });
  it('keeps a same-named file separate when skipping the directory already at the destination', async () => {
    there = { '/r/photos': true };
    const done = uploadInto('m', '/r', [pick('photos'), { rel: 'photos' }, pick('photos/a')]);
    await answer('skip');
    await done;
    expect(uploads()).toEqual([['/r/photos', false]]);
  });
  it('sends files, and folders as one upload each after making their folders', async () => {
    await uploadInto('m', '/r', [
      pick('a.txt'),
      { rel: 'photos' },
      pick('photos/2024/b.jpg', 5),
      pick('photos/c.jpg', 7),
      { rel: 'photos/empty' },
    ]);
    expect(posts.filter(([a]) => a === 'mkdir' || a === 'mkdirs')).toEqual([
      ['mkdir', { path: '/r/photos', unique: true }],
      ['mkdirs', { paths: ['/r/photos/2024', '/r/photos/empty'] }],
    ]);
    expect(uploads()).toEqual([
      ['/r/a.txt', false],
      ['/r/photos/2024/b.jpg', false],
      ['/r/photos/c.jpg', false],
    ]);
    expect(transfers.placed.map((x) => [x.name, x.dir, x.path, x.sizes])).toEqual([
      ['a.txt', '/r', undefined, [3]],
      ['photos', '/r', '/r/photos', [5, 7]],
    ]);
  });

  it('asks about names taken: replace, keep both, skip, once for all; cancel stops it all', async () => {
    there = { '/r/a.txt': false, '/r/b.txt': false, '/r/c.txt': false, '/r/d.txt': false, '/r/dir': false };
    const done = uploadInto('m', '/r', [pick('a.txt'), pick('b.txt'), pick('c.txt'), pick('d.txt'), pick('dir/x'), pick('new.txt')]);
    const first = await answer('replace');
    expect(first.title).toBe(t('files.upload.conflictTitle'));
    expect(first.cancel).toBeUndefined(); // Cancel
    expect(first.extra).toBe(t('files.upload.skip'));
    expect(first.check).toBe(t('files.upload.applyAll', { n: 3 }));
    await answer('keep');
    await answer('skip', true);
    await done;
    // d.txt skipped with the box; dir is a file there: the folder goes beside it.
    expect(uploads()).toEqual([
      ['/r/a.txt', true],
      ['/r/b.txt', false],
      ['/r/dir-1/x', false],
      ['/r/new.txt', false],
    ]);
    expect(useDialog.getState().current).toBeUndefined();

    // Cancelled at the second name: nothing goes, not even the names free.
    FakeUpload.reset();
    const again = uploadInto('m', '/r', [pick('a.txt'), pick('b.txt'), pick('new.txt')]);
    await answer('replace');
    await answer('cancel');
    await again;
    expect(uploads()).toEqual([]);
    expect(useDialog.getState().current).toBeUndefined();
  });

  it('offers no Skip when the name taken is all that goes', async () => {
    there = { '/r/a.txt': false };
    const done = uploadInto('m', '/r', [pick('a.txt')]);
    const req = await answer('cancel');
    expect(req.extra).toBeUndefined();
    expect(req.check).toBeUndefined();
    await done;
    expect(uploads()).toEqual([]);
  });

  it('merges a folder replaced: its files replace those of the same names', async () => {
    there = { '/r/photos': true };
    const done = uploadInto('m', '/r', [{ rel: 'photos' }, pick('photos/sub/a.jpg')]);
    const req = await answer('replace');
    expect(req.message).toBe(t('files.upload.folderExists', { name: 'photos', dir: '/r' }));
    await done;
    expect(posts.some(([a]) => a === 'mkdir')).toBe(false);
    expect(posts.find(([a]) => a === 'mkdirs')).toEqual(['mkdirs', { paths: ['/r/photos/sub'] }]);
    expect(uploads()).toEqual([['/r/photos/sub/a.jpg', true]]);
  });

  it('reviews a merged folder once and leaves a later edit and an unrelated draft intact', async () => {
    there = { '/r/photos': true };
    const copies = ['one.txt', 'two.txt', 'untouched.txt'].map((name) => {
      const path = '/r/photos/' + name;
      const { copy } = workingCopies.acquire({ uri: fileCopyUri('m', path), m: 'm', path, name }, 'view:' + name);
      copy.updateContent({ dirty: true, hydrated: true });
      return copy;
    });
    try {
      const sent = uploadInto('m', '/r', [{ rel: 'photos' }, pick('photos/one.txt'), pick('photos/two.txt')]);
      await answer('replace');
      const review = await answer('replace');
      expect(review.message).toContain('/r/photos/one.txt');
      expect(review.message).toContain('/r/photos/two.txt');
      expect(review.message).not.toContain('untouched');
      copies[1].updateContent({ dirty: true, hydrated: true });
      await sent;
      expect(copies.map((c) => c.disposed)).toEqual([true, false, false]);
    } finally {
      workingCopies.reset();
    }
  });

  it('invalidates fileCache and notifies live WorkingCopy on same-name replacing upload', async () => {
    resetFileCache();
    workingCopies.reset();
    there = { '/r/report.txt': false, '/r/photos': true };
    putCachedFile('m', '/r/report.txt', 'old!', { size: 4, mtime: 1000, stamp: 'a'.repeat(32) }, Date.now());
    putCachedFile('m', '/r/photos/note.txt', 'old!', { size: 4, mtime: 1000, stamp: 'b'.repeat(32) }, Date.now());
    const { copy, release } = workingCopies.acquire(
      { uri: fileCopyUri('m', '/r/report.txt'), m: 'm', path: '/r/report.txt', name: 'report.txt' },
      'view:e1',
    );
    const events: string[] = [];
    const off = copy.subscribe((ev) => events.push(ev.type));
    try {
      const single = uploadInto('m', '/r', [pick('report.txt', 4)]);
      await answer('replace');
      await single;
      expect(getCachedFile('m', '/r/report.txt')).toBeUndefined();
      expect(events).toContain('external-changed');
      expect(copy.disposed).toBe(true);

      const merged = uploadInto('m', '/r', [{ rel: 'photos' }, pick('photos/note.txt', 4)]);
      await answer('replace');
      await merged;
      expect(getCachedFile('m', '/r/photos/note.txt')).toBeUndefined();
    } finally {
      off();
      release();
      resetFileCache();
      workingCopies.reset();
    }
  });

  it('fails files under a subdirectory whose mkdirs returned exists without retrying mkdirs, while uploading other files', async () => {
    there = { '/r/photos': true, '/r/photos/sub': false };
    let mkdirsCalls = 0;
    acts.mkdirs = () => {
      mkdirsCalls++;
      there['/r/photos/ok'] = true;
      return { paths: ['/r/photos/ok'], failed: { '/r/photos/sub': 'exists' } };
    };

    const done = uploadInto('m', '/r', [
      { rel: 'photos' },
      pick('photos/ok/a.txt', 3),
      pick('photos/sub/b.txt', 4),
      pick('photos/sub/c.txt', 5),
      pick('photos/d.txt', 2),
    ]);
    await answer('replace');
    await done;

    expect(mkdirsCalls).toBe(1);
    expect(posts.filter(([a]) => a === 'mkdirs')).toEqual([['mkdirs', { paths: ['/r/photos/ok', '/r/photos/sub'] }]]);
    expect(transfers.errors).toHaveLength(2);
    for (const err of transfers.errors) {
      expect(err).toBeInstanceOf(FilesError);
      expect((err as FilesError).code).toBe('exists');
    }
    expect(uploads()).toEqual([
      ['/r/photos/ok/a.txt', true],
      ['/r/photos/d.txt', true],
    ]);
  });
});

describe('moving and copying onto names taken', () => {
  const changed = () => posts.filter(([a]) => a !== 'stat' && a !== 'list' && !a.startsWith('/api/'));
  const lastToast = () => useStore.getState().toasts.at(-1);

  it('numbers a name kept beside one of its name as uploads do', () => {
    expect(numbered('/r/a.txt', 1)).toBe('/r/a-1.txt');
    expect(numbered('/r/.bashrc', 2)).toBe('/r/.bashrc-2');
    expect(numbered('/r/dir', 3)).toBe('/r/dir-3');
  });

  it('replaces what is there by putting it into the trash first, and Undo puts it back', async () => {
    there = { '/r/a.txt': false, '/r/b.txt': false };
    acts.trash = () => ({ paths: ['/T/a.txt', '/T/b.txt'] });
    acts.move = () => ({ paths: ['/r/a.txt', '/r/b.txt'] });
    const done = moveInto('m', ['/s/a.txt', '/s/b.txt'], '/r');
    const req = await answer('replace');
    expect(req.message).toBe(t('files.place.fileExists', { name: 'a.txt', dir: '/r' }));
    await answer('replace');
    await done;
    expect(changed()).toEqual([
      ['trash', { paths: ['/r/a.txt', '/r/b.txt'] }],
      ['move', { paths: ['/s/a.txt', '/s/b.txt'], dir: '/r' }],
    ]);
    expect(lastToast()?.msg).toBe(t('files.movedReplacing', { what: t('files.items', { n: 2 }), dir: 'r' }));
    posts.length = 0;
    await act(async () => lastToast()!.action!.run());
    expect(changed()).toEqual([
      ['rename', { path: '/r/a.txt', to: '/s/a.txt' }],
      ['rename', { path: '/r/b.txt', to: '/s/b.txt' }],
      ['untrash', { paths: ['/T/a.txt', '/T/b.txt'], dests: ['/r/a.txt', '/r/b.txt'] }],
    ]);
  });

  it('stops when transfer publication changes during folder preparation', async () => {
    acts.mkdirs = () => {
      serviceRegistry.provide(TransfersService, serviceRegistry.peek(TransfersService)!);
      return { paths: ['/r/folder/inner'] };
    };
    expect(await uploadInto('m', '/r', [pick('folder/inner/a.txt'), pick('second/inner/b.txt')])).toBeUndefined();
    expect(posts.filter(([action]) => action === 'mkdir')).toHaveLength(1);
    expect(uploads()).toEqual([]);
  });

  it('keeps skipped items in a cut and retries only those items', async () => {
    there = { '/r/b': false };
    const cut = { m: 'm', paths: ['/s/a', '/s/b'], cut: true, marker: 'original' };
    setClipboard(cut);
    const done = paste('m', '/r');
    await answer('skip');
    await done;
    expect(changed()).toEqual([['move', { paths: ['/s/a'], dir: '/r' }]]);
    expect(useFileClipboard.getState()).toEqual({ ...cut, paths: ['/s/b'] });
    there = {};
    await paste('m', '/r');
    expect(changed().at(-1)).toEqual(['move', { paths: ['/s/b'], dir: '/r' }]);
    expect(useFileClipboard.getState()).toBeUndefined();
  });

  it('asks before moving equal basenames from separate directories and reserves a second name', async () => {
    const done = moveInto('m', ['/a/x', '/b/x'], '/r');
    const req = await answer('keep');
    expect(req.message).toBe(t('files.upload.duplicateSource', { name: 'x', first: 1, next: 2 }));
    await done;
    expect(changed()).toEqual([
      ['move', { paths: ['/a/x'], dir: '/r' }],
      ['rename', { path: '/b/x', to: '/r/x-1' }],
    ]);
  });
  it('keeps one beside under a free name, skips another, and moves nothing when cancelled', async () => {
    there = { '/r/a.txt': false, '/r/a-1.txt': false, '/r/b': true };
    let done = moveInto('m', ['/s/a.txt', '/s/b', '/s/c'], '/r');
    expect((await answer('keep')).message).toBe(t('files.place.fileExists', { name: 'a.txt', dir: '/r' }));
    expect((await answer('skip')).message).toBe(t('files.place.folderExists', { name: 'b', dir: '/r' }));
    await done;
    expect(changed()).toEqual([
      ['move', { paths: ['/s/c'], dir: '/r' }],
      ['rename', { path: '/s/a.txt', to: '/r/a-2.txt' }],
    ]);
    posts.length = 0;
    done = moveInto('m', ['/s/a.txt'], '/r');
    await answer('cancel');
    await done;
    expect(changed()).toEqual([]);
  });

  it('copies beside as "name copy", never asks about a duplicate, and undoes a copy that replaced', async () => {
    there = { '/r/a.txt': false };
    acts.copy = () => ({ paths: ['/r/a copy.txt'] });
    let done = copyInto('m', ['/s/a.txt'], '/r');
    await answer('keep');
    await done;
    expect(changed()).toEqual([['copy', { paths: ['/s/a.txt'], dir: '/r' }]]);
    // A duplicate in its own folder.
    posts.length = 0;
    await copyInto('m', ['/r/a.txt'], '/r');
    expect(useDialog.getState().current).toBeUndefined();
    expect(changed()).toEqual([['copy', { paths: ['/r/a.txt'], dir: '/r' }]]);
    // Replaced: Undo puts the copy into the trash and what it replaced back.
    posts.length = 0;
    acts.trash = (b: { paths: string[] }) => ({ paths: b.paths.map((p) => '/T' + p) });
    acts.copy = () => ({ paths: ['/r/a.txt'] });
    done = copyInto('m', ['/s/a.txt'], '/r');
    await answer('replace');
    await done;
    expect(lastToast()?.msg).toBe(t('files.copiedReplacing', { what: 'a.txt', dir: 'r' }));
    await act(async () => lastToast()!.action!.run());
    expect(changed()).toEqual([
      ['trash', { paths: ['/r/a.txt'] }],
      ['copy', { paths: ['/s/a.txt'], dir: '/r' }],
      ['trash', { paths: ['/r/a.txt'] }],
      ['untrash', { paths: ['/T/r/a.txt'], dests: ['/r/a.txt'] }],
    ]);
  });

  it('deletes what has no trash only after asking, and replaces nothing a source is in', async () => {
    there = { '/r/a.txt': false, '/r/d': true };
    acts.trash = () => ({ failed: { '/r/a.txt': 'trash_unavailable' } });
    const done = moveInto('m', ['/s/a.txt'], '/r');
    await answer('replace');
    const ask = await answer('cancel');
    expect(ask.message).toContain(t('files.confirm.replaceDelete', { what: 'a.txt' }));
    await done;
    expect(changed()).toEqual([['trash', { paths: ['/r/a.txt'] }]]);
    // A folder holding the source is not replaced by it.
    posts.length = 0;
    const inside = moveInto('m', ['/r/d/x/d'], '/r');
    await answer('replace');
    await inside;
    expect(changed()).toEqual([]);
    expect(lastToast()?.kind).toBe('error');
  });

  it('aborts trash, permanent delete, move conflict, and stale menu paste when the target machine changes', async () => {
    const swapTarget = () => useStore.getState().setMachines([readyMachine('m', { label: 'box', target: 'replacement-host' })]);

    // 1. Trash confirmation invalidated by target replacement.
    useSettings.setState({ values: { 'files.confirmTrash': { value: true, source: 'user' } } as never });
    useStore.setState({ toasts: [] });
    const pendingTrash = trash('m', ['/r/a.txt']);
    swapTarget();
    await answer('replace');
    await pendingTrash;
    expect(changed()).toEqual([]);
    expect(lastToast()?.msg).toBe(t('files.error.targetChanged'));

    // 2. Permanent delete confirmation invalidated by target replacement.
    useStore.setState({ toasts: [] });
    useStore.getState().setMachines([readyMachine('m', { label: 'box', target: 'host-2' })]);
    const pendingRemove = remove('m', ['/r/a.txt']);
    useStore.getState().setMachines([readyMachine('m', { label: 'box', target: 'host-3' })]);
    await answer('replace');
    await pendingRemove;
    expect(changed()).toEqual([]);
    expect(lastToast()?.msg).toBe(t('files.error.targetChanged'));

    // 3. Move conflict dialog invalidated by target replacement.
    there = { '/r/a.txt': false };
    const pendingMove = moveInto('m', ['/s/a.txt'], '/r');
    useStore.getState().setMachines([readyMachine('m', { label: 'box', target: 'host-4' })]);
    await answer('replace');
    await pendingMove;
    expect(changed()).toEqual([]);

    // 4. Stale context menu Paste item invalidated by target replacement or clipboard change.
    there = {};
    setClipboard({ m: 'm', paths: ['/s/a.txt'], cut: true, marker: 'm1' });
    const menu = menuFor('m', ['/r/dir'], (p) => p === '/r/dir');
    const pasteItem = menu.find((e): e is MenuItem => isItem(e) && e.label === t('files.paste'))!;
    useStore.getState().setMachines([readyMachine('m', { label: 'box', target: 'host-5' })]);
    pasteItem.run!();
    await settle();
    expect(changed()).toEqual([]);

    // 5. Trash fallback (thrown trash_unavailable) invalidated by target replacement while trash is in flight.
    useSettings.setState({ values: { 'files.confirmTrash': { value: false, source: 'user' } } as never });
    const spyTrash = vi.spyOn(filesApi, 'trash');
    try {
      useStore.setState({ toasts: [] });
      useStore.getState().setMachines([readyMachine('m', { label: 'box', target: 'host-6' })]);
      let rejectTrash!: (e: unknown) => void;
      spyTrash.mockImplementationOnce(() => new Promise<Result>((_resolve, reject) => (rejectTrash = reject)));
      const pendingFallbackThrow = trash('m', ['/r/a.txt']);
      useStore.getState().setMachines([readyMachine('m', { label: 'box', target: 'host-7' })]);
      rejectTrash(new FilesError('trash_unavailable', 'no trash'));
      await settle();
      expect(useDialog.getState().current).toBeUndefined();
      await pendingFallbackThrow;
      expect(changed().filter(([a]) => a === 'remove')).toEqual([]);
      expect(lastToast()?.msg).toBe(t('files.error.targetChanged'));

      // 6. Trash fallback (partial failed: { path: 'trash_unavailable' }) invalidated by target replacement while trash is in flight.
      useStore.setState({ toasts: [] });
      useStore.getState().setMachines([readyMachine('m', { label: 'box', target: 'host-8' })]);
      let resolveTrash!: (r: Result) => void;
      spyTrash.mockImplementationOnce(() => new Promise<Result>((resolve) => (resolveTrash = resolve)));
      const pendingFallbackPartial = trash('m', ['/r/a.txt']);
      useStore.getState().setMachines([readyMachine('m', { label: 'box', target: 'host-9' })]);
      resolveTrash({ failed: { '/r/a.txt': 'trash_unavailable' } });
      await settle();
      expect(useDialog.getState().current).toBeUndefined();
      await pendingFallbackPartial;
      expect(changed().filter(([a]) => a === 'remove')).toEqual([]);
      expect(lastToast()?.msg).toBe(t('files.error.targetChanged'));
    } finally {
      const open = useDialog.getState().current;
      if (open?.kind === 'confirm') {
        useDialog.setState({ current: undefined });
        open.resolve(false);
      }
      spyTrash.mockRestore();
    }
  });

  it('notifies and skips file API calls when moving, copying, or pasting to a machine that is not ready', async () => {
    useStore.getState().setMachines([{ ...readyMachine('m', { label: 'box' }), status: 'connecting' }]);

    useStore.setState({ toasts: [] });
    await moveInto('m', ['/s/a.txt'], '/r');
    expect(posts).toEqual([]);
    expect(lastToast()).toMatchObject({ msg: t('files.error.targetChanged'), kind: 'error' });

    useStore.setState({ toasts: [] });
    await copyInto('m', ['/s/a.txt'], '/r');
    expect(posts).toEqual([]);
    expect(lastToast()).toMatchObject({ msg: t('files.error.targetChanged'), kind: 'error' });

    useStore.setState({ toasts: [] });
    setClipboard({ m: 'm', paths: ['/s/a.txt'], cut: false, marker: 'm-offline' });
    const menu = menuFor('m', ['/r/dir'], (p) => p === '/r/dir');
    const pasteItem = menu.find((e): e is MenuItem => isItem(e) && e.label === t('files.paste'))!;
    pasteItem.run!();
    await settle();
    expect(posts).toEqual([]);
    expect(lastToast()).toMatchObject({ msg: t('files.error.targetChanged'), kind: 'error' });
  });
});

describe('menus', () => {
  const labels = (entries: ReturnType<typeof menuFor>) => entries.filter(isItem).map((e: MenuItem) => e.label);

  it('offer uploads on folders and the empty space, and list transfers', () => {
    const isDir = (p: string) => p === '/r/dir';
    expect(labels(menuFor('m', ['/r/dir'], isDir))).toEqual(expect.arrayContaining([t('files.uploadFiles'), t('files.uploadFolder')]));
    expect(labels(menuFor('m', ['/r/a.txt'], isDir))).not.toContain(t('files.uploadFiles'));
    const empty = menuFor('m', [], isDir);
    expect(labels(empty)).toEqual(expect.arrayContaining([t('files.uploadFiles'), t('files.showTransfers')]));
    const show = empty.find((e): e is MenuItem => isItem(e) && e.label === t('files.showTransfers'))!;
    show.run!();
    expect(transfers.panelShown).toBe(1);
    useTree.setState({ selection: ['/r/a.txt', '/r/dir'] });
    expect(labels(panelMenu('m', isDir))).toEqual(
      expect.arrayContaining([t('files.uploadFiles'), t('files.uploadFolder'), t('files.download'), t('files.showTransfers')]),
    );
  });
});

describe('pasting locally copied files', () => {
  const clipboardFile = (f: File) => ({
    items: [{ kind: 'file', type: 'text/plain', webkitGetAsEntry: () => null, getAsFile: () => f }] as unknown as DataTransferItemList,
    files: [f] as unknown as FileList,
  });
  it('uploads pasted clipboard files and folders onto a remote machine', async () => {
    const folder = dirEntry('assets', [fileEntry('logo.png')]);
    const items = [
      { kind: 'file', type: '', webkitGetAsEntry: () => folder, getAsFile: () => null },
      { kind: 'file', type: 'text/plain', webkitGetAsEntry: () => null, getAsFile: () => file('note.txt', 5) },
    ] as unknown as DataTransferItemList;
    const data = { items, files: [] as unknown as FileList };
    const pending = pasteFiles('m', '/r/sub', data);
    serviceRegistry.provide(TransfersService, serviceRegistry.peek(TransfersService)!);
    await pending;
    expect(posts).toEqual([]);
    await pasteFiles('m', '/r/sub', data);
    expect(posts.filter(([a]) => a === 'mkdir')).toEqual([['mkdir', { path: '/r/sub/assets', unique: true }]]);
    expect(uploads()).toEqual([
      ['/r/sub/assets/logo.png', false],
      ['/r/sub/note.txt', false],
    ]);
    expect(useTree.getState().expanded['/r/sub']).toBe(true);
    expect(
      useStore.getState().toasts.some((toast) => toast.msg.includes(t('surface.uploadingInto', { n: 2, machine: 'box', dir: '/r/sub' }))),
    ).toBe(true);
  });

  it('falls back to clipboardData.files and handles unnamed clipboard images', async () => {
    const img = new File([new Uint8Array([1, 2, 3])], '', { type: 'image/png' });
    await pasteFiles('m', '/r', {
      items: [] as unknown as DataTransferItemList,
      files: [img, file('doc.pdf', 4)] as unknown as FileList,
    });
    expect(uploads()).toEqual([
      ['/r/paste.png', false],
      ['/r/doc.pdf', false],
    ]);
  });

  it('reports unreadable pasted items with an error toast', async () => {
    const badEntry = fileEntry('secret', true);
    const items = [{ kind: 'file', type: '', webkitGetAsEntry: () => badEntry, getAsFile: () => null }] as unknown as DataTransferItemList;
    await pasteFiles('m', '/r', { items, files: [] as unknown as FileList });
    expect(uploads()).toEqual([]);
    expect(useStore.getState().toasts.at(-1)).toMatchObject({
      msg: t('files.paste.unreadable', { n: 1 }),
      kind: 'error',
    });
  });

  it('uploads when Electron desktopShell.pathForFile is present for a remote machine, and copies on local', async () => {
    vi.stubGlobal('desktopShell', { pathForFile: (f: File) => `/Users/me/Desktop/${f.name}` });
    useStore
      .getState()
      .setMachines([
        { id: 'm', label: 'box', kind: 'ssh', status: 'ready', info: { home: '/home/u' } } as unknown as MachineState,
        { id: 'local', label: 'mac', kind: 'local', status: 'ready', info: { home: '/Users/me' } } as unknown as MachineState,
      ]);

    // Remote machine: still uploads rather than copying local paths on the remote host.
    await pasteFiles('m', '/r', clipboardFile(file('remote.txt', 6)));
    expect(uploads()).toEqual([['/r/remote.txt', false]]);
    expect(posts.some(([a]) => a === 'copy')).toBe(false);

    // Local machine: copies local file paths directly.
    const copied: Array<{ paths: string[]; dir: string }> = [];
    vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
      const url = new URL(input, 'http://x');
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      if (url.pathname === '/api/m/local/p/files/copy') copied.push(body);
      return new Response(JSON.stringify({ paths: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    });
    await pasteFiles('local', '/Users/me/dest', clipboardFile(file('local.txt', 6)));
    expect(copied).toEqual([{ paths: ['/Users/me/Desktop/local.txt'], dir: '/Users/me/dest' }]);
  });

  it('handles paste events on a focused folder/node in FilesPanel and ignores inputs', async () => {
    const mutations: string[] = [];
    vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
      if (init?.body instanceof ReadableStream) return FakeUpload.fetch(input, init);
      const url = new URL(input, 'http://x');
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      const json = (v: unknown, status = 200) =>
        new Response(JSON.stringify(v), { status, headers: { 'Content-Type': 'application/json' } });
      if (/\/(copy|move|rename)$/.test(url.pathname)) mutations.push(url.pathname);
      if (url.pathname === '/api/m/m/list') {
        const p = url.searchParams.get('path')!;
        if (p === '/home/u/src')
          return json({
            dir: { path: p },
            entries: [
              { name: 'sub', is_dir: true, size: 0, mode: 0o755, mtime: 1 },
              { name: 'a.txt', is_dir: false, size: 1, mode: 0o644, mtime: 1 },
            ],
          });
        return json({ dir: { path: p }, entries: [] });
      }
      if (url.pathname === '/api/m/m/p/files/stat') {
        return json({ entries: body.paths.map((p: string) => ({ path: p, exists: false, is_dir: false, size: 0, mtime: 1 })) });
      }
      return json({ paths: [] });
    });

    await withTransferTree(async (tree, host) => {
      // Focus the 'sub' folder row and paste a file.
      await act(async () => host.querySelector<HTMLElement>('.files-row[data-path="/home/u/src/sub"]')!.click());
      await act(async () => settle());
      const dispatchPaste = async (target: HTMLElement, files: File[]) => {
        const ev = new Event('paste', { bubbles: true, cancelable: true });
        Object.defineProperty(ev, 'clipboardData', { value: { files, items: [] } });
        await act(async () => target.dispatchEvent(ev));
        await act(async () => settle());
        return ev;
      };

      const ev1 = await dispatchPaste(tree, [file('pasted.txt', 4)]);
      expect(ev1.defaultPrevented).toBe(true);
      expect(uploads()).toEqual([['/home/u/src/sub/pasted.txt', false]]);

      // Focusing a file row pastes into its parent directory (/home/u/src).
      FakeUpload.reset();
      await act(async () => host.querySelector<HTMLElement>('.files-row[data-path="/home/u/src/a.txt"]')!.click());
      await act(async () => settle());
      await dispatchPaste(tree, [file('sibling.txt', 4)]);
      expect(uploads()).toEqual([['/home/u/src/sibling.txt', false]]);

      // Pasting inside an inline edit input does not trigger file upload.
      FakeUpload.reset();
      await act(async () => tree.dispatchEvent(new KeyboardEvent('keydown', { key: 'F2', bubbles: true })));
      const input = host.querySelector<HTMLInputElement>('.files-row input')!;
      const evInput = await dispatchPaste(input, [file('ignored.txt', 4)]);
      expect(evInput.defaultPrevented).toBe(false);
      expect(uploads()).toEqual([]);

      // Earlier in-app copy does not block pasting newly copied OS files via Cmd/Ctrl+V.
      FakeUpload.reset();
      await act(async () => setClipboard({ m: 'm', paths: ['/home/u/src/a.txt'], cut: false }));
      const keyV = new KeyboardEvent('keydown', { key: 'v', metaKey: true, ctrlKey: true, bubbles: true, cancelable: true });
      await act(async () => tree.dispatchEvent(keyV));
      expect(keyV.defaultPrevented).toBe(false);
      await dispatchPaste(tree, [file('os-newer.txt', 4)]);
      expect(uploads()).toEqual([['/home/u/src/os-newer.txt', false]]);

      // In-app copy event writes marker so an older OS file copy does not shadow it.
      FakeUpload.reset();
      const written: Record<string, string> = {};
      const copyEv = new Event('copy', { bubbles: true, cancelable: true });
      Object.defineProperty(copyEv, 'clipboardData', {
        value: {
          setData: (type: string, val: string) => {
            written[type] = val;
          },
        },
      });
      await act(async () => tree.dispatchEvent(copyEv));
      expect(copyEv.defaultPrevented).toBe(true);
      // The explorers' marker, and the rows as objects (a terminal or a chat
      // pastes them as their drop does) with their paths as text.
      const markerTypes = Object.keys(written);
      expect(markerTypes).toHaveLength(3);
      expect(written['text/plain']).toMatch(/^\/home\/u\/src\//);

      const pasteWithMarker = new Event('paste', { bubbles: true, cancelable: true });
      Object.defineProperty(pasteWithMarker, 'clipboardData', {
        value: {
          types: [...markerTypes, 'Files'],
          getData: (type: string) => written[type] ?? '',
          files: [file('stale-os.txt', 4)],
          items: [],
        },
      });
      await act(async () => tree.dispatchEvent(pasteWithMarker));
      await act(async () => settle());
      expect(pasteWithMarker.defaultPrevented).toBe(true);
      expect(uploads()).toEqual([]);
      expect(mutations.length).toBeGreaterThan(0);
      mutations.length = 0;
      // A newer cut must not be acted on by a paste of the previous copy.
      await act(async () => clip('m', ['/other/b.txt'], true, () => false, { setData: () => {} } as unknown as DataTransfer));
      const current = useFileClipboard.getState();
      expect(current?.cut).toBe(true);
      const textPaste = new Event('paste', { bubbles: true, cancelable: true });
      Object.defineProperty(textPaste, 'clipboardData', {
        value: { types: ['text/plain'], getData: () => '/other/b.txt', files: [], items: [] },
      });
      for (const event of [pasteWithMarker, new Event('paste', { bubbles: true, cancelable: true }), textPaste]) {
        await act(async () => tree.dispatchEvent(event));
        await act(settle);
        expect(mutations).toEqual([]);
        expect(useFileClipboard.getState()).toBe(current);
      }
    });
  });
});

describe('dragging rows out of the page', () => {
  it('downloads a file as itself and anything else as a zip', () => {
    const isDir = (p: string) => p.endsWith('dir');
    const url = (paths: string[]) => dragOutUrl('m', paths, isDir)!;
    expect(url(['/r/a:b.txt'])).toBe(`application/octet-stream:a_b.txt:${location.origin}/api/m/m/download?path=%2Fr%2Fa%3Ab.txt`);
    expect(url(['/r/dir']).split(':')[1]).toBe('dir.zip');
    expect(url(['/r/x/a', '/r/y/b']).split(':')[1]).toBe('r.zip');
    expect(url(['/a', '/b']).split(':')[1]).toBe('download.zip');
  });
});
