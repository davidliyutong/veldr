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

vi.mock('../lib/conn', () => ({ conn: { setTheme: () => {}, send: () => {}, connected: true } }));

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
  selections: [] as { startLineNumber: number; endLineNumber: number; endColumn: number }[],
  commands: [] as Array<() => void>,
  actions: [] as Array<{ id: string; label: string; keybindings?: number[]; run(): void }>,
  focusListener: undefined as (() => void) | undefined,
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
  getSelections() {
    return this.selections;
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
vi.mock('../plugins/monaco', () => ({
  setLanguage: vi.fn(),
  addDiffGutterActions: vi.fn(async () => {}),
  createDiffEditor: vi.fn(async (_el: HTMLElement, o: Record<string, unknown>) => {
    editor.opts = { ...o };
    return { monaco, editor };
  }),
}));

import { useStore } from '../state/store';
import type { MachineState } from '../lib/machine';
import { t } from '../i18n';
import { DiffPane, diffTitle, followed } from '../plugins/git/DiffPane';
import { refresh, repoKey, useGit } from '../plugins/git/state';
import type { StatusFile } from '../plugins/git/api';
import { applySettings, useSettings } from '../settings';
import { MIXED_LINE_ENDINGS } from '../eol';
import { addDiffGutterActions, createDiffEditor, type DiffGutterAction } from '../plugins/monaco';
import { DIFF_FOLD, DIFF_INLINE, DIFF_WORD_WRAP, resetDiffPrefs } from '../plugins/git/diffPrefs';
import { settle } from './fakeTerms';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ROOT = '/r';
/** The versions of f.txt by source ("source:path" for another file). */
const original: Record<string, { text: string; mtime?: number }> = {
  index: { text: 'a\nb\nc\n' },
  worktree: { text: 'a\nB\nc\nD\n', mtime: 5000 },
  head: { text: 'a\nb\n' },
  abc1234: { text: 'new\n' },
  'abc1234^1': { text: 'old\n' },
};
let blobs: Record<string, { text: string; mtime?: number }> = { ...original };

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

  beforeEach(() => {
    posts.length = 0;
    gets.length = 0;
    blobs = { ...original };
    holds = {};
    statusFiles = [];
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
        return new Response('{}');
      }
      if (action === 'blob') {
        const q = url.searchParams;
        const k = q.get('source')! + (q.get('parent') ? `^${q.get('parent')}` : '');
        gets.push(`${k}:${q.get('path')}`);
        const b = q.get('path') === 'f.txt' ? blobs[k] : blobs[`${k}:${q.get('path')}`];
        const body = JSON.stringify(
          b ? { exists: true, text: b.text, size: b.text.length, mtime: b.mtime } : { exists: false, text: '', size: 0 },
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
    editor.modifiedSide.selections = [{ startLineNumber: 4, endLineNumber: 4, endColumn: 2 }];
    await act(async () => button(t('git.diff.stageRanges'))!.click());
    await flush();
    const apply = posts.find((p) => p.path.endsWith('/applyPatch'))!;
    expect(apply.body).toEqual({
      patch: 'diff --git a/f.txt b/f.txt\n--- a/f.txt\n+++ b/f.txt\n@@ -1,3 +1,4 @@\n a\n b\n c\n+D\n',
      cached: true,
      repo: ROOT,
    });
  });

  it('unstages the selected ranges from the index (HEAD left)', async () => {
    await render({ mode: 'staged' });
    expect(editor.model!.original.getValue()).toBe('a\nb\n');
    expect(editor.model!.modified.getValue()).toBe('a\nb\nc\n');
    expect(editor.opts.readOnly).toBe(true);
    editor.lineChanges = [{ originalStartLineNumber: 2, originalEndLineNumber: 0, modifiedStartLineNumber: 3, modifiedEndLineNumber: 3 }];
    await act(async () => editor.diffListener!());
    editor.modifiedSide.selections = [{ startLineNumber: 3, endLineNumber: 3, endColumn: 1 }];
    await act(async () => button(t('git.diff.unstageRanges'))!.click());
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
    expect(button(t('git.diff.stageRanges'))).toBeUndefined();
  });

  // Unsaved text keeps the right side it was edited from: after the
  // repository changed (the left side read again), a save still names
  // the version loaded, so the machine refuses it if the file changed.
  it('saves unsaved text against the version it was edited from', async () => {
    await render({ mode: 'worktree' });
    editor.model!.modified.setValue('mine\n');
    blobs.worktree = { text: 'theirs\n', mtime: 7000 };
    blobs.index = { text: 'staged\n' };
    const k = repoKey('m', ROOT);
    await act(async () => useGit.setState((s) => ({ repos: { ...s.repos, [k]: { ...s.repos[k], version: s.repos[k].version + 1 } } })));
    await flush();
    expect(editor.model!.original.getValue()).toBe('staged\n');
    expect(editor.model!.modified.getValue()).toBe('mine\n');
    await act(async () => editor.modifiedSide.commands[0]());
    await flush();
    const w = posts.find((p) => p.path.endsWith('/p/files/write'))!;
    expect(w.q!.get('mtime')).toBe('5000');
    expect(w.q!.get('size')).toBe(String('a\nB\nc\nD\n'.length));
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
    editor.modifiedSide.selections = [{ startLineNumber: 2, endLineNumber: 2, endColumn: 2 }];
    blobs.worktree = { text: 'a\nX\nc\nD\n', mtime: 8000 };
    await act(async () => button(t('git.diff.stageRanges'))!.click());
    await flush();
    expect(posts.find((p) => p.path.endsWith('/applyPatch'))).toBeUndefined();
    expect(editor.model!.modified.getValue()).toBe('a\nX\nc\nD\n');
    // Read again, the ranges stage.
    await act(async () => button(t('git.diff.stageRanges'))!.click());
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
    editor.model!.modified.setValue('a\n');
    await act(async () => editor.modifiedSide.commands[0]());
    await flush();
    const w = posts.find((p) => p.path.endsWith('/p/files/write'))!;
    expect(w.q!.get('path')).toBe('/r/f.txt');
    expect(w.q!.get('mtime')).toBe('5000');
    expect(w.q!.get('size')).toBe(String('a\nB\nc\nD\n'.length));
    expect(w.body).toBe('a\n');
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
      editor.modifiedSide.selections = [{ startLineNumber: 2, endLineNumber: 2, endColumn: 2 }];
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
      useSettings.setState((st) => ({ values: { ...st.values, [MIXED_LINE_ENDINGS]: { value: v, source: 'global' } } }));
    beforeEach(() => {
      blobs.index = { text: 'a\r\nb\nc\r\n' };
      blobs.worktree = { text: 'a\r\nB\nc\r\nD\n', mtime: 5000 };
    });
    afterEach(() => setMode('keep'));
    const changes = [
      { originalStartLineNumber: 2, originalEndLineNumber: 2, modifiedStartLineNumber: 2, modifiedEndLineNumber: 2 },
      { originalStartLineNumber: 3, originalEndLineNumber: 0, modifiedStartLineNumber: 4, modifiedEndLineNumber: 4 },
    ];

    it('stages ranges from the files’ bytes and saves each line’s own ending', async () => {
      await render({ mode: 'worktree' });
      expect(editor.model!.modified.getValue()).toBe('a\nB\nc\nD\n');
      expect(host.querySelector('.eol-note')?.textContent).toBe(t('git.diff.eol.keep', { name: 'f.txt' }));
      editor.lineChanges = changes;
      await act(async () => editor.diffListener!());
      editor.modifiedSide.selections = [{ startLineNumber: 2, endLineNumber: 2, endColumn: 2 }];
      await act(async () => button(t('git.diff.stageRanges'))!.click());
      await flush();
      expect(posts.find((p) => p.path.endsWith('/applyPatch'))!.body).toEqual({
        patch: 'diff --git a/f.txt b/f.txt\n--- a/f.txt\n+++ b/f.txt\n@@ -1,3 +1,3 @@\n a\r\n-b\n+B\n c\r\n',
        cached: true,
        repo: ROOT,
      });
      editor.model!.modified.setValue('a\nB\nc\nD\nE\n');
      await act(async () => editor.modifiedSide.commands[0]());
      await flush();
      expect(posts.find((p) => p.path.endsWith('/p/files/write'))!.body).toBe('a\r\nB\nc\r\nD\nE\n');
    });

    it('saves the editor’s endings when told to unify them', async () => {
      setMode('unify');
      await render({ mode: 'worktree' });
      expect(host.querySelector('.eol-note')?.textContent).toBe(t('git.diff.eol.unify', { name: 'f.txt', eol: 'LF' }));
      editor.model!.modified.setValue('a\nB\nc\nD\nE\n');
      await act(async () => editor.modifiedSide.commands[0]());
      await flush();
      expect(posts.find((p) => p.path.endsWith('/p/files/write'))!.body).toBe('a\nB\nc\nD\nE\n');
    });

    it('is read-only when told, whole files still staged', async () => {
      setMode('readOnly');
      await render({ mode: 'worktree' });
      expect(editor.modifiedSide.readOnly).toBe(true);
      expect(host.querySelector('.eol-note')?.textContent).toBe(t('git.diff.eol.readOnly', { name: 'f.txt' }));
      editor.lineChanges = changes;
      await act(async () => editor.diffListener!());
      expect(button(t('git.diff.stageRanges'))!.disabled).toBe(true);
      await act(async () => button(t('git.diff.stageFile'))!.click());
      await flush();
      expect(posts.find((p) => p.path.endsWith('/p/files/write'))).toBeUndefined();
      expect(posts.find((p) => p.path.endsWith('/stage'))!.body).toEqual({ paths: ['f.txt'], repo: ROOT });
    });
  });
});
