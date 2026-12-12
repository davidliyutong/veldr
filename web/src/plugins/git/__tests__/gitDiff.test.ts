// @vitest-environment jsdom
//
// The Git plugin's diff pane (plugins/git/DiffPane.tsx) with Monaco
// replaced: which versions each mode compares, staging and unstaging the
// selected ranges and the changes the gutter is beside as patches, how
// diffs show (the settings their toolbar sets), and saving the working
// tree's side through the file explorer's save.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

vi.mock('../../../lib/conn', () => ({ conn: { setTheme: () => {}, send: () => {}, connected: true } }));

/** Monaco's model gives every line one ending: CRLF when more than half
 * have a CR, else LF. */
const monacoText = (v: string) => {
  const cr = (v.match(/\r/g) ?? []).length;
  const all = (v.match(/\r\n|\r|\n/g) ?? []).length;
  return v.replace(/\r\n|\r|\n/g, cr > all / 2 ? '\r\n' : '\n');
};

/** A URI as Monaco writes it: the query encoded, the fragment last. */
const fakeUri = (o: { scheme: string; path: string; query?: string; fragment?: string }) => ({
  ...o,
  toString: () => `${o.scheme}:${o.path}${o.query ? `?${encodeURIComponent(o.query)}` : ''}${o.fragment ? `#${o.fragment}` : ''}`,
});

class FakeModel {
  version = 1;
  private listeners: Array<() => void> = [];
  constructor(
    public value = '',
    public uri?: ReturnType<typeof fakeUri>,
  ) {}
  getValue() {
    return this.value;
  }
  setValue(v: string) {
    this.value = monacoText(v);
    this.version++;
    this.listeners.forEach((l) => l());
  }
  getAlternativeVersionId() {
    return this.version;
  }
  onDidChangeContent(l: () => void) {
    this.listeners.push(l);
  }
  dispose() {}
}

const side = () => ({
  selections: [] as { startLineNumber: number; endLineNumber: number; endColumn: number; startColumn?: number }[],
  commands: [] as Array<() => void>,
  actions: [] as Array<{ id: string; label: string; keybindings?: number[]; run(): void }>,
  focusListener: undefined as (() => void) | undefined,
  scrollListeners: [] as Array<(e: { scrollTop: number; scrollLeft: number }) => void>,
  scrollTop: 0,
  scrollLeft: 0,
  readOnly: undefined as boolean | undefined,
  onKeyDown(
    f: (e: { equals(k: number): boolean; browserEvent: { repeat: boolean }; preventDefault(): void; stopPropagation(): void }) => void,
  ) {
    this.commands.push(() =>
      f({ equals: (k) => k === (2048 | 49), browserEvent: { repeat: false }, preventDefault() {}, stopPropagation() {} }),
    );
    return { dispose() {} };
  },
  addAction(a: { id: string; label: string; keybindings?: number[]; run(): void }) {
    this.actions.push(a);
    return { dispose() {} };
  },
  onDidFocusEditorText(f: () => void) {
    this.focusListener = f;
  },
  onDidScrollChange(f: (e: { scrollTop: number; scrollLeft: number }) => void) {
    this.scrollListeners.push(f);
    return {
      dispose: () => {
        const i = this.scrollListeners.indexOf(f);
        if (i >= 0) this.scrollListeners.splice(i, 1);
      },
    };
  },
  getScrollTop() {
    return this.scrollTop;
  },
  setScrollTop(v: number) {
    this.scrollTop = v;
  },
  getScrollLeft() {
    return this.scrollLeft;
  },
  setScrollLeft(v: number) {
    this.scrollLeft = v;
  },
  emitScroll(top: number, left = 0) {
    this.scrollTop = top;
    this.scrollLeft = left;
    this.scrollListeners.forEach((l) => l({ scrollTop: top, scrollLeft: left }));
  },
  getSelections() {
    return this.selections;
  },
  // The hunk toolbar (DiffPane.tsx) follows the cursor, at a line in view.
  cursorListeners: [] as Array<() => void>,
  onDidChangeCursorPosition(f: () => void) {
    this.cursorListeners.push(f);
    return { dispose() {} };
  },
  getScrolledVisiblePosition() {
    return { top: 20, left: 0, height: 18 };
  },
  getDomNode() {
    const el = document.createElement('div');
    el.getBoundingClientRect = () => ({
      top: 0,
      left: 0,
      right: 400,
      bottom: 400,
      width: 400,
      height: 400,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    return el;
  },
  updateOptions(o: { readOnly?: boolean }) {
    this.readOnly = o.readOnly;
  },
  focus() {},
});

const editor = {
  model: undefined as { original: FakeModel; modified: FakeModel } | undefined,
  lineChanges: [] as unknown[],
  modifiedSide: side(),
  originalSide: side(),
  diffListener: undefined as (() => void) | undefined,
  opts: {} as Record<string, unknown>,
  setModel(m: { original: FakeModel; modified: FakeModel }) {
    this.model = m;
  },
  getModel() {
    return this.model;
  },
  getModifiedEditor() {
    return this.modifiedSide;
  },
  getOriginalEditor() {
    return this.originalSide;
  },
  onDidUpdateDiff(f: () => void) {
    this.diffListener = f;
  },
  getLineChanges() {
    return this.lineChanges;
  },
  goToDiff() {},
  updateOptions(o: Record<string, unknown>) {
    Object.assign(this.opts, o);
  },
  dispose() {},
};
const monaco = {
  Uri: { from: fakeUri },
  KeyMod: { CtrlCmd: 2048, Alt: 512 },
  KeyCode: { KeyS: 49, KeyZ: 56 },
  editor: { getModel: () => null, createModel: (_v: string, _l: unknown, uri: ReturnType<typeof fakeUri>) => new FakeModel('', uri) },
};
vi.mock('../../monaco', () => ({
  setLanguage: vi.fn(),
  addDiffGutterActions: vi.fn(async () => {}),
  createDiffEditor: vi.fn(async (_el: HTMLElement, o: Record<string, unknown>) => {
    editor.opts = { ...o };
    editor.modifiedSide.scrollTop = 0;
    editor.modifiedSide.scrollLeft = 0;
    editor.originalSide.scrollTop = 0;
    editor.originalSide.scrollLeft = 0;
    return { monaco, editor };
  }),
}));

// The editors' menus' items the pane adds (the selected change's).
const menuItems = vi.hoisted(() => new Map<unknown, () => unknown[]>());
vi.mock('../../monacoMenu', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../monacoMenu')>()),
  addEditorMenuItems: (e: unknown, items: () => unknown[]) => {
    menuItems.set(e, items);
    return () => menuItems.delete(e);
  },
}));

