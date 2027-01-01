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

vi.mock('../../../../renderer/src/lib/conn', () => ({ conn: { setTheme: () => {}, send: () => {}, connected: true } }));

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

class FakeRange {
  constructor(
    public startLineNumber: number,
    public startColumn: number,
    public endLineNumber: number,
    public endColumn: number,
  ) {}
}

const modelsByUri = new Map<string, FakeModel>();

class FakeModel {
  version = 1;
  eol = '\n';
  sets = 0;
  edits = 0;
  stackElements = 0;
  disposed = false;
  private listeners: Array<() => void> = [];
  constructor(
    public value = '',
    public uri?: ReturnType<typeof fakeUri>,
  ) {
    if (uri) modelsByUri.set(uri.toString(), this);
  }
  getValue() {
    return this.value;
  }
  getEOL() {
    return this.eol;
  }
  pushEOL(eol: number) {
    const next = eol === 1 ? '\r\n' : '\n';
    if (this.eol === next) return;
    this.eol = next;
    this.value = this.value.replace(/\r\n|\n/g, next);
    this.version++;
    this.listeners.forEach((l) => l());
  }
  getPositionAt(offset: number) {
    const clamped = Math.max(0, Math.min(offset, this.value.length));
    const head = this.value.slice(0, clamped);
    const lines = head.split(/\r\n|\n/);
    return { lineNumber: lines.length, column: (lines.at(-1)?.length ?? 0) + 1 };
  }
  private offsetAt(lineNumber: number, column: number): number {
    let line = 1;
    let i = 0;
    while (line < lineNumber && i < this.value.length) {
      if (this.value[i] === '\r' && this.value[i + 1] === '\n') {
        i += 2;
        line++;
      } else if (this.value[i] === '\n') {
        i += 1;
        line++;
      } else {
        i += 1;
      }
    }
    return Math.min(this.value.length, i + Math.max(0, column - 1));
  }
  pushStackElement() {
    this.stackElements++;
  }
  pushEditOperations(_before: unknown, ops: Array<{ range: FakeRange; text: string }>) {
    this.edits++;
    let next = this.value;
    for (const op of ops) {
      const start = this.offsetAt(op.range.startLineNumber, op.range.startColumn);
      const end = this.offsetAt(op.range.endLineNumber, op.range.endColumn);
      next = next.slice(0, start) + op.text + next.slice(end);
    }
    this.value = next;
    this.version++;
    this.listeners.forEach((l) => l());
    return null;
  }
  setValue(v: string) {
    this.sets++;
    const normalized = monacoText(v);
    this.eol = normalized.includes('\r\n') ? '\r\n' : '\n';
    this.value = normalized;
    this.version++;
    this.listeners.forEach((l) => l());
  }
  getAlternativeVersionId() {
    return this.version;
  }
  onDidChangeContent(l: () => void) {
    this.listeners.push(l);
    return {
      dispose: () => {
        const i = this.listeners.indexOf(l);
        if (i >= 0) this.listeners.splice(i, 1);
      },
    };
  }
  isDisposed() {
    return this.disposed;
  }
  dispose() {
    this.disposed = true;
    if (this.uri && modelsByUri.get(this.uri.toString()) === this) {
      modelsByUri.delete(this.uri.toString());
    }
  }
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
  layoutCalls: 0,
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
  layout() {
    this.layoutCalls++;
  },
  updateOptions(o: Record<string, unknown>) {
    Object.assign(this.opts, o);
  },
  dispose() {},
};
const monaco = {
  Uri: { from: fakeUri },
  Range: FakeRange,
  KeyMod: { CtrlCmd: 2048, Alt: 512 },
  KeyCode: { KeyS: 49, KeyZ: 56 },
  editor: {
    EndOfLineSequence: { LF: 0, CRLF: 1 },
    getModel: (uri: ReturnType<typeof fakeUri>) => modelsByUri.get(uri.toString()) ?? null,
    createModel: (v: string, _l: unknown, uri: ReturnType<typeof fakeUri>) => new FakeModel(v, uri),
  },
};
vi.mock('../../../../renderer/src/editor/monaco', () => ({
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
vi.mock('../../../../renderer/src/editor/monacoMenu', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../renderer/src/editor/monacoMenu')>()),
  addEditorMenuItems: (e: unknown, items: () => unknown[]) => {
    menuItems.set(e, items);
    return () => menuItems.delete(e);
  },
}));

import { useStore } from '../../../../renderer/src/state/store';
import { FakeHub, readyMachine } from '@test/hub';
import { layoutOf, workspaceOf, viewTab } from '@test/layout';
import { useTerms } from '../../../../renderer/src/state/terms';
import { allUnsaved } from '../../../../renderer/src/state/panes';
import { gitIndexCopyUri, indexBaseline } from '../indexCopy';
import { fileCopyUri, workingCopies } from '../../../../renderer/src/editor/workingCopy';
import * as L from '@host/layout';
import type { MachineState } from '@host/machine';
import { t } from '@host/i18n';
import { registerIndexWriter, DiffPane, diffScrollKey, diffScrollStore, diffTitle, followed, modeFields, modeItems } from '../DiffPane';
import { sideSpecs } from '../diffSides';
import { FileExplorerService, serviceRegistry, type FileStatEntry } from '../../../../renderer/src/plugin-host/platform';
import { fileExplorerApi } from '../../../files/ui/ops';
import { getCachedFile, resetFileCache } from '../../../files/ui/fileCache';
import { sha256Hex } from '@workspace/client-core/bytes';
import { refresh, repoKey, useGit } from '../state';
import type { StatusFile } from '../api';
import type { DiffView } from '../ops';
import { savedSettingResponse } from '@test/settings';
import { useSettings } from '../../../../renderer/src/core/settings';
import { MIXED_LINE_ENDINGS } from '@host/eol';
import { addDiffGutterActions, createDiffEditor, type DiffGutterAction } from '../../../../renderer/src/editor/monaco';
import { DIFF_FOLD, DIFF_INLINE, DIFF_WORD_WRAP, resetDiffPrefs, setDiffPref, currentDiffPrefs } from '../diffPrefs';
import { settle } from '@test/hub';
import { withService } from '@test/plugins';
import { useDialog } from '@workspace/ui/dialogState';
import { isItem, type MenuEntry } from '@workspace/ui/contextMenu';
import { activeFindTarget } from '@host/findTarget';
import { monacoFindKey } from '@host/editorFind';
import { gitPlugin } from '../index';

const ROOT = '/r';
/** The versions of f.txt by source ("source:path" for another file). */
type BlobFixture = {
  text: string;
  mtime?: number;
  stamp?: string;
  oid?: string;
  mode?: '100644' | '100755' | '120000';
  submodule?: boolean;
  commit?: string;
};
const original: Record<string, BlobFixture> = {
  index: { text: 'a\nb\nc\n', oid: '1111111111111111111111111111111111111111', mode: '100644' },
  worktree: { text: 'a\nB\nc\nD\n', mtime: 5000 },
  head: { text: 'a\nb\n', oid: '0000000000000000000000000000000000000001', mode: '100644' },
  abc1234: { text: 'new\n' },
  'abc1234^1': { text: 'old\n' },
};
let blobs: Record<string, BlobFixture> = { ...original };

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
  let writeIndexHandler: ((body: Record<string, unknown>) => Response | Promise<Response>) | undefined;
  const writes = () => posts.filter((p) => p.path.endsWith('/files/write'));
  withService(FileExplorerService, () => ({ ...fileExplorerApi }));
  const flush = async () => {
    for (let i = 0; i < 4; i++) await act(async () => settle());
  };
  const render = async (view: Record<string, unknown>, opts: { shown?: boolean; focused?: boolean } = {}) => {
    await act(async () =>
      root.render(
        createElement(DiffPane, {
          m: 'm',
          pane: 'view:d1',
          view: { id: 'd1', plugin: 'git', kind: 'diff', repo: ROOT, path: 'f.txt', ...view },
          focused: opts.focused ?? true,
          ...(opts.shown !== undefined ? { shown: opts.shown } : {}),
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

  beforeEach(() => registerIndexWriter());
  beforeEach(() => {
    posts.length = 0;
    gets.length = 0;
    resetFileCache();
    blobs = { ...original };
    holds = {};
    statusFiles = [];
    statEntries = undefined;
    writeIndexHandler = undefined;
    modelsByUri.clear();
    workingCopies.reset();
    useTerms.setState({ machines: {} });
    diffScrollStore.clear();
    editor.model = undefined;
    editor.lineChanges = [];
    editor.layoutCalls = 0;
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
      if (url.pathname === '/api/ui/settings' && init?.method === 'PUT') {
        puts.push(JSON.parse(String(init.body)));
        return refuse ? new Response(JSON.stringify({ error: 'forbidden' }), { status: 403 }) : savedSettingResponse(init.body);
      }
      if (init?.method === 'POST') {
        const body =
          action === 'write'
            ? new TextDecoder('utf-8', { ignoreBOM: true }).decode(init.body as Uint8Array)
            : JSON.parse(String(init.body));
        posts.push({ path: url.pathname, body, q: url.searchParams });
        if (action === 'write')
          return Response.json({
            entry: { path: url.searchParams.get('path'), exists: true, size: (init.body as Uint8Array).byteLength, mtime: 6000 },
          });
        if (action === 'writeIndex') {
          if (writeIndexHandler) return await writeIndexHandler(body as Record<string, unknown>);
          const text = String((body as { text?: string }).text ?? '');
          const mode = (((body as { mode?: string }).mode ?? blobs.index?.mode) === '100755' ? '100755' : '100644') as '100644' | '100755';
          blobs.index = { text, oid: '2222222222222222222222222222222222222222', mode };
          return new Response(
            JSON.stringify({
              oid: '2222222222222222222222222222222222222222',
              mode,
              worktreeSync: 'synced_equal',
              worktreeStat: { size: new TextEncoder().encode(text).length, mtime: 7000 },
            }),
          );
        }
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
                size: new TextEncoder().encode(b.text).length,
                mtime: b.mtime,
                ...(b.stamp !== undefined ? { stamp: b.stamp } : {}),
                ...(b.oid !== undefined ? { oid: b.oid } : {}),
                ...(b.mode !== undefined ? { mode: b.mode } : {}),
                ...(b.submodule ? { submodule: true, commit: b.commit } : {}),
              }
            : { exists: false, text: '', size: 0 },
        );
        await holds[q.get('path')!];
        if (q.get('verify') === '1') return new Response(JSON.stringify({ verifiedIndex: true, blob: JSON.parse(body) }));
        return new Response(body);
      }
      if (action === 'status') return new Response(JSON.stringify({ ahead: 0, behind: 0, files: statusFiles }));
      if (action === 'repo') return new Response(JSON.stringify({ root: ROOT, ahead: 0, behind: 0, remotes: [] }));
      return new Response(JSON.stringify({ token: 't' }));
    });
    const s = useStore.getState();
    useStore.setState({ connected: true, toasts: [] });
    s.setMachines([{ id: 'm', label: 'm', kind: 'ssh', status: 'ready', info: { home: '/home/u' } } as unknown as MachineState]);
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(async () => {
    vi.useRealTimers();
    await act(async () => root.unmount());
    workingCopies.reset();
    modelsByUri.clear();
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
    const hub = new FakeHub();
    const view = { id: 'd1', plugin: 'git', kind: 'diff', repo: ROOT, path: 'f.txt', mode: 'commit', rev: 'abc1234' };
    hub.machine('m', [], layoutOf(workspaceOf([viewTab(view)])));
    await hub.mount(readyMachine('m'));
    await render(view);
    await act(async () => host.querySelector<HTMLButtonElement>('.git-diff-mode')!.click());
    const row = [...document.querySelectorAll<HTMLElement>('.picker-row')].find((r) => r.textContent === t('git.diff.mode.worktree'))!;
    await act(async () => row.click());
    await flush();
    const leaf = L.findLeaf(hub.layout('m')!, 'view:d1');
    expect(leaf && L.isPluginLeaf(leaf) && leaf.view).toMatchObject({ mode: 'worktree', rev: 'abc1234' });
  });

  it('unstages the selected ranges from the index (HEAD left)', async () => {
    await render({ mode: 'staged' });
    expect(editor.model!.original.getValue()).toBe('a\nb\n');
    expect(editor.model!.modified.getValue()).toBe('a\nb\nc\n');
    expect(editor.opts.readOnly).toBe(false);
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
    const [sent] = writes();
    expect(sent.path).toBe('/api/m/m/p/files/write');
    expect(sent.body).toBe('mine\n');
    expect(Object.fromEntries(sent.q!)).toEqual({
      path: '/r/f.txt',
      recreate: '1',
      mtime: '5000',
      size: String(original.worktree.text.length),
      sha256: await sha256Hex(original.worktree.text),
    });
    expect(getCachedFile('m', '/r/f.txt')).toMatchObject({ text: 'mine\n', version: { mtime: 6000, size: 5 } });
  });

  it('offers Save As without overwrite when the working tree directory has gone', async () => {
    await render({ mode: 'worktree' });
    await act(async () => editor.model!.modified.setValue('keep me'));
    const originalFetch = globalThis.fetch;
    vi.stubGlobal('fetch', (input: string, init?: RequestInit) =>
      init?.method === 'POST' && new URL(input, 'http://x').pathname.endsWith('/files/write')
        ? Promise.resolve(Response.json({ error: 'not_found' }, { status: 404 }))
        : originalFetch(input, init),
    );
    await act(async () => editor.modifiedSide.commands[0]());
    await flush();
    expect(button(t('git.diff.saveAs'))).toBeDefined();
    expect(button(t('git.diff.stagedConflict.overwrite'))).toBeUndefined();
    expect(editor.model!.modified.getValue()).toBe('keep me');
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
    expect(writes()).toHaveLength(0);
  });

  it.each(['staged', 'worktree'] as const)('preserves a newer %s edit while a reload reads both sides', async (mode) => {
    await render({ mode });
    const uri = mode === 'staged' ? gitIndexCopyUri('m', ROOT, 'f.txt') : fileCopyUri('m', ROOT + '/f.txt');
    const copy = workingCopies.get(uri)!;
    const baseline = copy.raw;
    let release!: () => void;
    holds['f.txt'] = new Promise<void>((resolve) => {
      release = resolve;
    });
    const before = gets.length;
    await act(async () => button(t('git.diff.reload'))!.click());
    await flush();
    expect(gets.length).toBeGreaterThan(before);
    await act(async () => editor.model!.modified.setValue('later edit'));
    await act(async () => release());
    await flush();
    expect(editor.model!.modified.getValue()).toBe('later edit');
    expect(copy.dirty).toBe(true);
    expect(copy.raw).toBe(baseline);
  });

  it('applies a reload decision only to the edit seen when the dialog opened', async () => {
    await render({ mode: 'worktree' });
    await act(async () => editor.model!.modified.setValue('first edit'));
    await act(async () => button(t('git.diff.reload'))!.click());
    const question = useDialog.getState().current as { resolve(ok: boolean, c?: boolean, alt?: boolean): void };
    const before = gets.length;
    await act(async () => editor.model!.modified.setValue('later edit'));
    await act(async () => question.resolve(false, false, true));
    await flush();
    expect(gets).toHaveLength(before);
    expect(editor.model!.modified.getValue()).toBe('later edit');
    expect(workingCopies.isDirty(fileCopyUri('m', ROOT + '/f.txt'))).toBe(true);
  });

  it('offers the file’s actions in the header’s and tab’s menu', async () => {
    const labels = (v: Record<string, unknown>) =>
      gitPlugin.paneViews!.diff.menu!('m', { id: 'd1', plugin: 'git', kind: 'diff', repo: ROOT, path: 'f.txt', ...v })
        .filter(isItem)
        .map((e) => e.label);
    expect(labels({ mode: 'worktree' }).slice(0, 2)).toEqual([t('git.diff.stageFile'), t('git.discard')]);
    expect(labels({ mode: 'staged' })[0]).toBe(t('git.diff.unstageFile'));
    expect(labels({ mode: 'commit', rev: 'abc' })).not.toContain(t('git.diff.stageFile'));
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

  it('keeps the newest refused choice when a matching older response arrives last', async () => {
    let finish!: (r: Response) => void;
    const early = new Promise<Response>((resolve) => {
      finish = resolve;
    });
    const saved = (value: boolean) =>
      Response.json({ defsRev: 0, values: { [DIFF_WORD_WRAP]: { source: 'global', value } }, problems: [] });
    let writes = 0;
    vi.stubGlobal('fetch', async (_url: string, init?: RequestInit) => {
      if (init?.method !== 'PUT') return saved(false);
      writes++;
      if (writes === 1) return early;
      if (writes === 2) return saved(false);
      return Response.json({ error: 'forbidden' }, { status: 403 });
    });
    const first = setDiffPref('diffWordWrap', true);
    await setDiffPref('diffWordWrap', false);
    await setDiffPref('diffWordWrap', true);
    finish(saved(true));
    await first;
    expect(writes).toBe(3);
    expect(useSettings.getState().values[DIFF_WORD_WRAP]?.value).toBe(false);
    expect(currentDiffPrefs().diffWordWrap).toBe(true);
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
    await act(async () =>
      useSettings.setState({ values: { ...useSettings.getState().values, [DIFF_FOLD]: { value: true, source: 'global' } } }),
    );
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
      useSettings.setState({ values: { ...useSettings.getState().values, [DIFF_WORD_WRAP]: { value: false, source: 'global' } } }),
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
    const left = () => editor.model!.original.uri!;
    const right = () => editor.model!.modified.uri!;
    const lines = (start: number, endExclusive: number) => ({ startLineNumber: start, endLineNumberExclusive: endExclusive });
    const shownBy = (a: DiffGutterAction) => !!(a.originalUri?.test(left().toString()) ?? a.modifiedUri?.test(right().toString()));

    async function expectGutterPatch(id: string, original: ReturnType<typeof lines>, modified: ReturnType<typeof lines>, patch: string) {
      await act(async () =>
        action(id).run({
          mapping: { original, modified },
          originalUri: left(),
          modifiedUri: right(),
        } as never),
      );
      await flush();
      expect(posts.find((p) => p.path.endsWith('/applyPatch'))?.body).toEqual({ patch, cached: true, repo: ROOT });
    }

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
      await expectGutterPatch(
        '.git.stageChange',
        lines(4, 4),
        lines(4, 5),
        'diff --git a/f.txt b/f.txt\n--- a/f.txt\n+++ b/f.txt\n@@ -1,3 +1,4 @@\n a\n b\n c\n+D\n',
      );

      // Beside selected changes: the selected ranges of the right side.
      posts.length = 0;
      await select([{ startLineNumber: 2, endLineNumber: 2, endColumn: 2 }]);
      await expectGutterPatch(
        '.git.stageSelection',
        lines(2, 3),
        lines(2, 3),
        'diff --git a/f.txt b/f.txt\n--- a/f.txt\n+++ b/f.txt\n@@ -1,3 +1,3 @@\n a\n-b\n+B\n c\n',
      );
    });

    it('unstages the change it is beside from the index', async () => {
      await render({ mode: 'staged' });
      expect(shownBy(action('.git.unstageChange'))).toBe(true);
      expect(shownBy(action('.git.stageChange'))).toBe(false);
      await expectGutterPatch(
        '.git.unstageChange',
        lines(3, 3),
        lines(3, 4),
        'diff --git a/f.txt b/f.txt\n--- a/f.txt\n+++ b/f.txt\n@@ -1,3 +1,2 @@\n a\n b\n-c\n',
      );
    });

    it('offers neither for a commit, an untracked file', async () => {
      await render({ mode: 'commit', rev: 'abc1234' });
      expect(actions().some(shownBy)).toBe(false);
      await act(async () => root.unmount());
      root = createRoot(host);
      await render({ mode: 'worktree', untracked: true });
      expect(actions().some(shownBy)).toBe(false);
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
      expect(writes().at(-1)!.body).toBe('a\r\nB\nc\r\nD\nE\n');
    });

    it('saves the editor’s endings when told to unify them', async () => {
      await setMode('unify');
      await render({ mode: 'worktree' });
      expect(host.querySelector('[data-notice="eol"]')?.textContent).toBe(t('git.diff.eol.unify', { name: 'f.txt', eol: 'LF' }));
      await act(async () => editor.model!.modified.setValue('a\nB\nc\nD\nE\n'));
      await act(async () => editor.modifiedSide.commands[0]());
      await flush();
      expect(writes().at(-1)!.body).toBe('a\nB\nc\nD\nE\n');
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
      expect(writes()).toHaveLength(0);
      expect(posts.find((p) => p.path.endsWith('/stage'))!.body).toEqual({ paths: ['f.txt'], repo: ROOT });
    });
  });

  describe('metadata optimization, submodule pointers, and scroll persistence', () => {
    it('checks filesApi.stat first on current() and reuses unchanged sides during hunk stage and unstage', async () => {
      const stamp1 = 'a'.repeat(32);
      blobs.worktree = { ...original.worktree, stamp: stamp1 };
      statEntries = [{ path: `${ROOT}/f.txt`, exists: true, size: blobs.worktree.text.length, mtime: 5000, stamp: stamp1 }];
      await render({ mode: 'worktree' });
      gets.length = 0;

      editor.lineChanges = [
        { originalStartLineNumber: 2, originalEndLineNumber: 2, modifiedStartLineNumber: 2, modifiedEndLineNumber: 2 },
        { originalStartLineNumber: 3, originalEndLineNumber: 0, modifiedStartLineNumber: 4, modifiedEndLineNumber: 4 },
      ];
      await act(async () => editor.diffListener!());
      await select([{ startLineNumber: 4, endLineNumber: 4, endColumn: 2 }]);
      const explorer = serviceRegistry.peek(FileExplorerService)!;
      vi.spyOn(explorer, 'stat').mockImplementationOnce(async () => {
        serviceRegistry.provide(FileExplorerService, explorer);
        return statEntries!;
      });
      await act(async () => hunk('stage')!.click());
      await flush();
      expect(posts.some((p) => p.path.endsWith('/applyPatch'))).toBe(false);

      await act(async () => hunk('stage')!.click());
      await flush();

      // Stat verified the worktree file without fetching worktree blob, and post-stage refresh only re-fetched index.
      expect(posts.filter((p) => p.path.endsWith('/files/stat')).map((p) => p.body)).toEqual([{ paths: [`${ROOT}/f.txt`] }]);
      expect(posts.some((p) => p.path.endsWith('/applyPatch'))).toBe(true);
      expect(gets).toEqual(['index:f.txt']);

      // Same-length, same-mtime replacement with a changed stamp blocks stale hunk application and reloads.
      gets.length = 0;
      posts.length = 0;
      const stamp2 = 'b'.repeat(32);
      statEntries = [{ path: `${ROOT}/f.txt`, exists: true, size: blobs.worktree.text.length, mtime: 5000, stamp: stamp2 }];
      blobs.worktree = { text: 'a\nZ\nc\nD\n', mtime: 5000, stamp: stamp2 };
      await act(async () => hunk('stage')!.click());
      await flush();
      expect(posts.some((p) => p.path.endsWith('/applyPatch'))).toBe(false);
      expect(gets.filter((g) => g === 'worktree:f.txt')).toHaveLength(1);
      expect(editor.model!.modified.getValue()).toBe('a\nZ\nc\nD\n');

      // When an older node omits stamp, current() falls back to reading worktree blob and catches same-length same-mtime edits.
      gets.length = 0;
      posts.length = 0;
      statEntries = [{ path: `${ROOT}/f.txt`, exists: true, size: blobs.worktree.text.length, mtime: 5000 }];
      blobs.worktree = { text: 'a\nQ\nc\nD\n', mtime: 5000 };
      await act(async () => hunk('stage')!.click());
      await flush();
      expect(posts.some((p) => p.path.endsWith('/applyPatch'))).toBe(false);
      expect(gets.filter((g) => g === 'worktree:f.txt')).toHaveLength(1);
      expect(editor.model!.modified.getValue()).toBe('a\nQ\nc\nD\n');

      // When stat reports an updated mtime, current() detects the change without double-downloading the blob.
      gets.length = 0;
      posts.length = 0;
      statEntries = [{ path: `${ROOT}/f.txt`, exists: true, size: 10, mtime: 9000, stamp: 'c'.repeat(32) }];
      blobs.worktree = { text: 'a\nX\nc\nD\n', mtime: 9000, stamp: 'c'.repeat(32) };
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

  describe('staged index editing, undo preservation, and shared WorkingCopy', () => {
    it('edits and saves staged index blobs via writeIndex and syncs a clean co-open file WorkingCopy', async () => {
      blobs.index = { text: 'a\nb\nc\n', oid: 'aaa111', mode: '100755' };
      // Simulate a clean EditorPane open on the same worktree file.
      const fileUri = fileCopyUri('m', `${ROOT}/f.txt`);
      const fileCopy = workingCopies.acquire({ uri: fileUri, m: 'm', path: `${ROOT}/f.txt`, name: 'f.txt' }, 'view:ed1').copy;
      const fileModel = new FakeModel('a\nb\nc\n', fakeUri({ scheme: 'file', path: `${ROOT}/f.txt`, query: 'm=m' }));
      fileCopy.attachModel(fileModel);
      fileCopy.markLoaded({ raw: 'a\nb\nc\n', fileVersion: { size: 6, mtime: 5000 } });

      await render({ mode: 'staged' });
      expect(editor.opts.readOnly).toBe(false);
      expect(editor.model!.modified.uri?.scheme).toBe('git-index');

      await act(async () => editor.model!.modified.setValue('a\nb\nc\nstaged-edit\n'));
      await flush();
      expect(workingCopies.isDirty(gitIndexCopyUri('m', ROOT, 'f.txt'))).toBe(true);

      await act(async () => editor.modifiedSide.commands[0]());
      await flush();

      const req = posts.find((p) => p.path.endsWith('/writeIndex'));
      expect(req?.body).toEqual({
        repo: ROOT,
        path: 'f.txt',
        text: 'a\nb\nc\nstaged-edit\n',
        expectedOid: 'aaa111',
        expectedMode: '100755',
        force: false,
      });
      expect(writes()).toHaveLength(0);
      expect(workingCopies.isDirty(gitIndexCopyUri('m', ROOT, 'f.txt'))).toBe(false);
      // Clean co-open file:// WorkingCopy synced to the new text & stat without false conflict.
      expect(fileModel.getValue()).toBe('a\nb\nc\nstaged-edit\n');
      expect(fileCopy.dirty).toBe(false);
      expect(fileCopy.fileVersion?.mtime).toBe(7000);
    });

    it('handles 409 index_conflict with NoticeBar (Keep Editing, Overwrite, Reload)', async () => {
      blobs.index = { text: 'a\nb\nc\n', oid: 'oid-1', mode: '100644' };
      let failConflict = true;
      writeIndexHandler = (body) => {
        if (failConflict && !body.force) {
          return new Response(JSON.stringify({ error: 'index_conflict' }), { status: 409 });
        }
        const text = String(body.text ?? '');
        blobs.index = { text, oid: '2'.repeat(40), mode: '100644' };
        return new Response(
          JSON.stringify({
            oid: '2'.repeat(40),
            mode: '100644',
            worktreeSync: 'synced_equal',
            worktreeStat: { size: new TextEncoder().encode(text).length, mtime: 8000 },
          }),
        );
      };

      await render({ mode: 'staged' });
      await act(async () => editor.model!.modified.setValue('a\nb\nmine\n'));
      await act(async () => editor.modifiedSide.commands[0]());
      await flush();

      const notice = () => host.querySelector('[data-notice="conflict"]');
      expect(notice()?.textContent).toContain(t('git.diff.stagedConflict.banner', { name: 'f.txt' }));
      expect(workingCopies.isDirty(gitIndexCopyUri('m', ROOT, 'f.txt'))).toBe(true);

      // Keep Editing dismisses notice while preserving dirty buffer.
      await act(async () => notice()!.querySelector<HTMLButtonElement>('[data-action="keep"]')!.click());
      await flush();
      expect(notice()).toBeNull();
      expect(editor.model!.modified.getValue()).toBe('a\nb\nmine\n');
      expect(workingCopies.isDirty(gitIndexCopyUri('m', ROOT, 'f.txt'))).toBe(true);

      // Saving again triggers conflict -> Overwrite retries with force: true and clears dirty.
      await act(async () => editor.modifiedSide.commands[0]());
      await flush();
      expect(notice()).not.toBeNull();
      await act(async () => notice()!.querySelector<HTMLButtonElement>('[data-action="overwrite"]')!.click());
      await flush();
      const forced = posts.filter((p) => p.path.endsWith('/writeIndex')).at(-1);
      expect(forced?.body).toMatchObject({ force: true, text: 'a\nb\nmine\n' });
      expect(notice()).toBeNull();
      expect(workingCopies.isDirty(gitIndexCopyUri('m', ROOT, 'f.txt'))).toBe(false);

      // Next conflict -> Reload discards dirty edit and loads latest staged blob.
      blobs.index = { text: 'external-staged\n', oid: 'oid-3', mode: '100644' };
      await act(async () => editor.model!.modified.setValue('a\nb\nsecond-edit\n'));
      await act(async () => editor.modifiedSide.commands[0]());
      await flush();
      expect(notice()).not.toBeNull();
      await act(async () => notice()!.querySelector<HTMLButtonElement>('[data-action="reload"]')!.click());
      await flush();
      expect(notice()).toBeNull();
      expect(editor.model!.modified.getValue()).toBe('external-staged\n');
      expect(workingCopies.isDirty(gitIndexCopyUri('m', ROOT, 'f.txt'))).toBe(false);
    });

    it.each([true, false])('checks staged bytes and mode after a lost reply (mode matches %s)', async (sameMode) => {
      blobs.index = { text: 'old', oid: 'a'.repeat(40), mode: '100755' };
      await render({ mode: 'staged' });
      const copy = workingCopies.get(gitIndexCopyUri('m', ROOT, 'f.txt'))!;
      const model = editor.model!.modified;
      writeIndexHandler = (body) => {
        blobs.index = { text: String(body.text), oid: 'b'.repeat(64), mode: sameMode ? '100755' : '100644' };
        model.setValue('later');
        throw new TypeError('disconnected');
      };
      await act(async () => {
        model.setValue('提交');
        expect(await copy.save()).toBe(false);
      });
      expect(copy.raw).toBe(sameMode ? '提交' : 'old');
      expect(indexBaseline(copy)?.oid).toBe(sameMode ? 'b'.repeat(64) : 'a'.repeat(40));
      expect(copy.dirty).toBe(true);
      expect(model.getValue()).toBe('later');
      expect(posts.filter((p) => p.path.endsWith('/writeIndex'))).toHaveLength(1);
    });

    it('stops the dependent action even after recovering a malformed receipt', async () => {
      blobs.index = { text: 'old', oid: 'a'.repeat(40), mode: '100644' };
      await render({ mode: 'staged' });
      const copy = workingCopies.get(gitIndexCopyUri('m', ROOT, 'f.txt'))!;
      writeIndexHandler = (body) => {
        blobs.index = { text: String(body.text), oid: 'b'.repeat(40), mode: '100644' };
        return new Response('{}');
      };
      await act(async () => {
        editor.model!.modified.setValue('submitted');
        expect(await copy.save()).toBe(false);
      });
      expect(copy.raw).toBe('submitted');
      expect(copy.dirty).toBe(false);
      expect(posts.filter((p) => p.path.endsWith('/writeIndex'))).toHaveLength(1);
    });

    it('retains the staged draft without retrying when the node lacks mode checks', async () => {
      writeIndexHandler = () => new Response(JSON.stringify({ error: 'outdated' }), { status: 400 });
      await render({ mode: 'staged' });
      await act(async () => editor.model!.modified.setValue('pending edit'));
      await act(async () => editor.modifiedSide.commands[0]());
      await flush();
      const sent = posts.filter((p) => p.path.endsWith('/writeIndex'));
      expect(sent).toHaveLength(1);
      expect(sent[0].body).toMatchObject({ force: false, expectedMode: '100644' });
      expect(writes()).toHaveLength(0);
      expect(editor.model!.modified.getValue()).toBe('pending edit');
      expect(workingCopies.isDirty(gitIndexCopyUri('m', ROOT, 'f.txt'))).toBe(true);
    });

    it.each([
      ['missing oid', { text: 'a\nb\nc\n', mode: '100644' as const }],
      ['missing mode', { text: 'a\nb\nc\n', oid: 'a'.repeat(40) }],
    ])('fails closed before calling writeIndex when an older node omits staged identity (%s)', async (_label, legacyBlob) => {
      blobs.index = legacyBlob;
      await render({ mode: 'staged' });
      await act(async () => editor.model!.modified.setValue('unsaved edit'));
      await act(async () => editor.modifiedSide.commands[0]());
      await flush();
      expect(posts.filter((p) => p.path.endsWith('/writeIndex'))).toHaveLength(0);
      expect(editor.model!.modified.getValue()).toBe('unsaved edit');
      expect(workingCopies.isDirty(gitIndexCopyUri('m', ROOT, 'f.txt'))).toBe(true);
      expect(useStore.getState().toasts.at(-1)?.msg).toContain(t('git.error.outdated'));
    });

    it('flags a staged conflict when only the executable bit changes while dirty', async () => {
      const oid = 'a'.repeat(40);
      blobs.index = { text: 'a\nb\nc\n', oid, mode: '100644' };
      await render({ mode: 'staged' });
      await act(async () => editor.model!.modified.setValue('a\nb\nc\ndirty\n'));
      await flush();
      // External chmod +x keeps the exact same blob OID and bytes, changing only mode.
      blobs.index = { text: 'a\nb\nc\n', oid, mode: '100755' };
      const k = repoKey('m', ROOT);
      await act(async () => {
        useGit.setState({ repos: { [k]: { status: { ahead: 0, behind: 0, files: [] }, version: 99, refs: 1, readAt: Date.now() } } });
      });
      await flush();
      expect(host.querySelector('[data-notice="conflict"]')?.textContent).toContain(t('git.diff.stagedConflict.banner', { name: 'f.txt' }));
      expect(editor.model!.modified.getValue()).toBe('a\nb\nc\ndirty\n');
    });

    it('retries transiently on 409 index_busy with backoff', async () => {
      vi.useFakeTimers();
      let attempts = 0;
      writeIndexHandler = (body) => {
        attempts++;
        if (attempts <= 2) return new Response(JSON.stringify({ error: 'index_busy' }), { status: 409 });
        const text = String(body.text ?? '');
        return new Response(
          JSON.stringify({
            oid: '3'.repeat(40),
            mode: '100644',
            worktreeSync: 'synced_equal',
            worktreeStat: { size: new TextEncoder().encode(text).length, mtime: 8100 },
          }),
        );
      };

      await act(async () => {
        root.render(
          createElement(DiffPane, {
            m: 'm',
            pane: 'view:d1',
            view: { id: 'd1', plugin: 'git', kind: 'diff', repo: ROOT, path: 'f.txt', mode: 'staged' },
            focused: true,
          }),
        );
        await vi.advanceTimersByTimeAsync(20);
      });
      await act(async () => editor.model!.modified.setValue('a\nb\nretry\n'));
      await act(async () => {
        editor.modifiedSide.commands[0]();
        await vi.advanceTimersByTimeAsync(2000);
      });

      expect(attempts).toBe(3);
      expect(workingCopies.isDirty(gitIndexCopyUri('m', ROOT, 'f.txt'))).toBe(false);
      vi.useRealTimers();
    });

    it('shows gentle worktreeSync notice for index_only_overlap and index_only_changed', async () => {
      let syncOutcome: 'index_only_overlap' | 'index_only_changed' = 'index_only_overlap';
      writeIndexHandler = () => new Response(JSON.stringify({ oid: '4'.repeat(40), mode: '100644', worktreeSync: syncOutcome }));

      await render({ mode: 'staged' });
      await act(async () => editor.model!.modified.setValue('a\nb\noverlap\n'));
      await act(async () => editor.modifiedSide.commands[0]());
      await flush();
      expect(host.querySelector('[data-notice="worktree-sync"]')?.textContent).toContain(
        t('git.diff.worktreeSync.overlap', { name: 'f.txt' }),
      );

      syncOutcome = 'index_only_changed';
      await act(async () => editor.model!.modified.setValue('a\nb\nchanged\n'));
      await act(async () => editor.modifiedSide.commands[0]());
      await flush();
      expect(host.querySelector('[data-notice="worktree-sync"]')?.textContent).toContain(
        t('git.diff.worktreeSync.changed', { name: 'f.txt' }),
      );
    });

    it('keeps symlink staged entries (120000) read-only with a notice', async () => {
      blobs.index = { text: '../target.txt', oid: 'sym-1', mode: '120000' };
      await render({ mode: 'staged' });
      expect(editor.modifiedSide.readOnly).toBe(true);
      expect(host.querySelector('[data-notice="symlink"]')?.textContent).toBe(t('git.diff.symlinkNote'));
    });

    it('retains a dirty staged WorkingCopy across unmount and saves via writeIndex (never the worktree), syncing open clean file models with BOM stripped', async () => {
      const view = { id: 'd1', plugin: 'git', kind: 'diff', repo: ROOT, path: 'f.txt', mode: 'staged' };
      useTerms.setState({
        machines: {
          m: {
            layout: {
              version: 2,
              selected: 0,
              workspaces: [{ id: 'w1', name: 'w', cwd: ROOT, selected: 0, tabs: [{ root: { view }, focused: 'view:d1' }] }],
            },
          } as never,
        },
      });
      // Simulate an open clean EditorPane on the same worktree file.
      const fileUri = fileCopyUri('m', `${ROOT}/f.txt`);
      const fileCopy = workingCopies.acquire({ uri: fileUri, m: 'm', path: `${ROOT}/f.txt`, name: 'f.txt' }, 'view:ed1').copy;
      const fileModel = new FakeModel('a\nb\nc\n', fakeUri({ scheme: 'file', path: `${ROOT}/f.txt`, query: 'm=m' }));
      fileCopy.attachModel(fileModel);
      fileCopy.markLoaded({ raw: 'a\nb\nc\n', fileVersion: { size: 6, mtime: 5000 } });

      await render({ mode: 'staged' });
      await act(async () => editor.model!.modified.setValue('\ufeffa\nb\ndetached-staged\n'));
      await flush();

      // Unmount while pane stays in layout (e.g. tab switch / eviction).
      await act(async () => root.unmount());
      root = createRoot(host);

      expect(workingCopies.detachedForPane('m', 'view:d1')).toBeDefined();
      const guards = allUnsaved().map((d) => d.guard);
      expect(guards).toHaveLength(1);
      expect(guards[0].resource).toBe(gitIndexCopyUri('m', ROOT, 'f.txt'));

      const ok = await guards[0].save();
      expect(ok).toBe(true);
      expect(writes()).toHaveLength(0);
      const req = posts.find((p) => p.path.endsWith('/writeIndex'));
      expect(req?.body).toMatchObject({ repo: ROOT, path: 'f.txt', text: '\ufeffa\nb\ndetached-staged\n' });
      expect(workingCopies.get(gitIndexCopyUri('m', ROOT, 'f.txt'))).toBeUndefined();
      // Open clean EditorPane's live model updated with leading BOM stripped into fileVersion.bom.
      expect(fileModel.getValue()).toBe('a\nb\ndetached-staged\n');
      expect(fileCopy.fileVersion?.bom).toBe(true);
      expect(fileCopy.fileVersion?.mtime).toBe(7000);
      expect(fileCopy.dirty).toBe(false);
    });

    it('auto-saves dirty staged edits before hunk unstage and whole-file unstage', async () => {
      await render({ mode: 'staged' });
      await act(async () => editor.model!.modified.setValue('a\nb\nc-edited\n'));
      await flush();

      editor.lineChanges = [{ originalStartLineNumber: 2, originalEndLineNumber: 0, modifiedStartLineNumber: 3, modifiedEndLineNumber: 3 }];
      await act(async () => editor.diffListener!());
      await select([{ startLineNumber: 3, endLineNumber: 3, endColumn: 1 }]);
      await act(async () => hunk('unstage')!.click());
      await flush();

      const wiIdx = posts.findIndex((p) => p.path.endsWith('/writeIndex'));
      const apIdx = posts.findIndex((p) => p.path.endsWith('/applyPatch'));
      expect(wiIdx).toBeGreaterThanOrEqual(0);
      expect(apIdx).toBeGreaterThan(wiIdx);

      // Edit again and click Unstage File: writeIndex runs before /unstage.
      posts.length = 0;
      await act(async () => editor.model!.modified.setValue('a\nb\nc-edited-2\n'));
      await flush();
      await act(async () => button(t('git.diff.unstageFile'))!.click());
      await flush();
      const wiIdx2 = posts.findIndex((p) => p.path.endsWith('/writeIndex'));
      const unstageIdx = posts.findIndex((p) => p.path.endsWith('/unstage'));
      expect(wiIdx2).toBeGreaterThanOrEqual(0);
      expect(unstageIdx).toBeGreaterThan(wiIdx2);
    });

    it('preserves Cmd+Z undo stack after staging a partial hunk (uses pushEditOperations, never setValue)', async () => {
      await render({ mode: 'worktree' });
      const mod = editor.model!.modified;
      const orig = editor.model!.original;
      const initialModSets = mod.sets;
      const initialOrigSets = orig.sets;

      // Stage hunk 2 (line 4): index updates, worktree is unchanged -> modified never calls setValue.
      blobs.index = { text: 'a\nb\nc\nD\n', oid: 'oid-after-hunk', mode: '100644' };
      editor.lineChanges = [
        { originalStartLineNumber: 2, originalEndLineNumber: 2, modifiedStartLineNumber: 2, modifiedEndLineNumber: 2 },
        { originalStartLineNumber: 3, originalEndLineNumber: 0, modifiedStartLineNumber: 4, modifiedEndLineNumber: 4 },
      ];
      await act(async () => editor.diffListener!());
      await select([{ startLineNumber: 4, endLineNumber: 4, endColumn: 2 }]);
      await act(async () => hunk('stage')!.click());
      await flush();

      expect(mod.sets).toBe(initialModSets);
      expect(orig.sets).toBe(initialOrigSets);
      expect(orig.edits).toBeGreaterThan(0);
      expect(orig.getValue()).toBe('a\nb\nc\nD\n');

      // Even when a clean refresh updates modified text, applyText uses pushEditOperations + pushStackElement (never setValue).
      blobs.worktree = { text: 'a\nB\nc\nD\nE\n', mtime: 9000 };
      const k = repoKey('m', ROOT);
      await act(async () => useGit.setState((s) => ({ repos: { ...s.repos, [k]: { ...s.repos[k], version: s.repos[k].version + 1 } } })));
      await flush();
      expect(mod.getValue()).toBe('a\nB\nc\nD\nE\n');
      expect(mod.sets).toBe(initialModSets);
      expect(mod.edits).toBeGreaterThan(0);
      expect(mod.stackElements).toBeGreaterThan(0);
    });

    it('shares the canonical file:// WorkingCopy and ITextModel between EditorPane and DiffPane(mode: worktree)', async () => {
      const fileUri = fileCopyUri('m', `${ROOT}/f.txt`);
      const shared = workingCopies.acquire({ uri: fileUri, m: 'm', path: `${ROOT}/f.txt`, name: 'f.txt' }, 'view:ed1').copy;
      const existingModel = new FakeModel('a\nB\nc\nD\n', fakeUri({ scheme: 'file', path: `${ROOT}/f.txt`, query: 'm=m' }));
      shared.attachModel(existingModel);
      shared.markLoaded({ raw: 'a\nB\nc\nD\n', fileVersion: { size: 8, mtime: 5000 } });

      await render({ mode: 'worktree' });
      expect(editor.model!.modified).toBe(existingModel);

      // Editing via the shared model marks dirty for both; saving clears dirty on the shared copy.
      await act(async () => existingModel.setValue('a\nB\nc\nD\nshared\n'));
      expect(shared.dirty).toBe(true);
      await act(async () => editor.modifiedSide.commands[0]());
      await flush();
      expect(shared.dirty).toBe(false);
      expect(writes().at(-1)?.body).toBe('a\nB\nc\nD\nshared\n');
    });

    it('pauses background fetches and find target when shown={false}, then refreshes once and calls layout() on shown={true}', async () => {
      const k = repoKey('m', ROOT);
      useGit.setState({
        repos: {
          [k]: {
            version: 1,
            refs: 1,
            readAt: 0,
            status: {
              branch: 'main',
              head: 'h1',
              ahead: 0,
              behind: 0,
              files: [{ path: 'f.txt', x: 'M', y: 'M', kind: 'changed', mtime: 5000, size: 8 }],
            },
          },
        },
      });
      await render({ mode: 'worktree' }, { shown: true });
      const diffHost = () => host.querySelector<HTMLElement>('.git-diff-host')!;
      diffHost().tabIndex = -1;
      diffHost().focus();
      expect(activeFindTarget()?.id).toBe(monacoFindKey('m', 'view:d1'));
      expect(editor.layoutCalls).toBe(0);

      // Hide the kept diff pane: find target deactivates and background st.version bumps fetch nothing.
      await render({ mode: 'worktree' }, { shown: false });
      expect(activeFindTarget()).toBeUndefined();
      const blobReadsWhileVisible = gets.filter((u) => u.includes('/git/blob')).length;

      blobs.worktree = { text: 'a\nB\nc\nD\nv4\n', mtime: 8000 };
      for (let v = 2; v <= 4; v++) {
        await act(async () =>
          useGit.setState((s) => ({
            repos: {
              ...s.repos,
              [k]: {
                ...s.repos[k],
                version: v,
                status: {
                  ...s.repos[k].status!,
                  files: [{ path: 'f.txt', x: 'M', y: 'M', kind: 'changed', mtime: 5000 + v * 1000, size: 10 + v }],
                },
              },
            },
          })),
        );
        await flush();
      }
      expect(gets.filter((u) => u.includes('/git/blob')).length).toBe(blobReadsWhileVisible);
      expect(editor.layoutCalls).toBe(0);

      // Returning to the tab triggers a single stale refresh + editor.layout() and re-activates find.
      await render({ mode: 'worktree' }, { shown: true });
      diffHost().focus();
      expect(editor.layoutCalls).toBe(1);
      expect(activeFindTarget()?.id).toBe(monacoFindKey('m', 'view:d1'));
      const readsAfterReturn = gets.filter((u) => u.includes('/git/blob')).length;
      // One pair (index + worktree), not 3x pairs for versions 2, 3, 4.
      expect(readsAfterReturn - blobReadsWhileVisible).toBeLessThanOrEqual(2);
      expect(editor.model!.modified.getValue()).toBe('a\nB\nc\nD\nv4\n');

      // Hiding and showing again with no repo version change performs zero blob fetches, still lays out.
      await render({ mode: 'worktree' }, { shown: false });
      await render({ mode: 'worktree' }, { shown: true });
      expect(editor.layoutCalls).toBe(2);
      expect(gets.filter((u) => u.includes('/git/blob')).length).toBe(readsAfterReturn);
    });

    it('completes save -> stage and save -> unstage / hunk-unstage across foreground machine switch and DiffPane unmount', async () => {
      // Seed a second machine so foreground machineId can switch while machine 'm' stays ready.
      useStore
        .getState()
        .setMachines([
          { id: 'm', label: 'm', kind: 'ssh', status: 'ready', info: { home: '/home/u' } } as unknown as MachineState,
          { id: 'other', label: 'other', kind: 'ssh', status: 'ready', info: { home: '/home/u' } } as unknown as MachineState,
        ]);
      useStore.getState().selectMachine('m');

      // 1. Foreground machine switch during dirty worktree save -> Stage File still runs git stage.
      let releaseWrite: (() => void) | undefined;
      const baseFetch = globalThis.fetch;
      vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
        const url = new URL(input, 'http://x');
        if (init?.method === 'POST' && url.pathname.endsWith('/files/write')) {
          await new Promise<void>((resolve) => (releaseWrite = resolve));
        }
        return baseFetch(input, init);
      });
      await render({ mode: 'worktree' });
      await act(async () => editor.model!.modified.setValue('a\nB\nc\nD\nfocused-switch\n'));
      await flush();
      await act(async () => button(t('git.diff.stageFile'))!.click());
      await vi.waitFor(() => expect(releaseWrite).toBeTypeOf('function'));
      // Switch foreground machine while /files/write is in flight.
      act(() => useStore.getState().selectMachine('other'));
      await act(async () => releaseWrite!());
      await flush();
      expect(writes()).toHaveLength(1);
      expect(posts.some((p) => p.path.endsWith('/stage'))).toBe(true);

      // 2. Unmount during dirty staged save -> Unstage File still runs git unstage.
      posts.length = 0;
      let releaseIndexWrite: ((r: Response) => void) | undefined;
      writeIndexHandler = () => new Promise<Response>((resolve) => (releaseIndexWrite = resolve));
      useStore.getState().selectMachine('m');
      await render({ mode: 'staged' });
      await act(async () => editor.model!.modified.setValue('a\nb\nc-unmount-file\n'));
      await flush();
      await act(async () => button(t('git.diff.unstageFile'))!.click());
      await vi.waitFor(() => expect(releaseIndexWrite).toBeTypeOf('function'));
      // Unmount DiffPane while writeIndex is in flight.
      await act(async () => root.unmount());
      root = createRoot(host);
      await act(async () =>
        releaseIndexWrite!(
          new Response(
            JSON.stringify({
              oid: '5'.repeat(40),
              mode: '100644',
              worktreeSync: 'synced_equal',
              worktreeStat: { size: 19, mtime: 9000 },
            }),
          ),
        ),
      );
      await flush();
      expect(posts.some((p) => p.path.endsWith('/unstage'))).toBe(true);

      // 3. Unmount during dirty staged save -> Hunk Unstage still runs git applyPatch.
      posts.length = 0;
      releaseIndexWrite = undefined;
      await render({ mode: 'staged' });
      await act(async () => editor.model!.modified.setValue('a\nb\nc-unmount-hunk\n'));
      await flush();
      editor.lineChanges = [{ originalStartLineNumber: 2, originalEndLineNumber: 0, modifiedStartLineNumber: 3, modifiedEndLineNumber: 3 }];
      await act(async () => editor.diffListener!());
      await select([{ startLineNumber: 3, endLineNumber: 3, endColumn: 1 }]);
      await act(async () => hunk('unstage')!.click());
      await vi.waitFor(() => expect(releaseIndexWrite).toBeTypeOf('function'));
      // Unmount DiffPane while writeIndex is in flight.
      await act(async () => root.unmount());
      root = createRoot(host);
      await act(async () =>
        releaseIndexWrite!(
          new Response(
            JSON.stringify({
              oid: '6'.repeat(40),
              mode: '100644',
              worktreeSync: 'synced_equal',
              worktreeStat: { size: 19, mtime: 9100 },
            }),
          ),
        ),
      );
      await flush();
      expect(posts.some((p) => p.path.endsWith('/applyPatch'))).toBe(true);
    });

    it('toasts save errors and conflicts globally when DiffPane is hidden (keepMounted) or unmounted', async () => {
      // 1. Staged index conflict while keepMounted DiffPane is hidden (shown={false}) -> global error toast.
      let releaseIndexWrite: ((r: Response) => void) | undefined;
      writeIndexHandler = () => new Promise<Response>((resolve) => (releaseIndexWrite = resolve));
      await render({ mode: 'staged' }, { shown: true });
      await act(async () => editor.model!.modified.setValue('a\nb\nhidden-conflict\n'));
      await flush();
      useStore.setState({ toasts: [] });
      await act(async () => editor.modifiedSide.commands.at(-1)!());
      await vi.waitFor(() => expect(releaseIndexWrite).toBeTypeOf('function'));
      await render({ mode: 'staged' }, { shown: false });
      await act(async () => releaseIndexWrite!(new Response(JSON.stringify({ error: 'index_conflict' }), { status: 409 })));
      await flush();
      expect(useStore.getState().toasts.at(-1)).toMatchObject({
        kind: 'error',
        msg: t('git.diff.stagedConflict.banner', { name: 'f.txt' }),
      });

      // 2. Staged save error after DiffPane unmounts -> global saveFailed error toast.
      useStore.setState({ toasts: [] });
      releaseIndexWrite = undefined;
      await render({ mode: 'staged' }, { shown: true });
      await act(async () => editor.modifiedSide.commands.at(-1)!());
      await vi.waitFor(() => expect(releaseIndexWrite).toBeTypeOf('function'));
      await act(async () => root.unmount());
      root = createRoot(host);
      await act(async () => releaseIndexWrite!(new Response(JSON.stringify({ error: 'git_failed', message: 'locked' }), { status: 500 })));
      await flush();
      expect(useStore.getState().toasts.at(-1)).toMatchObject({
        kind: 'error',
        msg: expect.stringContaining(t('git.diff.saveFailed', { error: '' }).slice(0, 6)),
      });

      // 3. Worktree conflict after DiffPane unmounts -> global conflict error toast.
      useStore.setState({ toasts: [] });
      let releaseWtWrite: ((r: Response) => void) | undefined;
      const baseFetch = globalThis.fetch;
      vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
        const url = new URL(input, 'http://x');
        if (init?.method === 'POST' && url.pathname.endsWith('/files/write')) {
          return new Promise<Response>((resolve) => (releaseWtWrite = resolve));
        }
        return baseFetch(input, init);
      });
      await render({ mode: 'worktree' }, { shown: true });
      await act(async () => editor.model!.modified.setValue('a\nB\nc\nD\nwt-unmount\n'));
      await flush();
      await act(async () => editor.modifiedSide.commands.at(-1)!());
      await vi.waitFor(() => expect(releaseWtWrite).toBeTypeOf('function'));
      await act(async () => root.unmount());
      root = createRoot(host);
      await act(async () =>
        releaseWtWrite!(
          new Response(JSON.stringify({ error: 'conflict', current: { exists: true, size: 12, mtime: 9999 } }), { status: 409 }),
        ),
      );
      await flush();
      expect(useStore.getState().toasts.at(-1)).toMatchObject({
        kind: 'error',
        msg: t('git.diff.conflict', { name: 'f.txt' }),
      });
    });
  });
});