import { useStore } from '../../../state/store';
import { terms } from '../../../state/terms';
import * as L from '../../../term/layout';
import type { MachineState } from '../../../lib/machine';
import { t } from '../../../i18n';
import { DiffPane, diffScrollKey, diffScrollStore, diffTitle, followed, modeFields, modeItems, sideSpecs } from '../DiffPane';
import { FileExplorerService, type FileExplorerApi, type FileStatEntry, type FileWriteExpect } from '../../platform';
import { refresh, repoKey, useGit } from '../state';
import type { StatusFile } from '../api';
import type { DiffView } from '../ops';
import { applySettings, useSettings } from '../../../settings';
import { MIXED_LINE_ENDINGS } from '../../../eol';
import { addDiffGutterActions, createDiffEditor, type DiffGutterAction } from '../../monaco';
import { DIFF_FOLD, DIFF_INLINE, DIFF_WORD_WRAP, resetDiffPrefs } from '../diffPrefs';
import { settle } from '../../../__tests__/fakeTerms';
import { withService } from '../../../__tests__/fixtures';
import { useDialog } from '../../../dialog';
import { isItem, type MenuEntry } from '../../../contextMenu';
import { gitPlugin } from '../index';

const ROOT = '/r';
/** The versions of f.txt by source ("source:path" for another file). */
const original: Record<string, { text: string; mtime?: number; submodule?: boolean; commit?: string }> = {
  index: { text: 'a\nb\nc\n' },
  worktree: { text: 'a\nB\nc\nD\n', mtime: 5000 },
  head: { text: 'a\nb\n' },
  abc1234: { text: 'new\n' },
  'abc1234^1': { text: 'old\n' },
};
let blobs: Record<string, { text: string; mtime?: number; submodule?: boolean; commit?: string }> = { ...original };

describe('DiffPane', () => {
  let host: HTMLDivElement;
  let root: Root;
  const posts: Array<{ path: string; body: unknown; q?: URLSearchParams }> = [];
  const gets: string[] = [];
  /** Settings saved, and whether the hub refuses them (a viewer). */
  const puts: unknown[] = [];
  let refuse = false;
  /** Blob reads of a path wait for its promise. */
  let holds: Record<string, Promise<void>> = {};
  let statusFiles: StatusFile[] = [];
  let statEntries: FileStatEntry[] | undefined;
  const writes: Array<{ m: string; path: string; text: string; expect: FileWriteExpect }> = [];
  const statCalls: string[][] = [];
  withService(
    FileExplorerService,
    () =>
      ({
        write: async (m: string, path: string, text: string, expect: FileWriteExpect) => {
          writes.push({ m, path, text, expect });
          return { entry: { path, exists: true, size: text.length, mtime: 6000 } };
        },
        stat: async (_m: string, paths: string[]) => {
          statCalls.push(paths);
          return statEntries ?? [];
        },
        fileMenuEntries: () => [],
      }) as unknown as FileExplorerApi,
  );
  const flush = async () => {
    for (let i = 0; i < 4; i++) await act(async () => settle());
  };
  const render = async (view: Record<string, unknown>) => {
    await act(async () =>
      root.render(
        createElement(DiffPane, {
          m: 'm',
          pane: 'view:d1',
          view: { id: 'd1', plugin: 'git', kind: 'diff', repo: ROOT, path: 'f.txt', ...view },
          focused: true,
        }),
      ),
    );
    await flush();
  };
  const button = (label: string) =>
    [...host.querySelectorAll<HTMLButtonElement>('button')].find(
      (b) => b.title === label || b.getAttribute('aria-label') === label || b.textContent?.trim() === label,
    );
  /** Selects lines of the right side, as the cursor moving there does. */
  const select = async (sel: typeof editor.modifiedSide.selections) => {
    editor.modifiedSide.selections = sel;
    await act(async () => editor.modifiedSide.cursorListeners.forEach((l) => l()));
  };
  /** A button of the toolbar beside the selected change. */
  const hunk = (what: 'stage' | 'unstage' | 'discard') => host.querySelector<HTMLButtonElement>(`[data-hunk-bar] [data-hunk="${what}"]`);

  beforeEach(() => {
    posts.length = 0;
    gets.length = 0;
    writes.length = 0;
    statCalls.length = 0;
    blobs = { ...original };
    holds = {};
    statusFiles = [];
    statEntries = undefined;
    diffScrollStore.clear();
    editor.model = undefined;
    editor.lineChanges = [];
    editor.modifiedSide = side();
    editor.originalSide = side();
    useGit.setState({ repos: {} });
    puts.length = 0;
    refuse = false;
    resetDiffPrefs();
    useSettings.setState((st) => {
      const values = { ...st.values };
      delete values[DIFF_FOLD];
      delete values[DIFF_INLINE];
      delete values[DIFF_WORD_WRAP];
      return { values };
    });
    vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
      const url = new URL(input, 'http://x');
      const action = url.pathname.split('/').pop()!;
      if (init?.method === 'PUT') {
        puts.push(JSON.parse(String(init.body)));
        return refuse ? new Response(JSON.stringify({ error: 'forbidden' }), { status: 403 }) : new Response('{}');
      }
      if (init?.method === 'POST') {
        const body = action === 'write' ? new TextDecoder().decode(init.body as Uint8Array) : JSON.parse(String(init.body));
        posts.push({ path: url.pathname, body, q: url.searchParams });
        if (action === 'write')
          return new Response(JSON.stringify({ entry: { path: url.searchParams.get('path'), exists: true, size: 3, mtime: 6000 } }));
        if (action === 'stat' && statEntries) return new Response(JSON.stringify({ entries: statEntries }));
        return new Response('{}');
      }
      if (action === 'blob') {
        const q = url.searchParams;
        const k = q.get('source')! + (q.get('parent') ? `^${q.get('parent')}` : '');
        gets.push(`${k}:${q.get('path')}`);
        const b = q.get('path') === 'f.txt' ? blobs[k] : blobs[`${k}:${q.get('path')}`];
        const body = JSON.stringify(
          b
            ? {
                exists: true,
                text: b.text,
                size: b.text.length,
                mtime: b.mtime,
                ...(b.submodule ? { submodule: true, commit: b.commit } : {}),
              }
            : { exists: false, text: '', size: 0 },
        );
        await holds[q.get('path')!];
        return new Response(body);
      }
      if (action === 'status') return new Response(JSON.stringify({ ahead: 0, behind: 0, files: statusFiles }));
      if (action === 'repo') return new Response(JSON.stringify({ root: ROOT, ahead: 0, behind: 0, remotes: [] }));
      return new Response(JSON.stringify({ token: 't' }));
    });
    const s = useStore.getState();
    s.setViewOnly(false);
    s.setMachines([{ id: 'm', label: 'm', kind: 'ssh', status: 'ready', info: { home: '/home/u' } } as unknown as MachineState]);
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });

  it('compares the index with the working tree, editable', async () => {
    await render({ mode: 'worktree' });
    expect(editor.model!.original.getValue()).toBe('a\nb\nc\n');
    expect(editor.model!.modified.getValue()).toBe('a\nB\nc\nD\n');
    expect(editor.opts.readOnly).toBe(false);
    expect(diffTitle({ repo: ROOT, path: 'd/f.txt', mode: 'worktree' })).toBe(t('git.diff.worktreeTitle', { name: 'f.txt' }));
  });

  it('stages the selected ranges as a patch into the index', async () => {
    await render({ mode: 'worktree' });
    editor.lineChanges = [
      { originalStartLineNumber: 2, originalEndLineNumber: 2, modifiedStartLineNumber: 2, modifiedEndLineNumber: 2 },
      { originalStartLineNumber: 3, originalEndLineNumber: 0, modifiedStartLineNumber: 4, modifiedEndLineNumber: 4 },
    ];
    await act(async () => editor.diffListener!());
    await select([{ startLineNumber: 4, endLineNumber: 4, endColumn: 2 }]);
    await act(async () => hunk('stage')!.click());
    await flush();
    const apply = posts.find((p) => p.path.endsWith('/applyPatch'))!;
    expect(apply.body).toEqual({
      patch: 'diff --git a/f.txt b/f.txt\n--- a/f.txt\n+++ b/f.txt\n@@ -1,3 +1,4 @@\n a\n b\n c\n+D\n',
      cached: true,
      repo: ROOT,
    });
  });

  // The change the cursor is in (no selection): the toolbar beside it
  // stages or discards that change, and the editor's menu has the same.
  it('stages the change the cursor is in from the toolbar beside it, the editor’s menu offering it too', async () => {
    await render({ mode: 'worktree' });
    editor.lineChanges = [
      { originalStartLineNumber: 2, originalEndLineNumber: 2, modifiedStartLineNumber: 2, modifiedEndLineNumber: 2 },
      { originalStartLineNumber: 3, originalEndLineNumber: 0, modifiedStartLineNumber: 4, modifiedEndLineNumber: 4 },
    ];
    await act(async () => editor.diffListener!());
    // A line no change touches: no toolbar.
    await select([{ startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 1 }]);
    expect(host.querySelector('[data-hunk-bar]')).toBeNull();
    await select([{ startLineNumber: 4, startColumn: 1, endLineNumber: 4, endColumn: 1 }]);
    expect(hunk('stage')!.textContent).toBe(t('git.diff.stageChange'));
    expect(hunk('discard')!.textContent).toBe(t('git.diff.discardChange'));
    const menu = menuItems.get(editor.modifiedSide)!() as MenuEntry[];
    expect(menu.filter(isItem).map((e) => e.label)).toEqual([t('git.diff.stageChange'), t('git.diff.discardChange')]);
    await act(async () => hunk('stage')!.click());
    await flush();
    const patch = (posts.find((p) => p.path.endsWith('/applyPatch'))!.body as { patch: string }).patch;
    expect(patch).toContain('+D\n');
    expect(patch).not.toContain('+B');
  });

  it('switches between its modes in its header, a commit’s and a compare’s once it has their revisions', async () => {
    const d = { repo: ROOT, path: 'f.txt' };
    expect(modeItems({ ...d, mode: 'worktree' }).map((i) => [i.value, !!i.disabledReason])).toEqual([
      ['worktree', false],
      ['staged', false],
      ['commit', true],
      ['compare', true],
    ]);
    expect(modeItems({ ...d, mode: 'compare', rev: 'abc1234', rev2: 'def5678' }).map((i) => i.description)).toEqual([
      undefined,
      undefined,
      'abc1234',
      'abc1234 ↔ def5678',
    ]);
    // The status says what the working tree and the index have of the file.
    expect(modeFields('staged', { path: 'f.txt', orig: 'old.txt', x: 'R', y: '.', kind: 'renamed' })).toEqual({
      mode: 'staged',
      untracked: undefined,
      orig: 'old.txt',
    });
    expect(modeFields('worktree', { path: 'f.txt', x: '?', y: '?', kind: 'untracked' })).toEqual({ mode: 'worktree', untracked: true });
    // A commit's rename: its left path is kept aside while the index or the
    // working tree shows, the index's own rename meanwhile, and comes back
    // with the commit.
    const renamed: StatusFile = { path: 'f.txt', orig: 'index-old.txt', x: 'R', y: '.', kind: 'renamed' };
    const at = (fields: Record<string, unknown>) => ({ repo: ROOT, path: 'f.txt', rev: 'abc1234', ...fields }) as unknown as DiffView;
    const commit = at({ mode: 'commit', orig: 'old.txt' });
    const staged = modeFields('staged', renamed, commit);
    expect(staged).toEqual({ mode: 'staged', orig: 'index-old.txt', revOrig: 'old.txt' });
    const worktree = modeFields('worktree', undefined, at(staged));
    expect(worktree).toEqual({ mode: 'worktree', revOrig: 'old.txt' });
    const back = modeFields('commit', undefined, at(worktree));
    expect(back).toEqual({ mode: 'commit', orig: 'old.txt' });
    expect(sideSpecs(at(back)).left?.path).toBe('old.txt');
    // Between a commit and a compare the revisions' rename stays.
    expect(modeFields('compare', undefined, commit)).toEqual({ mode: 'compare', orig: 'old.txt' });
    await render({ mode: 'commit', rev: 'abc1234' });
    const mutate = vi.spyOn(terms, 'mutate').mockImplementation(() => true);
    try {
      await act(async () => host.querySelector<HTMLButtonElement>('.git-diff-mode')!.click());
      const row = [...document.querySelectorAll<HTMLElement>('.picker-row')].find((r) => r.textContent === t('git.diff.mode.worktree'))!;
      await act(async () => row.click());
      const change = mutate.mock.calls.at(-1)![1];
      const view = { id: 'd1', plugin: 'git', kind: 'diff', repo: ROOT, path: 'f.txt', mode: 'commit', rev: 'abc1234' };
      const layout = {
        version: 2,
        selected: 0,
        workspaces: [{ id: 'w1w1w1w1', name: 'w', cwd: '', selected: 0, tabs: [{ root: { view }, focused: 'view:d1' }] }],
      } as unknown as L.Layout;
      const leaf = L.findLeaf(change(layout), 'view:d1');
      // The revision stays, to come back to the commit.
      expect(leaf && L.isPluginLeaf(leaf) && leaf.view).toMatchObject({ mode: 'worktree', rev: 'abc1234' });
    } finally {
      mutate.mockRestore();
    }
  });

  it('unstages the selected ranges from the index (HEAD left)', async () => {
    await render({ mode: 'staged' });
    expect(editor.model!.original.getValue()).toBe('a\nb\n');
    expect(editor.model!.modified.getValue()).toBe('a\nb\nc\n');
    expect(editor.opts.readOnly).toBe(true);
    editor.lineChanges = [{ originalStartLineNumber: 2, originalEndLineNumber: 0, modifiedStartLineNumber: 3, modifiedEndLineNumber: 3 }];
    await act(async () => editor.diffListener!());
    await select([{ startLineNumber: 3, endLineNumber: 3, endColumn: 1 }]);
    await act(async () => hunk('unstage')!.click());
    await flush();
    const apply = posts.find((p) => p.path.endsWith('/applyPatch'))!;
    expect(apply.body).toEqual({
      patch: 'diff --git a/f.txt b/f.txt\n--- a/f.txt\n+++ b/f.txt\n@@ -1,3 +1,2 @@\n a\n b\n-c\n',
      cached: true,
      repo: ROOT,
    });
  });

  it('shows a commit against its parent and a compare', async () => {
    await render({ mode: 'commit', rev: 'abc1234' });
    expect(gets).toEqual(expect.arrayContaining(['abc1234^1:f.txt', 'abc1234:f.txt']));
    expect(editor.model!.original.getValue()).toBe('old\n');
    expect(editor.model!.modified.getValue()).toBe('new\n');
    await select([{ startLineNumber: 1, endLineNumber: 1, endColumn: 2 }]);
    expect(hunk('stage')).toBeNull();
  });

  // Unsaved text keeps the right side it was edited from: after the
  // repository changed (the left side read again), a save still names
  // the version loaded, so the machine refuses it if the file changed.
  it('saves unsaved text against the version it was edited from', async () => {
    await render({ mode: 'worktree' });
    await act(async () => editor.model!.modified.setValue('mine\n'));
    blobs.worktree = { text: 'theirs\n', mtime: 7000 };
    blobs.index = { text: 'staged\n' };
    const k = repoKey('m', ROOT);
    await act(async () => useGit.setState((s) => ({ repos: { ...s.repos, [k]: { ...s.repos[k], version: s.repos[k].version + 1 } } })));
    await flush();
    expect(editor.model!.original.getValue()).toBe('staged\n');
    expect(editor.model!.modified.getValue()).toBe('mine\n');
    await act(async () => editor.modifiedSide.commands[0]());
    await flush();
    expect(writes.at(-1)).toMatchObject({ path: '/r/f.txt', text: 'mine\n', expect: { mtime: 5000, size: 'a\nB\nc\nD\n'.length } });
  });

  // Reload never drops unsaved text without asking (doc 28): cancel keeps
  // it, Don't Save reads the file again.
  it('asks before Reload drops unsaved text', async () => {
    await render({ mode: 'worktree' });
    await act(async () => editor.model!.modified.setValue('mine\n'));
    await flush();
    const reads = gets.length;
    await act(async () => button(t('git.diff.reload'))!.click());
    let req = useDialog.getState().current as { kind: string; title: string; resolve(ok: boolean, c?: boolean, alt?: boolean): void };
    expect(req.title).toBe(t('git.diff.reloadTitle', { name: 'f.txt' }));
    await act(async () => req.resolve(false));
    await flush();
    expect(editor.model!.modified.getValue()).toBe('mine\n');
    expect(gets.length).toBe(reads);
    await act(async () => button(t('git.diff.reload'))!.click());
    req = useDialog.getState().current as typeof req;
    await act(async () => req.resolve(false, false, true));
    await flush();
    expect(editor.model!.modified.getValue()).toBe('a\nB\nc\nD\n');
    expect(writes).toHaveLength(0);
  });

  it('offers the file’s actions in the header’s and tab’s menu', async () => {
    useStore.getState().setViewOnly(false);
    const labels = (v: Record<string, unknown>) =>
      gitPlugin.paneViews!.diff.menu!('m', { id: 'd1', plugin: 'git', kind: 'diff', repo: ROOT, path: 'f.txt', ...v })
        .filter(isItem)
        .map((e) => e.label);
    expect(labels({ mode: 'worktree' }).slice(0, 2)).toEqual([t('git.diff.stageFile'), t('git.discard')]);
    expect(labels({ mode: 'staged' })[0]).toBe(t('git.diff.unstageFile'));
    expect(labels({ mode: 'commit', rev: 'abc' })).not.toContain(t('git.diff.stageFile'));
    useStore.getState().setViewOnly(true);
    expect(labels({ mode: 'worktree' })).not.toContain(t('git.discard'));
    useStore.getState().setViewOnly(false);
  });

  // Switching files fast: the earlier file's answer comes last and is
  // dropped.
  it('shows the file it shows now after a fast switch', async () => {
    blobs['worktree:g.txt'] = { text: 'g\n', mtime: 1 };
    blobs['index:g.txt'] = { text: 'g0\n' };
    let release!: () => void;
    holds['f.txt'] = new Promise<void>((r) => (release = r));
    await render({ mode: 'worktree' });
    await render({ mode: 'worktree', path: 'g.txt' });
    expect(editor.model!.modified.getValue()).toBe('g\n');
    await act(async () => release());
    await flush();
    expect(editor.model!.modified.getValue()).toBe('g\n');
    expect(editor.model!.original.getValue()).toBe('g0\n');
  });

  // An edit of a file already changed moves its entry in the status (its
  // time and size): the diff reads it again.
  it('reads the working tree again when its file was edited again', async () => {
    statusFiles = [{ path: 'f.txt', x: '.', y: 'M', kind: 'changed', mtime: 5000, size: 8 }];
    await render({ mode: 'worktree' });
    blobs.worktree = { text: 'edited again\n', mtime: 9000 };
    statusFiles = [{ path: 'f.txt', x: '.', y: 'M', kind: 'changed', mtime: 9000, size: 13 }];
    await act(async () => refresh('m', ROOT, { fresh: true }));
    await flush();
    expect(editor.model!.modified.getValue()).toBe('edited again\n');
    expect(followed(1, { repo: ROOT, path: 'f.txt', mode: 'staged' }, statusFiles)).toBe('1');
    expect(followed(1, { repo: ROOT, path: 'x', mode: 'worktree' }, statusFiles)).toBe('1\u0000-');
  });

  // Staging ranges of a file that changed on disk since it was read would
  // stage lines that are not there: the diff is read again instead.
  it('reads the file again instead of staging ranges of an older version', async () => {
    await render({ mode: 'worktree' });
    editor.lineChanges = [{ originalStartLineNumber: 2, originalEndLineNumber: 2, modifiedStartLineNumber: 2, modifiedEndLineNumber: 2 }];
    await act(async () => editor.diffListener!());
    await select([{ startLineNumber: 2, endLineNumber: 2, endColumn: 2 }]);
    blobs.worktree = { text: 'a\nX\nc\nD\n', mtime: 8000 };
    await act(async () => hunk('stage')!.click());
    await flush();
    expect(posts.find((p) => p.path.endsWith('/applyPatch'))).toBeUndefined();
    expect(editor.model!.modified.getValue()).toBe('a\nX\nc\nD\n');
    // Read again, the ranges stage.
    await act(async () => hunk('stage')!.click());
    await flush();
    expect(posts.find((p) => p.path.endsWith('/applyPatch'))).toBeDefined();
  });

  it('unstages a rename with its old path', async () => {
    await render({ mode: 'staged', orig: 'old.txt' });
    await act(async () => button(t('git.diff.unstageFile'))!.click());
    await flush();
    const p = posts.find((x) => x.path.endsWith('/unstage'))!;
    expect(p.body).toEqual({ paths: ['f.txt', 'old.txt'], repo: ROOT });
  });

  it('saves the working tree with the version it loaded', async () => {
    await render({ mode: 'worktree' });
    await act(async () => editor.model!.modified.setValue('a\n'));
    await act(async () => editor.modifiedSide.commands[0]());
    await flush();
    expect(writes.at(-1)).toEqual({
      m: 'm',
      path: '/r/f.txt',
      text: 'a\n',
      expect: { mtime: 5000, size: 'a\nB\nc\nD\n'.length },
    });
  });

  // How diffs show is the UI's settings (owner ui: the client's own hub
  // keeps them), which the toolbar's buttons set for every diff, in every
  // window and after a restart.
  it('shows diffs as the settings say, which its buttons set for every diff', async () => {
    const created = () => vi.mocked(createDiffEditor).mock.calls.at(-1)![1] as Record<string, unknown>;
    const pressed = () => button(t('git.diff.fold'))!.getAttribute('aria-pressed');
    await render({ mode: 'worktree' });
    expect(created()).toMatchObject({ renderSideBySide: true, hideUnchangedRegions: { enabled: true } });
    expect(pressed()).toBe('true');
    await act(async () => button(t('git.diff.fold'))!.click());
    await act(async () => button(t('git.diff.inline'))!.click());
    await flush();
    expect(editor.opts).toMatchObject({ renderSideBySide: false, hideUnchangedRegions: { enabled: false } });
    expect(puts).toEqual([
      { key: DIFF_FOLD, value: false },
      { key: DIFF_INLINE, value: true },
    ]);
    expect(useSettings.getState().values[DIFF_FOLD]?.value).toBe(false);

    // Another diff, opened after this one closed, is made as chosen.
    await act(async () => root.unmount());
    root = createRoot(host);
    await render({ mode: 'staged' });
    expect(created()).toMatchObject({ renderSideBySide: false, hideUnchangedRegions: { enabled: false } });
    expect(pressed()).toBe('false');
    expect(button(t('git.diff.sideBySide'))).toBeDefined();

    // A change made in another window reaches the open diff as the hub pushes it.
    await act(async () => applySettings({ values: { ...useSettings.getState().values, [DIFF_FOLD]: { value: true, source: 'global' } } }));
    expect(editor.opts).toMatchObject({ hideUnchangedRegions: { enabled: true } });
    expect(pressed()).toBe('true');

    // A change the hub refuses (a viewer's) holds in this window.
    refuse = true;
    await act(async () => button(t('git.diff.fold'))!.click());
    await flush();
    expect(useSettings.getState().values[DIFF_FOLD]?.value).toBe(true);
    expect(editor.opts).toMatchObject({ hideUnchangedRegions: { enabled: false } });
    expect(pressed()).toBe('false');
  });

  it('toggles diff soft-wrap via toolbar button, Alt+Z on both sides, and git.diffWordWrap setting', async () => {
    const created = () => vi.mocked(createDiffEditor).mock.calls.at(-1)![1] as Record<string, unknown>;
    const wrapBtn = () => button(t('git.diff.wordWrap'))!;
    await render({ mode: 'worktree' });
    expect(created()).toMatchObject({ diffWordWrap: 'off' });
    expect(wrapBtn().getAttribute('aria-pressed')).toBe('false');

    // Toolbar button turns diffWordWrap on and persists git.diffWordWrap.
    await act(async () => wrapBtn().click());
    await flush();
    expect(editor.opts).toMatchObject({ diffWordWrap: 'on' });
    expect(wrapBtn().getAttribute('aria-pressed')).toBe('true');
    expect(puts).toEqual([{ key: DIFF_WORD_WRAP, value: true }]);
    expect(useSettings.getState().values[DIFF_WORD_WRAP]?.value).toBe(true);

    // Alt+Z Monaco action is registered on both modified and original sides and toggles wrap.
    const modAction = editor.modifiedSide.actions.find((a) => a.label === t('git.diff.wordWrap'))!;
    const origAction = editor.originalSide.actions.find((a) => a.label === t('git.diff.wordWrap'))!;
    expect(modAction).toBeDefined();
    expect(origAction).toBeDefined();
    expect(modAction.keybindings).toEqual([monaco.KeyMod.Alt | monaco.KeyCode.KeyZ]);
    expect(origAction.keybindings).toEqual([monaco.KeyMod.Alt | monaco.KeyCode.KeyZ]);

    await act(async () => modAction.run());
    await flush();
    expect(editor.opts).toMatchObject({ diffWordWrap: 'off' });
    expect(wrapBtn().getAttribute('aria-pressed')).toBe('false');

    await act(async () => origAction.run());
    await flush();
    expect(editor.opts).toMatchObject({ diffWordWrap: 'on' });
    expect(wrapBtn().getAttribute('aria-pressed')).toBe('true');

    // Newly opened diff picks up persisted git.diffWordWrap setting.
    await act(async () => root.unmount());
    root = createRoot(host);
    await render({ mode: 'staged' });
    expect(created()).toMatchObject({ diffWordWrap: 'on' });
    expect(wrapBtn().getAttribute('aria-pressed')).toBe('true');

    // Pushed setting update from another window updates the open diff.
    await act(async () =>
      applySettings({ values: { ...useSettings.getState().values, [DIFF_WORD_WRAP]: { value: false, source: 'global' } } }),
    );
    expect(editor.opts).toMatchObject({ diffWordWrap: 'off' });
    expect(wrapBtn().getAttribute('aria-pressed')).toBe('false');
  });

  // Monaco's gutter beside each change holds Revert; Stage (a diff of the
  // working tree) or Unstage (the index's) is beside it, side by side and
  // inline, and beside a selection of changes too.
  describe('the gutter beside changes', () => {
    const actions = () => vi.mocked(addDiffGutterActions).mock.calls.at(-1)![0] as DiffGutterAction[];
    const action = (id: string) => actions().find((a) => a.id.endsWith(id))!;
    const right = () => editor.model!.modified.uri!;
    const lines = (start: number, endExclusive: number) => ({ startLineNumber: start, endLineNumberExclusive: endExclusive });
    const shownBy = (a: DiffGutterAction) => a.modifiedUri.test(right().toString());

    it('stages the change it is beside', async () => {
      await render({ mode: 'worktree' });
      expect(editor.opts.renderGutterMenu).toBe(true);
      expect(shownBy(action('.git.stageChange'))).toBe(true);
      expect(shownBy(action('.git.unstageChange'))).toBe(false);
      expect(action('.git.stageChange')).toMatchObject({ title: t('git.diff.stageChange'), icon: 'add', menu: 'hunk' });
      // The line added at the end: the change the gutter is beside, whole.
      editor.lineChanges = [
        { originalStartLineNumber: 2, originalEndLineNumber: 2, modifiedStartLineNumber: 2, modifiedEndLineNumber: 2 },
        { originalStartLineNumber: 3, originalEndLineNumber: 0, modifiedStartLineNumber: 4, modifiedEndLineNumber: 4 },
      ];
      await act(async () => editor.diffListener!());
      await act(async () =>
        action('.git.stageChange').run({
          mapping: { original: lines(4, 4), modified: lines(4, 5) },
          originalUri: right(),
          modifiedUri: right(),
        } as never),
      );
      await flush();
      expect(posts.find((p) => p.path.endsWith('/applyPatch'))!.body).toEqual({
        patch: 'diff --git a/f.txt b/f.txt\n--- a/f.txt\n+++ b/f.txt\n@@ -1,3 +1,4 @@\n a\n b\n c\n+D\n',
        cached: true,
        repo: ROOT,
      });

      // Beside selected changes: the selected ranges of the right side.
      posts.length = 0;
      await select([{ startLineNumber: 2, endLineNumber: 2, endColumn: 2 }]);
      await act(async () =>
        action('.git.stageSelection').run({
          mapping: { original: lines(2, 3), modified: lines(2, 3) },
          originalUri: right(),
          modifiedUri: right(),
        } as never),
      );
      await flush();
      expect(posts.find((p) => p.path.endsWith('/applyPatch'))!.body).toEqual({
        patch: 'diff --git a/f.txt b/f.txt\n--- a/f.txt\n+++ b/f.txt\n@@ -1,3 +1,3 @@\n a\n-b\n+B\n c\n',
        cached: true,
        repo: ROOT,
      });
    });

    it('unstages the change it is beside from the index', async () => {
      await render({ mode: 'staged' });
      expect(shownBy(action('.git.unstageChange'))).toBe(true);
      expect(shownBy(action('.git.stageChange'))).toBe(false);
      await act(async () =>
        action('.git.unstageChange').run({
          mapping: { original: lines(3, 3), modified: lines(3, 4) },
          originalUri: right(),
          modifiedUri: right(),
        } as never),
      );
      await flush();
      expect(posts.find((p) => p.path.endsWith('/applyPatch'))!.body).toEqual({
        patch: 'diff --git a/f.txt b/f.txt\n--- a/f.txt\n+++ b/f.txt\n@@ -1,3 +1,2 @@\n a\n b\n-c\n',
        cached: true,
        repo: ROOT,
      });
    });

    it('offers neither for a commit, an untracked file or a viewer', async () => {
      await render({ mode: 'commit', rev: 'abc1234' });
      expect(actions().some(shownBy)).toBe(false);
      await act(async () => root.unmount());
      root = createRoot(host);
      await render({ mode: 'worktree', untracked: true });
      expect(actions().some(shownBy)).toBe(false);
      await act(async () => root.unmount());
      root = createRoot(host);
      await render({ mode: 'worktree' });
      await act(async () => useStore.getState().setViewOnly(true));
      expect(editor.opts.renderGutterMenu).toBe(false);
    });
  });

  // A file whose lines end in more than one way: Monaco shows them alike;
  // git.mixedLineEndings says what saves and range patches do.
  describe('mixed line endings', () => {
    const setMode = (v: string) =>
      act(async () => useSettings.setState((st) => ({ values: { ...st.values, [MIXED_LINE_ENDINGS]: { value: v, source: 'global' } } })));
    beforeEach(() => {
      blobs.index = { text: 'a\r\nb\nc\r\n' };
      blobs.worktree = { text: 'a\r\nB\nc\r\nD\n', mtime: 5000 };
    });
    afterEach(async () => {
      await setMode('keep');
    });
    const changes = [
      { originalStartLineNumber: 2, originalEndLineNumber: 2, modifiedStartLineNumber: 2, modifiedEndLineNumber: 2 },
      { originalStartLineNumber: 3, originalEndLineNumber: 0, modifiedStartLineNumber: 4, modifiedEndLineNumber: 4 },
    ];

    it('stages ranges from the files’ bytes and saves each line’s own ending', async () => {
      await render({ mode: 'worktree' });
      expect(editor.model!.modified.getValue()).toBe('a\nB\nc\nD\n');
      expect(host.querySelector('[data-notice="eol"]')?.textContent).toBe(t('git.diff.eol.keep', { name: 'f.txt' }));
      editor.lineChanges = changes;
      await act(async () => editor.diffListener!());
      await select([{ startLineNumber: 2, endLineNumber: 2, endColumn: 2 }]);
      await act(async () => hunk('stage')!.click());
      await flush();
      expect(posts.find((p) => p.path.endsWith('/applyPatch'))!.body).toEqual({
        patch: 'diff --git a/f.txt b/f.txt\n--- a/f.txt\n+++ b/f.txt\n@@ -1,3 +1,3 @@\n a\r\n-b\n+B\n c\r\n',
        cached: true,
        repo: ROOT,
      });
      await act(async () => editor.model!.modified.setValue('a\nB\nc\nD\nE\n'));
      await act(async () => editor.modifiedSide.commands[0]());
      await flush();
      expect(writes.at(-1)!.text).toBe('a\r\nB\nc\r\nD\nE\n');
    });

    it('saves the editor’s endings when told to unify them', async () => {
      await setMode('unify');
      await render({ mode: 'worktree' });
      expect(host.querySelector('[data-notice="eol"]')?.textContent).toBe(t('git.diff.eol.unify', { name: 'f.txt', eol: 'LF' }));
      await act(async () => editor.model!.modified.setValue('a\nB\nc\nD\nE\n'));
      await act(async () => editor.modifiedSide.commands[0]());
      await flush();
      expect(writes.at(-1)!.text).toBe('a\nB\nc\nD\nE\n');
    });

    it('is read-only when told, whole files still staged', async () => {
      await setMode('readOnly');
      await render({ mode: 'worktree' });
      expect(editor.modifiedSide.readOnly).toBe(true);
      expect(host.querySelector('[data-notice="eol"]')?.textContent).toBe(t('git.diff.eol.readOnly', { name: 'f.txt' }));
      editor.lineChanges = changes;
      await act(async () => editor.diffListener!());
      await select([{ startLineNumber: 2, endLineNumber: 2, endColumn: 2 }]);
      expect(hunk('stage')).toBeNull();
      await act(async () => button(t('git.diff.stageFile'))!.click());
      await flush();
      expect(writes).toHaveLength(0);
      expect(posts.find((p) => p.path.endsWith('/stage'))!.body).toEqual({ paths: ['f.txt'], repo: ROOT });
    });
  });

  describe('metadata optimization, submodule pointers, and scroll persistence', () => {
    it('checks filesApi.stat first on current() and reuses unchanged sides during hunk stage and unstage', async () => {
      statEntries = [{ path: `${ROOT}/f.txt`, exists: true, size: blobs.worktree.text.length, mtime: 5000 }];
      await render({ mode: 'worktree' });
      gets.length = 0;

      editor.lineChanges = [
        { originalStartLineNumber: 2, originalEndLineNumber: 2, modifiedStartLineNumber: 2, modifiedEndLineNumber: 2 },
        { originalStartLineNumber: 3, originalEndLineNumber: 0, modifiedStartLineNumber: 4, modifiedEndLineNumber: 4 },
      ];
      await act(async () => editor.diffListener!());
      await select([{ startLineNumber: 4, endLineNumber: 4, endColumn: 2 }]);
      await act(async () => hunk('stage')!.click());
      await flush();

      // Stat verified the worktree file without fetching worktree blob, and post-stage refresh only re-fetched index.
      expect(statCalls).toEqual([[`${ROOT}/f.txt`]]);
      expect(posts.some((p) => p.path.endsWith('/applyPatch'))).toBe(true);
      expect(gets).toEqual(['index:f.txt']);

      // When stat reports an updated mtime, current() detects the change without double-downloading the blob.
      gets.length = 0;
      posts.length = 0;
      statEntries = [{ path: `${ROOT}/f.txt`, exists: true, size: 10, mtime: 9000 }];
      blobs.worktree = { text: 'a\nX\nc\nD\n', mtime: 9000 };
      await act(async () => hunk('stage')!.click());
      await flush();
      expect(posts.some((p) => p.path.endsWith('/applyPatch'))).toBe(false);
      // Only one worktree blob fetch (during reload), never two.
      expect(gets.filter((g) => g === 'worktree:f.txt')).toHaveLength(1);
      expect(editor.model!.modified.getValue()).toBe('a\nX\nc\nD\n');

      // In staged mode, unstaging a hunk reuses unchanged HEAD and only re-fetches index.
      await act(async () => root.unmount());
      root = createRoot(host);
      gets.length = 0;
      posts.length = 0;
      await render({ mode: 'staged' });
      gets.length = 0;
      editor.lineChanges = [{ originalStartLineNumber: 2, originalEndLineNumber: 0, modifiedStartLineNumber: 3, modifiedEndLineNumber: 3 }];
      await act(async () => editor.diffListener!());
      await select([{ startLineNumber: 3, endLineNumber: 3, endColumn: 1 }]);
      await act(async () => hunk('unstage')!.click());
      await flush();
      expect(posts.some((p) => p.path.endsWith('/applyPatch'))).toBe(true);
      expect(gets).toEqual(['index:f.txt']);
    });

    it('short-circuits oversized non-media worktree files from status metadata without fetching blob', async () => {
      statusFiles = [{ path: 'huge.log', x: '.', y: 'M', kind: 'changed', size: 12 << 20, mtime: 5000 }];
      const k = repoKey('m', ROOT);
      useGit.setState({
        repos: { [k]: { status: { ahead: 0, behind: 0, files: statusFiles }, version: 1, refs: 1, readAt: Date.now() } },
      });
      blobs['index:huge.log'] = { text: 'small\n' };
      await render({ mode: 'worktree', path: 'huge.log' });
      expect(gets).toEqual(['index:huge.log']);
      expect(host.textContent).toContain(t('git.diff.tooLarge', { name: 'huge.log' }));
    });

    it('displays submodule commit-pointer diffs read-only without range staging', async () => {
      const sha1 = '1'.repeat(40);
      const sha2 = '2'.repeat(40);
      blobs['index:libs/sub'] = { text: `Subproject commit ${sha1}\n`, submodule: true, commit: sha1 };
      blobs['worktree:libs/sub'] = { text: `Subproject commit ${sha2}\n`, submodule: true, commit: sha2 };
      await render({ mode: 'worktree', path: 'libs/sub' });
      expect(editor.model!.original.getValue()).toBe(`Subproject commit ${sha1}\n`);
      expect(editor.model!.modified.getValue()).toBe(`Subproject commit ${sha2}\n`);
      expect(editor.modifiedSide.readOnly).toBe(true);
      expect(host.querySelector('[data-notice="submodule"]')?.textContent).toBe(t('git.diff.submoduleNote'));
      editor.lineChanges = [{ originalStartLineNumber: 1, originalEndLineNumber: 1, modifiedStartLineNumber: 1, modifiedEndLineNumber: 1 }];
      await act(async () => editor.diffListener!());
      await select([{ startLineNumber: 1, endLineNumber: 1, endColumn: 2 }]);
      expect(hunk('stage')).toBeNull();
      expect(button(t('git.diff.stageFile'))!.getAttribute('aria-disabled')).toBeNull();
    });

    it('persists and restores DiffPane scrollTop per (m, repo, path, mode) across remounts and mode switches', async () => {
      await render({ mode: 'worktree', path: 'f.txt' });
      // Simulate user scrolling in worktree mode.
      await act(async () => editor.modifiedSide.emitScroll(240, 16));
      expect(diffScrollStore.peek(diffScrollKey('m', { repo: ROOT, path: 'f.txt', mode: 'worktree' }))).toEqual({
        scrollTop: 240,
        scrollLeft: 16,
      });

      // Switch to staged mode (separate key): starts at 0 and keeps its own scroll position.
      await render({ mode: 'staged', path: 'f.txt' });
      expect(editor.modifiedSide.scrollTop).toBe(0);
      await act(async () => editor.modifiedSide.emitScroll(80));

      // Remount in worktree mode: restores saved scrollTop & scrollLeft both immediately and after onDidUpdateDiff.
      await act(async () => root.unmount());
      root = createRoot(host);
      await render({ mode: 'worktree', path: 'f.txt' });
      expect(editor.modifiedSide.scrollTop).toBe(240);
      expect(editor.modifiedSide.scrollLeft).toBe(16);
      await act(async () => editor.diffListener!());
      expect(editor.modifiedSide.scrollTop).toBe(240);

      // Remount in staged mode: restores staged's independent scrollTop.
      await act(async () => root.unmount());
      root = createRoot(host);
      await render({ mode: 'staged', path: 'f.txt' });
      expect(editor.modifiedSide.scrollTop).toBe(80);
    });
  });
});
