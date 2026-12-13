// @vitest-environment jsdom
//
// The file explorer's editor pane (plugins/files/EditorPane.tsx) with
// Monaco replaced: it loads a file with the version in its ETag, saves with
// that version, and on a conflict offers to load the file again or to
// overwrite it; files that are not text are offered for download; media
// show as in Quick Look; a preview is kept by its first edit; the gutter
// marks lines that differ from the quick diff provider's text.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

vi.mock('../lib/conn', () => ({ conn: { setTheme: () => {}, send: () => {}, connected: true } }));

/** Monaco's model: its line ends are of one kind, which its text decides
 * (eolOf); setValue drops the undo history. */
class FakeModel {
  value = '';
  eol: '\n' | '\r\n' = '\n';
  version = 1;
  /** setValue calls after the model was made. */
  sets = 0;
  private listeners: Array<() => void> = [];
  constructor(v = '') {
    this.take(v);
  }
  private take(v: string) {
    this.eol = eolOf(v) ?? this.eol;
    this.value = v.replace(/\r\n|\r|\n/g, this.eol);
  }
  getValue() {
    return this.value;
  }
  setValue(v: string) {
    this.take(v);
    this.sets++;
    this.version++;
    this.listeners.forEach((l) => l());
  }
  getEOL() {
    return this.eol;
  }
  pushEOL(seq: number) {
    this.eol = seq === 1 ? '\r\n' : '\n';
    this.value = this.value.replace(/\r\n|\r|\n/g, this.eol);
    this.edits++;
    this.version++;
    this.listeners.forEach((l) => l());
  }
  getAlternativeVersionId() {
    return this.version;
  }
  onDidChangeContent(l: () => void) {
    this.listeners.push(l);
  }
  dispose() {
    models.delete(this.uri);
  }
  uri = '';
  getVersionId() {
    return this.version;
  }
  /** Changes made as edits undo takes back (pushEditOperations). */
  edits = 0;
  getLineCount() {
    return this.value.split('\n').length;
  }
  getLineMaxColumn(line: number) {
    const lines = this.value.split('\n');
    return (lines[line - 1]?.length ?? 0) + 1;
  }
  getPositionAt(offset: number) {
    const lines = this.value.slice(0, offset).split('\n');
    return { lineNumber: lines.length, column: lines[lines.length - 1].length + 1 };
  }
  private offsetAt(line: number, column: number) {
    const lines = this.value.split('\n');
    return lines.slice(0, line - 1).reduce((n, l) => n + l.length + 1, 0) + column - 1;
  }
  pushStackElement() {}
  pushEditOperations(
    _selections: unknown,
    ops: Array<{ range: { start: number; startColumn: number; end: number; endColumn: number }; text: string }>,
  ) {
    for (const op of ops) {
      const a = this.offsetAt(op.range.start, op.range.startColumn);
      const b = this.offsetAt(op.range.end, op.range.endColumn);
      this.value = this.value.slice(0, a) + op.text + this.value.slice(b);
    }
    this.edits++;
    this.version++;
    this.listeners.forEach((l) => l());
    return null;
  }
}

type FakeDecoration = { range: { start: number; end: number }; options: { linesDecorationsClassName: string } };

const focusSpy = vi.fn();
const editor = {
  model: undefined as FakeModel | undefined,
  save: undefined as (() => void) | undefined,
  readOnly: undefined as boolean | undefined,
  setModel(m: FakeModel) {
    this.model = m;
  },
  getModel() {
    return this.model;
  },
  getValue() {
    return this.model!.getValue();
  },
  /** The key listeners of this editor: the save chord runs `save`, any
   * chord `press`. */
  press: undefined as ((chord: number) => void) | undefined,
  onKeyDown(
    l: (e: { equals(k: number): boolean; browserEvent: { repeat: boolean }; preventDefault(): void; stopPropagation(): void }) => void,
  ) {
    this.press = (chord) => l({ equals: (k) => k === chord, browserEvent: { repeat: false }, preventDefault() {}, stopPropagation() {} });
    this.save = () => this.press!(2048 | 49);
    return { dispose() {} };
  },
  updateOptions(o: { readOnly?: boolean }) {
    this.readOnly = o.readOnly;
  },
  focus: focusSpy,
  /** Where the cursor was put and which lines/ranges were shown (revealAt). */
  positions: [] as Array<{ lineNumber: number; column: number }>,
  selections: [] as Array<{ startLineNumber: number; startColumn: number; endLineNumber: number; endColumn: number }>,
  revealed: [] as number[],
  revealedRanges: [] as Array<{ startLineNumber: number; startColumn: number; endLineNumber: number; endColumn: number }>,
  setPosition(p: { lineNumber: number; column: number }) {
    this.positions.push(p);
  },
  setSelection(r: { startLineNumber: number; startColumn: number; endLineNumber: number; endColumn: number }) {
    this.selections.push(r);
  },
  revealLineInCenter(line: number) {
    this.revealed.push(line);
  },
  revealRangeInCenter(r: { startLineNumber: number; startColumn: number; endLineNumber: number; endColumn: number }) {
    this.revealedRanges.push(r);
  },
  dispose() {},
  savedState: undefined as unknown,
  restoredStates: [] as unknown[],
  layout() {},
  saveViewState() {
    return this.savedState ?? null;
  },
  restoreViewState(s: unknown) {
    this.restoredStates.push(s);
  },
  scrollTop: 0,
  scrollLeft: 0,
  lineHeight: 20,
  cursorPos: { lineNumber: 1, column: 1 },
  scrollListeners: [] as Array<(e: { scrollTopChanged: boolean; scrollLeftChanged: boolean }) => void>,
  cursorListeners: [] as Array<() => void>,
  getScrollTop() {
    return this.scrollTop;
  },
  getScrollLeft() {
    return this.scrollLeft;
  },
  setScrollTop(top: number) {
    const changed = this.scrollTop !== top;
    this.scrollTop = top;
    if (changed) this.scrollListeners.forEach((l) => l({ scrollTopChanged: true, scrollLeftChanged: false }));
  },
  setScrollLeft(left: number) {
    const changed = this.scrollLeft !== left;
    this.scrollLeft = left;
    if (changed) this.scrollListeners.forEach((l) => l({ scrollTopChanged: false, scrollLeftChanged: true }));
  },
  getTopForLineNumber(lineNumber: number) {
    return Math.max(0, (lineNumber - 1) * this.lineHeight);
  },
  getVisibleRanges() {
    const startLineNumber = Math.max(1, Math.floor(this.scrollTop / this.lineHeight) + 1);
    return [{ startLineNumber }];
  },
  getPosition() {
    return this.cursorPos;
  },
  onDidScrollChange(l: (e: { scrollTopChanged: boolean; scrollLeftChanged: boolean }) => void) {
    this.scrollListeners.push(l);
    return {
      dispose: () => {
        this.scrollListeners = this.scrollListeners.filter((x) => x !== l);
      },
    };
  },
  onDidChangeCursorPosition(l: () => void) {
    this.cursorListeners.push(l);
    return {
      dispose: () => {
        this.cursorListeners = this.cursorListeners.filter((x) => x !== l);
      },
    };
  },
  onDidChangeModelContent(l: () => void) {
    this.model?.onDidChangeContent(l);
    return { dispose() {} };
  },
  /** Active decoration collections (quick diff, target line ranges, etc.). */
  _decorationSets: new Set<FakeDecoration[]>(),
  get decorations(): FakeDecoration[] {
    return [...this._decorationSets].flat();
  },
  createDecorationsCollection(d: FakeDecoration[]) {
    const entry = [...d];
    editor._decorationSets.add(entry);
    return {
      clear: () => {
        editor._decorationSets.delete(entry);
      },
    };
  },
};
let separate = false;
/** The models not disposed, by their URI. */
const models = new Map<string, FakeModel>();
const monaco = {
  Uri: { from: (o: unknown) => o },
  KeyMod: { CtrlCmd: 2048, Shift: 1024 },
  KeyCode: { KeyS: 49, KeyV: 52 },
  Range: class {
    constructor(
      public start: number,
      public startColumn: number,
      public end: number,
      public endColumn = 1,
    ) {}
  },
  editor: {
    getModel: (uri: unknown) => models.get(JSON.stringify(uri)) ?? null,
    createModel: vi.fn((v: string, _language: unknown, uri: unknown) => {
      const model = new FakeModel(v);
      model.uri = JSON.stringify(uri);
      models.set(model.uri, model);
      return model;
    }),
    OverviewRulerLane: { Left: 1 },
    EndOfLineSequence: { LF: 0, CRLF: 1 },
  },
};
vi.mock('../plugins/monaco', () => ({
  setLanguage: vi.fn(),
  createEditor: vi.fn(async (_el: HTMLElement, o: { readOnly?: boolean }) => {
    // With `separate`, each editor is its own (as in Monaco): own model and key listener.
    const e = separate ? Object.create(editor) : editor;
    e.readOnly = o.readOnly;
    return { monaco, editor: e };
  }),
}));

// The desktop app's links and machines' images in rendered Markdown.
import '../desktopHosts';
import { useStore } from '../state/store';
import { terms, useTerms } from '../state/terms';
import type { MachineState } from '../lib/machine';
import * as L from '../workbench/layout';
import type { Layout } from '../workbench/layout';
import { stubPlugin, withPlugins } from './fixtures';
import { DATABASES_PLUGIN, DATABASES_VIEW, SQLITE_SOURCE } from '../plugins/databases/view';
import { isMac } from '../commands/keys';
import { t } from '../i18n';
import { keyLabel } from '../commands/keys';
import {
  CHECK_MS,
  EditorPane,
  MAX_SIZE,
  PREVIEW_KEY,
  isPreviewChord,
  eolOf,
  keepViewState,
  keptViewState,
  loadText,
  resetViewStates,
  versionOf,
} from '../plugins/files/EditorPane';
import { docViewState } from '../lib/docViewState';
import { codeDocView, markdownDocView } from '../plugins/files/editor/viewState';
import { dropEdit } from '../workbench/unsaved';
import { unsavedPanes } from '../state/panes';
import { workingCopies } from '../editor/workingCopy';
import { noteMoved, resetMoves } from '../plugins/files/moved';
import { useDownloads } from '../transfers/download';
import { registerQuickDiff } from '../plugins/files/quickDiff';
import '../plugins/databases/api';
import { useGoneFiles, watchMessage } from '../plugins/files/gone';
import { useSettings } from '../settings';
import { MIXED_LINE_ENDINGS } from '../eol';
import { settle } from './fakeTerms';
import { tooltipText } from './tooltipText';
import { createPaneHeaderStore, fitActions, PaneHeaderSlot, type ActionBarItem } from '../ui';

/** The file on the machine. */
let file: { text: string | Uint8Array<ArrayBuffer>; size: number; mtime: number } | undefined;
/** The status /file answers with instead of the file (a stat that failed),
 * and its code (the header of a plain-text failure). */
let fileStatus: number | undefined;
let fileErrorCode: string | undefined;
/** While set, reading the file's contents waits for it. */
let hold: Promise<void> | undefined;
/** While set, saving the file waits for it. */
let holdWrite: Promise<void> | undefined;
const writes: Array<{ q: URLSearchParams; body: string; raw: Uint8Array }> = [];
const fileRequests: Array<{ method: string; path: string; maxSize: string | null; range: string | null }> = [];
const statRequests: string[][] = [];
/** The next write stops partway (the machine's disk is full). */
let failWrite = false;

function stubFetch() {
  vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
    const url = new URL(input, 'http://x');
    const method = init?.method ?? 'GET';
    if (url.pathname === '/api/m/m/file') {
      const range = new Headers(init?.headers).get('Range');
      fileRequests.push({ method, path: url.searchParams.get('path') ?? '', maxSize: url.searchParams.get('max_size'), range });
      if (fileStatus)
        return new Response('lstat: input/output error', {
          status: fileStatus,
          headers: fileErrorCode ? { 'X-Error-Code': fileErrorCode } : {},
        });
      if (!file) return new Response('not found', { status: 404 });
      const etag = `W/"${file.size.toString(16)}-${file.mtime.toString(16)}"`;
      // A range of the file's first bytes, as the hub answers one (serve.ts).
      const first = range && /^bytes=0-(\d+)$/.exec(range);
      if (first) {
        const bytes = typeof file.text === 'string' ? new TextEncoder().encode(file.text) : file.text;
        return new Response(bytes.slice(0, Number(first[1]) + 1), { status: 206, headers: { ETag: etag } });
      }
      const headers = { ETag: etag, 'Content-Length': String(file.size) };
      if (method !== 'HEAD' && hold) await hold;
      return new Response(method === 'HEAD' ? null : file.text, { status: 200, headers });
    }
    if (url.pathname === '/api/m/m/p/files/stat') {
      const { paths } = JSON.parse(init!.body as string) as { paths: string[] };
      statRequests.push(paths);
      return new Response(
        JSON.stringify({
          entries: paths.map((path) => (file ? { path, exists: true, size: file.size, mtime: file.mtime } : { path, exists: false })),
        }),
      );
    }
    if (url.pathname === '/api/m/m/p/files/write') {
      const raw = init!.body as Uint8Array;
      const body = new TextDecoder().decode(raw);
      writes.push({ q: url.searchParams, body, raw });
      if (holdWrite) await holdWrite;
      const q = url.searchParams;
      const cur = file ? { path: q.get('path'), exists: true, size: file.size, mtime: file.mtime } : { path: q.get('path'), exists: false };
      const matches =
        q.get('force') === '1' ||
        (file && +q.get('mtime')! === file.mtime && +q.get('size')! === file.size) ||
        (!file && q.get('new') === '1');
      if (!matches) return new Response(JSON.stringify({ error: 'conflict', current: cur }), { status: 409 });
      if (failWrite) {
        failWrite = false;
        file = { text: body.slice(0, 2), size: 2, mtime: (file?.mtime ?? 0) + 500 };
        return new Response(JSON.stringify({ error: 'partial_write', message: 'partial_write: no_space' }), { status: 400 });
      }
      file = { text: body, size: body.length, mtime: (file?.mtime ?? 0) + 1000 };
      return new Response(
        JSON.stringify({ paths: [q.get('path')], entry: { path: q.get('path'), exists: true, size: file.size, mtime: file.mtime } }),
      );
    }
    return new Response('{}');
  });
}

describe('EditorPane', () => {
  let host: HTMLDivElement;
  let root: Root;
  const flush = () => act(async () => settle());
  const render = async (path = '/home/u/notes.txt') => {
    await act(async () =>
      root.render(
        createElement(EditorPane, { m: 'm', pane: 'view:v1', view: { id: 'v1', plugin: 'files', kind: 'editor', path }, focused: true }),
      ),
    );
    await flush();
    await flush();
  };
  /** The button named label: by its text or title, else its accessible name (a title with its key). */
  const button = (label: string) => {
    const all = [...host.querySelectorAll<HTMLButtonElement>('button')];
    return (
      all.find((b) => b.textContent?.trim() === label || b.title === label) ??
      all.find((b) => b.getAttribute('aria-label') === label || b.querySelector(`:scope > [aria-label="${label}"]`))
    );
  };

  beforeEach(() => {
    file = { text: 'hello', size: 5, mtime: 7000 };
    fileStatus = undefined;
    fileErrorCode = undefined;
    hold = undefined;
    holdWrite = undefined;
    writes.length = 0;
    fileRequests.length = 0;
    statRequests.length = 0;
    failWrite = false;
    useStore.setState({ toasts: [] });
    editor.model = undefined;
    editor.save = undefined;
    editor.savedState = undefined;
    editor.restoredStates = [];
    editor.positions = [];
    editor.selections = [];
    editor.revealed = [];
    editor.revealedRanges = [];
    editor.scrollTop = 0;
    editor.scrollLeft = 0;
    editor.lineHeight = 20;
    editor.cursorPos = { lineNumber: 1, column: 1 };
    editor.scrollListeners = [];
    editor.cursorListeners = [];
    editor._decorationSets.clear();
    useTerms.setState({ machines: {} });
    resetViewStates();
    stubFetch();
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

  // Two split panes of the same file share one canonical ITextModel and
  // WorkingCopy baseline: edits stay in sync live, closing one pane keeps the
  // model alive for the other, and saving in pane 0 clears dirty state and
  // refreshes pane 1's baseline with zero 409 self-conflict.
  it('shares one canonical model and WorkingCopy across split panes of the same file without 409 self-conflict', async () => {
    separate = true;
    const hosts = [document.createElement('div'), document.createElement('div')];
    const roots = hosts.map((h) => {
      document.body.append(h);
      return createRoot(h);
    });
    try {
      const created = () => vi.mocked(monaco.editor.createModel).mock.calls.map((c) => (c[2] as { query: string }).query);
      vi.mocked(monaco.editor.createModel).mockClear();
      const renderSplit = async (i: number) => {
        await act(async () =>
          roots[i].render(
            createElement(EditorPane, {
              m: 'm',
              pane: `view:v${i}`,
              view: { id: `v${i}`, plugin: 'files', kind: 'editor', path: '/home/u/notes.txt' },
              focused: false,
            }),
          ),
        );
        await flush();
        await flush();
      };
      await renderSplit(0);
      await renderSplit(1);
      // Only one canonical ITextModel is created — no ?pane=... clone.
      expect(created()).toEqual(['m=m']);
      expect(models.size).toBe(1);
      const sharedModel = [...models.values()][0]!;

      // Editing the shared model marks both panes dirty immediately; saving from
      // pane 0 clears both panes and updates pane 1's version baseline (no 409).
      await act(async () => sharedModel.setValue('synced edit'));
      await flush();
      expect(hosts[0].querySelector('.files-dirty')).not.toBeNull();
      expect(hosts[1].querySelector('.files-dirty')).not.toBeNull();
      // Save via pane 0's Cmd/Ctrl+S keydown handler on its root container.
      await act(async () => {
        const ev = new KeyboardEvent('keydown', { key: 's', metaKey: isMac, ctrlKey: !isMac, bubbles: true, cancelable: true });
        hosts[0].querySelector('.files-editor')!.dispatchEvent(ev);
      });
      await flush();
      expect(writes).toHaveLength(1);
      expect(writes[0].body).toBe('synced edit');
      expect(hosts[0].querySelector('.files-dirty')).toBeNull();
      expect(hosts[1].querySelector('.files-dirty')).toBeNull();
      expect(hosts[1].querySelector('[data-notice="conflict"]')).toBeNull();

      // Edit again and save via pane 1 — uses the updated version baseline, zero 409 conflict!
      await act(async () => sharedModel.setValue('synced edit 2'));
      await flush();
      await act(async () => {
        const ev = new KeyboardEvent('keydown', { key: 's', metaKey: isMac, ctrlKey: !isMac, bubbles: true, cancelable: true });
        hosts[1].querySelector('.files-editor')!.dispatchEvent(ev);
      });
      await flush();
      expect(writes).toHaveLength(2);
      expect(writes[1].body).toBe('synced edit 2');
      expect(hosts[0].querySelector('[data-notice="conflict"]')).toBeNull();
      expect(hosts[1].querySelector('[data-notice="conflict"]')).toBeNull();

      // Edit again, close the newer holder (pane 1 leaves layout and unmounts), and
      // verify saving via pane 0's unsaved guard still runs pane 0's live save adapter
      // rather than pane 1's dead ref.
      await act(async () => {
        useTerms.setState({
          machines: {
            m: {
              layout: {
                version: 2,
                selected: 0,
                workspaces: [
                  {
                    id: 'w1',
                    name: 'w',
                    cwd: '/home/u',
                    selected: 0,
                    tabs: [
                      {
                        root: { view: { id: 'v0', plugin: 'files', kind: 'editor', path: '/home/u/notes.txt' } },
                        focused: 'view:v0',
                      },
                    ],
                  },
                ],
              },
            } as never,
          },
        });
      });
      await act(async () => sharedModel.setValue('after pane 1 closed'));
      await flush();
      await act(async () => roots[1].render(null));
      await flush();
      expect(models.size).toBe(1);
      const guards = unsavedPanes('m', ['view:v0']);
      expect(guards).toHaveLength(1);
      let saved = false;
      await act(async () => {
        saved = await guards[0].save();
      });
      expect(saved).toBe(true);
      await flush();
      expect(writes).toHaveLength(3);
      expect(writes[2].body).toBe('after pane 1 closed');
      expect(hosts[0].querySelector('.files-dirty')).toBeNull();

      // Closing pane 0 disposes the clean shared model; reopening creates it again.
      await act(async () => {
        useTerms.setState({ machines: {} });
      });
      await act(async () => roots[0].render(null));
      expect(models.size).toBe(0);
      await renderSplit(1);
      expect(created()).toEqual(['m=m', 'm=m']);
    } finally {
      for (const r of roots) await act(async () => r.unmount());
      hosts.forEach((h) => h.remove());
      separate = false;
    }
  });

  it('reloads a clean EditorPane when external file sync has no applyCleanModel (never advancing baseline over stale model) and strips BOM', async () => {
    await render();
    const model = editor.model!;
    expect(model.getValue()).toBe('hello');

    // Disk now has a UTF-8 BOM-prefixed file written externally (e.g. detached staged save without Monaco ref).
    file = { text: '\ufefffrom-staged\n', size: 15, mtime: 8000 };
    await act(async () => {
      workingCopies.notifyExternalFileSync({
        kind: 'written',
        m: 'm',
        path: '/home/u/notes.txt',
        text: '\ufefffrom-staged\n',
        stat: { size: 15, mtime: 8000 },
      });
    });
    await flush();
    await flush();

    // EditorPane re-read disk, updated its live model without a literal BOM, and preserved bom: true for future saves.
    expect(model.getValue()).toBe('from-staged\n');
    expect(host.querySelector('.files-dirty')).toBeNull();
    await act(async () => model.setValue('from-staged-edited\n'));
    await act(async () => {
      const ev = new KeyboardEvent('keydown', { key: 's', metaKey: isMac, ctrlKey: !isMac, bubbles: true, cancelable: true });
      host.querySelector('.files-editor')!.dispatchEvent(ev);
    });
    await flush();
    expect(new TextDecoder('utf-8', { ignoreBOM: true }).decode(writes.at(-1)!.raw)).toBe('\ufefffrom-staged-edited\n');
  });

  // The chord is each editor's own: with two panes mounted, Cmd+S in one
  // saves its file, not the one of the editor created last.
  it('saves each pane’s own file on the save chord, and on the chord outside the editor', async () => {
    separate = true;
    try {
      const editors: Array<{ model?: FakeModel; save?: () => void }> = [];
      const hosts = [document.createElement('div'), document.createElement('div')];
      const roots = hosts.map((h) => {
        document.body.append(h);
        return createRoot(h);
      });
      const paths = ['/home/u/a.txt', '/home/u/b.txt'];
      const { createEditor } = await import('../plugins/monaco');
      const spy = vi.mocked(createEditor);
      for (const i of [0, 1]) {
        await act(async () =>
          roots[i].render(
            createElement(EditorPane, {
              m: 'm',
              pane: `view:v${i}`,
              view: { id: `v${i}`, plugin: 'files', kind: 'editor', path: paths[i] },
              focused: true,
            }),
          ),
        );
        await flush();
        await flush();
        editors.push((await spy.mock.results[spy.mock.results.length - 1].value).editor);
      }
      await act(async () => editors[0].model!.setValue('first'));
      await act(async () => editors[0].save!());
      await flush();
      expect(writes.map((w) => [w.q.get('path'), w.body])).toEqual([['/home/u/a.txt', 'first']]);

      // On the toolbar, outside Monaco: Ctrl+S (Cmd+S on macOS) of the pane at hand.
      await act(async () => editors[1].model!.setValue('second'));
      const bar = hosts[1].querySelector<HTMLElement>('.files-editor')!;
      const key = async (init: KeyboardEventInit) => {
        const ev = new KeyboardEvent('keydown', { key: 's', bubbles: true, cancelable: true, ...init });
        await act(async () => void bar.dispatchEvent(ev));
        return ev;
      };
      const mac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
      const chord = mac ? { metaKey: true } : { ctrlKey: true };
      expect((await key({ ...chord, shiftKey: true })).defaultPrevented).toBe(false);
      expect((await key({ ...chord, repeat: true })).defaultPrevented).toBe(true);
      expect(writes).toHaveLength(1);
      expect((await key(chord)).defaultPrevented).toBe(true);
      await flush();
      expect(writes.map((w) => [w.q.get('path'), w.body])).toEqual([
        ['/home/u/a.txt', 'first'],
        ['/home/u/b.txt', 'second'],
      ]);
      for (const r of roots) await act(async () => r.unmount());
      hosts.forEach((h) => h.remove());
    } finally {
      separate = false;
    }
  });

  // A search's match: the editor shows its line with the cursor at its
  // column once the text is there, and again when asked again (reveal).
  it('shows the line and column the view asks for', async () => {
    editor.positions = [];
    editor.revealed = [];
    file = { text: 'a\nb\nneedle here\n', size: 16, mtime: 7000 };
    const view = (reveal: number) => ({ id: 'v1', plugin: 'files', kind: 'editor', path: '/home/u/n.txt', line: 3, col: 2, reveal });
    await act(async () => root.render(createElement(EditorPane, { m: 'm', pane: 'view:v1', view: view(1), focused: true })));
    await flush();
    await flush();
    expect(editor.positions).toEqual([{ lineNumber: 3, column: 2 }]);
    expect(editor.revealed).toEqual([3]);
    // The same request, drawn again: nothing moves; a new one shows it again.
    await act(async () => root.render(createElement(EditorPane, { m: 'm', pane: 'view:v1', view: view(1), focused: false })));
    expect(editor.revealed).toEqual([3]);
    await act(async () => root.render(createElement(EditorPane, { m: 'm', pane: 'view:v1', view: view(2), focused: false })));
    expect(editor.revealed).toEqual([3, 3]);
  });

  it('reads the version from the ETag', () => {
    expect(versionOf('W/"1a-ff"')).toEqual({ size: 26, mtime: 255 });
    // A file changed before 1970, as the hub writes its time.
    const before1970 = Date.UTC(1969, 6, 20, 20, 17, 40, 250);
    expect(versionOf(`W/"${(5).toString(16)}-${before1970.toString(16)}"`)).toEqual({ size: 5, mtime: before1970 });
    expect(versionOf('"x"')).toBeUndefined();
    expect(versionOf('W/"-1-ff"')).toBeUndefined();
  });

  // The pane's header is one row: the file's state beside its title, its
  // actions before the pane's own (ui/PaneHeaderSlot.tsx), nothing of them
  // drawn in the body; as the header narrows, Save and the Markdown view
  // fold last.
  describe("in its pane's header", () => {
    const inHeader = async (path: string, preview = false) => {
      const store = createPaneHeaderStore();
      await act(async () =>
        root.render(
          createElement(
            PaneHeaderSlot.Provider,
            { value: store },
            createElement(EditorPane, {
              m: 'm',
              pane: 'view:v1',
              view: { id: 'v1', plugin: 'files', kind: 'editor', path, ...(preview ? { preview: true } : {}) },
              focused: true,
            }),
          ),
        ),
      );
      await flush();
      await flush();
      return store;
    };
    /** The ids in the order they fold as the toolbar narrows (icons 24 wide, the view 120). */
    const foldOrder = (items: readonly ActionBarItem[]) => {
      const full = new Map(items.map((i) => [i.id, i.kind === 'custom' ? 120 : 24]));
      const order: string[] = [];
      for (let avail = 1000; avail >= 0; avail -= 4) {
        const fit = fitActions(items, { avail, full, least: new Map(), icon: 24, end: 0, gap: 0 }, true);
        for (const id of fit.folded) if (!order.includes(id)) order.push(id);
      }
      return order;
    };

    it('offers a Markdown file’s actions there, the view and Save folding last', async () => {
      file = { text: '# T', size: 3, mtime: 7000 };
      const store = await inHeader('/home/u/README.md', true);
      expect(host.querySelector('[data-pane-bar]')).toBeNull();
      const items = store.get().actions;
      expect(items.map((i) => i.id)).toEqual(['files.keep', 'files.revert', 'files.reveal', 'files.mode', 'files.save']);
      expect(foldOrder(items)).toEqual(['files.reveal', 'files.revert', 'files.keep', 'files.mode', 'files.save']);
      // Nothing to save yet: Save says why.
      expect(items.find((i) => i.id === 'files.save')!.disabledReason).toEqual({ text: t('files.saveNothing') });
    });

    it('says the file is unsaved beside its title', async () => {
      const store = await inHeader('/home/u/notes.txt');
      expect(store.get().status).toEqual([]);
      expect(store.get().actions.map((i) => i.id)).toContain('files.wrap');
      await act(async () => editor.model!.setValue('changed'));
      await flush();
      expect(store.get().status).toHaveLength(1);
      expect(store.get().actions.find((i) => i.id === 'files.save')!.disabledReason).toBeUndefined();
      // Its edit is not kept for the next pane.
      await act(async () => root.unmount());
      dropEdit('m', 'view:v1');
      root = createRoot(host);
    });
  });

  it('saves with the version it loaded, and keeps a file changed meanwhile unless told', async () => {
    await render();
    expect(editor.model?.getValue()).toBe('hello');
    expect(host.querySelector('.files-dirty')).toBeNull();
    await act(async () => editor.model!.setValue('hello world'));
    expect(host.querySelector('.files-dirty')).not.toBeNull();
    await act(async () => editor.save!());
    await flush();
    expect(writes[0].q.get('mtime')).toBe('7000');
    expect(writes[0].q.get('size')).toBe('5');
    expect(file?.text).toBe('hello world');
    expect(host.querySelector('.files-dirty')).toBeNull();

    // Changed on the machine since: a conflict, nothing written.
    file = { text: 'theirs', size: 6, mtime: 99000 };
    await act(async () => editor.model!.setValue('mine'));
    await act(async () => editor.save!());
    await flush();
    expect(file.text).toBe('theirs');
    expect(host.querySelector('[data-notice="conflict"]')?.textContent).toContain(t('files.conflict.changed', { name: 'notes.txt' }));
    // Overwrite.
    await act(async () => button(t('files.conflict.overwrite'))!.click());
    await flush();
    expect(writes[writes.length - 1].q.get('force')).toBe('1');
    expect(file.text).toBe('mine');
    expect(host.querySelector('[data-notice="conflict"]')).toBeNull();

    // Again, and this time load theirs.
    file = { text: 'theirs again', size: 12, mtime: 123000 };
    await act(async () => editor.model!.setValue('mine again'));
    await act(async () => editor.save!());
    await flush();
    await act(async () => button(t('files.conflict.reload'))!.click());
    await flush();
    expect(editor.model!.getValue()).toBe('theirs again');
    expect(host.querySelector('[data-notice="conflict"]')).toBeNull();
    expect(host.querySelector('.files-dirty')).toBeNull();
    // Saving now goes with the version loaded.
    await act(async () => editor.model!.setValue('merged'));
    await act(async () => editor.save!());
    await flush();
    expect(file.text).toBe('merged');
  });

  it('creates a file that is not there yet, refusing one made meanwhile', async () => {
    file = undefined;
    await render('/home/u/new.txt');
    expect(editor.model?.getValue()).toBe('');
    await act(async () => editor.model!.setValue('first'));
    file = { text: 'other', size: 5, mtime: 1000 };
    await act(async () => editor.save!());
    await flush();
    expect(writes[0].q.get('new')).toBe('1');
    expect(host.querySelector('[data-notice="conflict"]')).not.toBeNull();
  });

  it('keeps the text after a write that stopped partway, and saves it again over what is there', async () => {
    await render();
    await act(async () => editor.model!.setValue('hello world'));
    failWrite = true;
    await act(async () => editor.save!());
    await flush();
    expect(file?.text).toBe('he');
    expect(host.querySelector('.files-dirty')).not.toBeNull();
    const toast = useStore.getState().toasts.at(-1)!;
    expect(toast.kind).toBe('error');
    expect(toast.msg).toBe(t('files.saveFailed', { error: t('files.error.partial_write.no_space') }));
    expect(toast.action?.label).toBe(t('files.saveAgain'));
    await act(async () => toast.action!.run());
    await flush();
    expect(writes.at(-1)!.q.get('force')).toBe('1');
    expect(file?.text).toBe('hello world');
    expect(host.querySelector('.files-dirty')).toBeNull();
  });

  // A rename in the explorer moves the editor to the new path (followMove):
  // its unsaved text goes along and a save writes the new path, also from
  // text kept for a pane not shown.
  it('keeps unsaved text across a rename of its file, and saves where the file is now', async () => {
    resetMoves();
    useTerms.setState({
      machines: {
        m: {
          terminals: {},
          layout: {
            workspaces: [
              { id: 'w', tabs: [{ root: { view: { id: 'v1', plugin: 'files', kind: 'editor' } }, focused: 'view:v1' }], selected: 0 },
            ],
            selected: 0,
          } as unknown as Layout,
        },
      },
    });
    try {
      await render('/home/u/notes.txt');
      await act(async () => editor.model!.setValue('unsaved edit'));
      noteMoved('m', '/home/u/notes.txt', '/home/u/renamed.txt');
      await render('/home/u/renamed.txt');
      expect(editor.model?.getValue()).toBe('unsaved edit');
      await act(async () => editor.save!());
      await flush();
      expect(writes.at(-1)?.q.get('path')).toBe('/home/u/renamed.txt');
      // Text kept while the pane is not shown is saved where the file went.
      await act(async () => editor.model!.setValue('more'));
      await act(async () => root.unmount());
      noteMoved('m', '/home/u/renamed.txt', '/home/u/again.txt');
      const [guard] = unsavedPanes('m', ['view:v1']);
      expect(guard).toBeDefined();
      await act(async () => void (await guard!.save()));
      expect(writes.at(-1)?.q.get('path')).toBe('/home/u/again.txt');
      root = createRoot(host);
    } finally {
      dropEdit('m', 'view:v1');
      resetMoves();
    }
  });

  it('edits nothing when view only', async () => {
    useStore.getState().setViewOnly(true);
    await render();
    expect(editor.readOnly).toBe(true);
    expect(button(t('files.save'))).toBeUndefined();
    await act(async () => editor.save!());
    expect(writes).toEqual([]);
  });

  it('offers files that are not text for download', async () => {
    file = { text: new Uint8Array([0x89, 0x50, 0, 1]), size: 4, mtime: 1 };
    expect((await loadText('m', '/a.bin')).kind).toBe('binary');
    file = { text: new Uint8Array([0xff, 0xfe, 0x41]), size: 3, mtime: 1 };
    expect((await loadText('m', '/a.txt')).kind).toBe('notUtf8');
    file = { text: 'x', size: MAX_SIZE + 1, mtime: 1 };
    expect(MAX_SIZE).toBe(32 << 20);
    expect((await loadText('m', '/big.log')).kind).toBe('tooLarge');
    file = { text: new Uint8Array([0, 0]), size: 2, mtime: 1 };
    await render('/home/u/a.bin');
    expect(host.textContent).toContain(t('files.binary', { name: 'a.bin' }));
    // Through the downloads panel (download.ts), not a link of its own.
    expect(host.querySelector('a[href*="download=1"]')).toBeNull();
    const links: string[] = [];
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      links.push(this.getAttribute('href') ?? '');
    });
    try {
      useDownloads.setState({ active: [], history: [] });
      await act(async () => host.querySelector<HTMLButtonElement>('.files-editor-note button.btn')!.click());
      expect(links).toHaveLength(1);
      expect(links[0]).toMatch(/^\/api\/m\/m\/download\?path=%2Fhome%2Fu%2Fa\.bin&dl=/);
      expect(useDownloads.getState().active.map((x) => x.paths)).toEqual([['/home/u/a.bin']]);
    } finally {
      click.mockRestore();
      useDownloads.setState({ active: [], history: [] });
    }
  });

  describe('SQLite databases', () => {
    const header = new TextEncoder().encode('SQLite format 3\0');
    /** A database's first page, as SQLite writes it: the header, then binary. */
    const database = () => new Uint8Array([...header, 0x10, 0x00, 0x01, 0x01, 0x00, 0x40, 0x20, 0x20, ...new Uint8Array(64)]);
    const setDatabasesOn = (on: boolean) =>
      act(async () =>
        useSettings.setState((s) => ({
          values: { ...s.values, [`plugins.${DATABASES_PLUGIN}.enabled`]: { value: on, source: 'global' } },
        })),
      );

    withPlugins([stubPlugin(DATABASES_PLUGIN)]);
    afterEach(async () => {
      await act(async () =>
        useSettings.setState((s) => {
          const { [`plugins.${DATABASES_PLUGIN}.enabled`]: _, ...values } = s.values;
          return { values };
        }),
      );
      vi.restoreAllMocks();
    });

    it('tells a database from other files that are not text by its header, whatever its name', async () => {
      file = { text: database(), size: 88, mtime: 1 };
      expect(await loadText('m', '/home/u/History')).toEqual({ kind: 'binary', sqlite: true });
      file = { text: new Uint8Array([0x89, 0x50, 0, 1]), size: 4, mtime: 1 };
      expect(await loadText('m', '/home/u/app.db')).toEqual({ kind: 'binary', sqlite: false });
    });

    it('reads only the header of a database too large to edit', async () => {
      file = { text: database(), size: MAX_SIZE + 1, mtime: 1 };
      expect(await loadText('m', '/home/u/big.sqlite')).toEqual({ kind: 'tooLarge', sqlite: true });
      expect(fileRequests.map((r) => [r.maxSize, r.range])).toEqual([
        [String(MAX_SIZE), null],
        [null, `bytes=0-${header.length - 1}`],
      ]);
      file = { text: 'x', size: MAX_SIZE + 1, mtime: 1 };
      expect(await loadText('m', '/home/u/big.db')).toEqual({ kind: 'tooLarge', sqlite: false });
    });

    it('turns the editor into the database viewer of the file, in its place', async () => {
      await setDatabasesOn(true);
      file = { text: database(), size: 88, mtime: 1 };
      const mutate = vi.spyOn(terms, 'mutate').mockReturnValue(true);
      await render('/home/u/app.db');
      expect(host.textContent).toContain(t('files.sqlite', { name: 'app.db' }));
      expect(host.textContent).not.toContain(t('files.binary', { name: 'app.db' }));
      expect(button(t('preview.download'))).toBeDefined();
      const open = button(t('files.openInDatabaseViewer'))!;
      expect(open.classList.contains('primary')).toBe(true);
      mutate.mockClear();
      await act(async () => open.click());
      expect(mutate).toHaveBeenCalledTimes(1);
      const before = L.openPane(L.createWorkspace(L.emptyLayout, 'w', 'home', '/home/u'), {
        view: { id: 'v1', plugin: 'files', kind: 'editor', path: '/home/u/app.db' },
      });
      const after = mutate.mock.calls[0][1](before);
      expect(mutate.mock.calls[0][0]).toBe('m');
      expect((L.findLeaf(after, 'view:v1') as L.PluginLeaf).view).toEqual({
        id: 'v1',
        plugin: DATABASES_PLUGIN,
        kind: DATABASES_VIEW,
        source: SQLITE_SOURCE,
        path: '/home/u/app.db',
      });
    });

    it('offers to turn the databases plugin on while it is off, unless view only', async () => {
      await setDatabasesOn(false);
      file = { text: database(), size: 88, mtime: 1 };
      await render('/home/u/app.db');
      expect(host.textContent).toContain(t('files.sqlite', { name: 'app.db' }));
      expect(host.textContent).toContain(t('files.sqlite.pluginOff'));
      expect(button(t('files.openInDatabaseViewer'))).toBeUndefined();
      await act(async () => button(t('files.sqlite.turnOn'))!.click());
      await flush();
      expect(useSettings.getState().values[`plugins.${DATABASES_PLUGIN}.enabled`]?.value).toBe(true);
      expect(button(t('files.openInDatabaseViewer'))).toBeDefined();

      await act(async () => root.unmount());
      root = createRoot(host);
      await setDatabasesOn(false);
      useStore.getState().setViewOnly(true);
      await render('/home/u/app.db');
      expect(host.textContent).toContain(t('files.sqlite.pluginOff'));
      expect(button(t('files.sqlite.turnOn'))).toBeUndefined();
    });
  });

  it("marks the lines that differ from the quick diff provider's text", async () => {
    const stop = registerQuickDiff({ follow: () => () => {}, original: async () => 'hello\nold\n' });
    try {
      file = { text: 'hello\nnew\nmore\n', size: 15, mtime: 1 };
      await render();
      await flush();
      expect(editor.decorations.map((d) => [d.range.start, d.range.end, d.options.linesDecorationsClassName])).toEqual([
        [2, 3, 'qd-modified'],
      ]);
    } finally {
      await act(async () => stop());
    }
  });

  it('says a file it cannot read is not readable, rather than opening it empty', async () => {
    fileStatus = 403;
    await render();
    expect(host.querySelector('.files-editor-note[data-note="error"] .ui-error-body')?.textContent).toBe(t('files.error.denied'));
    expect(editor.model).toBeUndefined();
    fileStatus = 502;
    expect(await loadText('m', '/a.txt')).toEqual({ kind: 'error', message: t('files.error.transport') });
    fileStatus = 500;
    fileErrorCode = 'stat';
    // Its code's text, never the machine's words.
    expect(await loadText('m', '/a.txt')).toEqual({ kind: 'error', message: t('files.readFailed', { error: t('error.stat') }) });
    fileErrorCode = undefined;
    expect(await loadText('m', '/a.txt')).toEqual({
      kind: 'error',
      message: t('files.readFailed', { error: t('failure.unexpected', { code: 'http_500' }) }),
    });
    expect(writes).toEqual([]);
  });

  it('keeps a byte order mark it does not show', async () => {
    file = { text: new Uint8Array([0xef, 0xbb, 0xbf, 0x68, 0x69]), size: 5, mtime: 1000 };
    await render();
    expect(editor.model?.getValue()).toBe('hi');
    await act(async () => editor.model!.setValue('ho'));
    await act(async () => editor.save!());
    await flush();
    expect([...writes[0].raw]).toEqual([0xef, 0xbb, 0xbf, 0x68, 0x6f]);
    // A file without one gets none.
    file = { text: 'plain', size: 5, mtime: 1000 };
    expect(await loadText('m', '/b.txt')).toMatchObject({ text: 'plain', version: { bom: false } });
  });

  describe('changes on disk', () => {
    /** Runs the timers by ms (the pane's checks), and what they started. */
    const advance = (ms: number) =>
      act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
      });
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    });
    afterEach(() => {
      vi.useRealTimers();
    });
    const renderNow = async () => {
      await act(async () =>
        root.render(
          createElement(EditorPane, {
            m: 'm',
            pane: 'view:v1',
            view: { id: 'v1', plugin: 'files', kind: 'editor', path: '/home/u/notes.txt' },
            focused: false,
          }),
        ),
      );
      await advance(0);
      await advance(0);
    };

    it('loads a changed file again by an edit undo takes back', async () => {
      await renderNow();
      expect(editor.model?.getValue()).toBe('hello');
      file = { text: 'hello there', size: 11, mtime: 8000 };
      await advance(CHECK_MS);
      expect(editor.model?.getValue()).toBe('hello there');
      expect(editor.model?.edits).toBe(1);
      expect(host.querySelector('.files-dirty')).toBeNull();
    });

    it('makes the model with the file’s text, for Monaco to give it back the undo history it kept', async () => {
      await renderNow();
      expect(monaco.editor.createModel).toHaveBeenLastCalledWith('hello', undefined, expect.anything());
      expect(editor.model?.sets).toBe(0);
    });

    it('loads a file again whose line ends changed by edits undo takes back', async () => {
      await renderNow();
      file = { text: 'hello\r\nthere\nyou\r\n', size: 19, mtime: 8000 };
      await advance(CHECK_MS);
      expect(editor.model?.getValue()).toBe('hello\r\nthere\r\nyou\r\n');
      expect(editor.model?.edits).toBe(2);
      expect(editor.model?.sets).toBe(0);
      file = { text: 'hello\r\nthere\r\nyou\n', size: 19, mtime: 9000 };
      await advance(CHECK_MS);
      expect(editor.model?.edits).toBe(2);
      expect(editor.model?.sets).toBe(0);
    });

    it('keeps the text of a file removed on the machine, and marks it gone until it is back', async () => {
      const gone = () => !!useGoneFiles.getState().gone['m\n/home/u/notes.txt'];
      await renderNow();
      expect(gone()).toBe(false);
      file = undefined;
      await advance(CHECK_MS);
      expect(gone()).toBe(true);
      expect(editor.model?.getValue()).toBe('hello');
      expect(host.querySelector('[data-notice="conflict"]')).toBeNull();
      file = { text: 'hello', size: 5, mtime: 7000 };
      await advance(CHECK_MS);
      expect(gone()).toBe(false);
      expect(editor.model?.getValue()).toBe('hello');
    });

    it('keeps unsaved changes of a file removed, and says when it is back as loaded', async () => {
      const gone = () => !!useGoneFiles.getState().gone['m\n/home/u/notes.txt'];
      await renderNow();
      await act(async () => editor.model!.setValue('typed'));
      file = undefined;
      await advance(CHECK_MS);
      expect(gone()).toBe(true);
      expect(host.querySelector('[data-notice="conflict"]')?.textContent).toContain(t('files.conflict.removed', { name: 'notes.txt' }));
      expect(editor.model?.getValue()).toBe('typed');
      // Back with other text: the bar says so.
      file = { text: 'other', size: 5, mtime: 9000 };
      await advance(CHECK_MS);
      expect(gone()).toBe(false);
      expect(host.querySelector('[data-notice="conflict"]')?.textContent).toContain(t('files.conflict.changed', { name: 'notes.txt' }));
      // Back as it was loaded (from the trash): nothing to resolve, the changes still unsaved.
      file = { text: 'hello', size: 5, mtime: 7000 };
      await advance(CHECK_MS);
      expect(host.querySelector('[data-notice="conflict"]')).toBeNull();
      expect(host.querySelector('.files-dirty')).not.toBeNull();
      expect(editor.model?.getValue()).toBe('typed');
      // Removed again and saved over: the file is made again, the mark goes.
      file = undefined;
      await advance(CHECK_MS);
      expect(gone()).toBe(true);
      await act(async () => button(t('files.conflict.overwrite'))!.click());
      await advance(0);
      expect(writes.at(-1)?.q.get('force')).toBe('1');
      expect(gone()).toBe(false);
    });

    it('keeps what was typed while the file was loading again, and offers the change', async () => {
      await renderNow();
      file = { text: 'theirs', size: 6, mtime: 8000 };
      let release = () => {};
      hold = new Promise((r) => (release = r));
      await advance(CHECK_MS);
      // The pane is reading the new text; the user types meanwhile.
      await act(async () => editor.model!.setValue('typed'));
      hold = undefined;
      release();
      await advance(0);
      expect(editor.model?.getValue()).toBe('typed');
      expect(host.querySelector('[data-notice="conflict"]')?.textContent).toContain(t('files.conflict.changed', { name: 'notes.txt' }));
      // Keep Editing: not offered again for the same change…
      await act(async () => button(t('files.conflict.keep'))!.click());
      await advance(CHECK_MS);
      await advance(CHECK_MS);
      expect(host.querySelector('[data-notice="conflict"]')).toBeNull();
      // …but for a newer one.
      file = { text: 'newer', size: 5, mtime: 9000 };
      await advance(CHECK_MS);
      expect(host.querySelector('[data-notice="conflict"]')).not.toBeNull();
      expect(editor.model?.getValue()).toBe('typed');
    });

    it('stops its 5s checkDisk fallback poller when hub watch pushes the file and restarts if push drops', async () => {
      await act(async () =>
        root.render(
          createElement(EditorPane, {
            m: 'm',
            pane: 'view:v-push',
            view: { id: 'v-push', plugin: 'files', kind: 'editor', path: '/home/u/pushed.txt' },
            focused: false,
          }),
        ),
      );
      await advance(0);
      await advance(0);
      statRequests.length = 0;

      // Activate push watch for the open file: 5s fallback stops immediately.
      watchMessage('m', { t: 'watch', path: '/home/u/pushed.txt', state: 'watching' });
      await advance(CHECK_MS * 4);
      expect(statRequests).toHaveLength(0);

      // Drop push watch: 5s fallback restarts automatically and detects disk edits.
      watchMessage('m', { t: 'watch', path: '/home/u/pushed.txt', state: 'polling' });
      file = { text: 'after drop', size: 10, mtime: 9500 };
      await advance(CHECK_MS);
      expect(statRequests.length).toBeGreaterThanOrEqual(1);
      expect(editor.model?.getValue()).toBe('after drop');
    });
  });

  it('shows media as Quick Look does, without the text editor', async () => {
    await render('/home/u/cat.png');
    // The image is read into the media cache (lib/mediaCache.ts) and shown
    // from its object URL.
    expect(host.querySelector('img')?.getAttribute('alt')).toBe('/home/u/cat.png');
    expect(host.querySelector('img')?.getAttribute('src')).toMatch(/^blob:/);
    expect(host.querySelector('.files-editor-host')).toBeNull();
  });

  // A file that mixes line endings: the editor gives its text back with one
  // kind (as Monaco does); the setting git.mixedLineEndings says whether a
  // save keeps each line's own, unifies them, or the file is read-only.
  describe('mixed line endings', () => {
    const mixed = 'one\r\ntwo\nthree\r\nfour\n';
    const setMode = (v: string) =>
      act(async () => useSettings.setState((s) => ({ values: { ...s.values, [MIXED_LINE_ENDINGS]: { value: v, source: 'global' } } })));
    beforeEach(() => {
      file = { text: mixed, size: mixed.length, mtime: 1000 };
    });
    afterEach(async () => {
      await setMode('keep');
    });

    it('keeps each line’s own ending when saved', async () => {
      await render('/home/u/mixed.txt');
      expect(host.querySelector('[data-notice="eol"]')?.textContent).toBe(t('eol.keep', { name: 'mixed.txt' }));
      await act(async () => editor.model!.setValue('one\ntwo\nTHREE\nfour\nfive\n'));
      await act(async () => editor.save!());
      await flush();
      expect(writes[0].body).toBe('one\r\ntwo\nTHREE\r\nfour\nfive\n');
      // Saved again, from what was saved.
      await act(async () => editor.model!.setValue('one\ntwo\nTHREE\nfour\nfive\nsix\n'));
      await act(async () => editor.save!());
      await flush();
      expect(writes[1].body).toBe('one\r\ntwo\nTHREE\r\nfour\nfive\nsix\n');
    });

    it('writes the editor’s endings when told to unify them', async () => {
      await setMode('unify');
      await render('/home/u/mixed.txt');
      expect(host.querySelector('[data-notice="eol"]')?.textContent).toBe(t('eol.unify', { name: 'mixed.txt' }));
      await act(async () => editor.model!.setValue('one\ntwo\nthree\nfour\n'));
      await act(async () => editor.save!());
      await flush();
      expect(writes[0].body).toBe('one\ntwo\nthree\nfour\n');
      expect(host.querySelector('[data-notice="eol"]')).toBeNull();
    });

    it('opens such a file read-only when told', async () => {
      await setMode('readOnly');
      await render('/home/u/mixed.txt');
      expect(editor.readOnly).toBe(true);
      expect(host.querySelector('[data-notice="eol"]')?.textContent).toBe(t('eol.readOnly', { name: 'mixed.txt' }));
      await act(async () => editor.model!.setValue('changed\n'));
      await act(async () => editor.save!());
      await flush();
      expect(writes).toEqual([]);
      // A file that does not mix them is edited as any.
      file = { text: 'a\nb\n', size: 4, mtime: 2000 };
      await render('/home/u/other.txt');
      expect(editor.readOnly).toBe(false);
    });
  });

  describe('view state across tab switches', () => {
    const layoutWith = (...views: string[]): Layout => {
      const leaf = (id: string) => ({ view: { id, plugin: 'files', kind: 'editor' } });
      const root = views.length === 2 ? { split: 'horizontal', ratio: 0.5, children: views.map(leaf) } : leaf(views[0] ?? 'other');
      return {
        workspaces: [{ id: 'w', tabs: [{ root, focused: `view:${views[0] ?? 'other'}` }], selected: 0 }],
        selected: 0,
      } as unknown as Layout;
    };

    afterEach(() => {
      dropEdit('m', 'view:v1');
      resetViewStates();
    });

    it('persists and restores ICodeEditorViewState across tab switches for clean and dirty files', async () => {
      useTerms.setState({ machines: { m: { terminals: {}, layout: layoutWith('v1', 'v2') } } });
      const viewState = {
        cursorState: [{ inSelectionMode: true, selectionStart: { lineNumber: 12, column: 3 }, position: { lineNumber: 12, column: 8 } }],
        viewState: {
          scrollTop: 340,
          scrollTopWithoutViewZones: 340,
          firstPosition: { lineNumber: 10, column: 1 },
          firstPositionDeltaTop: 0,
        },
        contributionsState: {},
      };
      await render('/home/u/notes.txt');
      editor.savedState = viewState;

      // Switch away to another tab (pane unmounts, stays in layout).
      await act(async () => root.unmount());
      expect(keptViewState('m', 'view:v1', '/home/u/notes.txt')).toEqual(viewState);

      // Switch back: view state is restored once ready.
      root = createRoot(host);
      await render('/home/u/notes.txt');
      expect(editor.restoredStates).toEqual([viewState]);
      expect(keptViewState('m', 'view:v1', '/home/u/notes.txt')).toBeUndefined();

      // Dirty file also preserves view state alongside kept unsaved text.
      const dirtyViewState = {
        ...viewState,
        viewState: { ...viewState.viewState, scrollTop: 620, scrollTopWithoutViewZones: 620 },
      };
      await act(async () => editor.model!.setValue('unsaved edit'));
      editor.savedState = dirtyViewState;
      await act(async () => root.unmount());
      expect(keptViewState('m', 'view:v1', '/home/u/notes.txt')).toEqual(dirtyViewState);

      root = createRoot(host);
      await render('/home/u/notes.txt');
      expect(editor.model?.getValue()).toBe('unsaved edit');
      expect(editor.restoredStates).toEqual([viewState, dirtyViewState]);
    });

    it('cleans up view state when the tab or pane closes', async () => {
      useTerms.setState({ machines: { m: { terminals: {}, layout: layoutWith('v1', 'v2') } } });
      const viewState = { cursorState: [], viewState: { scrollTop: 150 }, contributionsState: {} };
      await render('/home/u/notes.txt');
      editor.savedState = viewState;

      // Unmount while still in layout -> kept.
      await act(async () => root.unmount());
      expect(keptViewState('m', 'view:v1', '/home/u/notes.txt')).toEqual(viewState);

      // Closing the inactive tab/pane removes it from layout -> view state is cleaned up.
      useTerms.setState({ machines: { m: { terminals: {}, layout: layoutWith('v2') } } });
      expect(keptViewState('m', 'view:v1', '/home/u/notes.txt')).toBeUndefined();

      // Closing while mounted does not save view state.
      root = createRoot(host);
      await render('/home/u/notes.txt');
      editor.savedState = viewState;
      useTerms.setState({ machines: { m: { terminals: {}, layout: layoutWith('v2') } } });
      await act(async () => root.unmount());
      expect(keptViewState('m', 'view:v1', '/home/u/notes.txt')).toBeUndefined();
    });

    it('does not restore a previous file’s view state when a preview pane opens another file', async () => {
      useTerms.setState({ machines: { m: { terminals: {}, layout: layoutWith('v1') } } });
      const viewState = { cursorState: [], viewState: { scrollTop: 220 }, contributionsState: {} };
      await render('/home/u/notes.txt');
      editor.savedState = viewState;
      await act(async () => root.unmount());
      expect(keptViewState('m', 'view:v1', '/home/u/notes.txt')).toEqual(viewState);

      root = createRoot(host);
      await render('/home/u/other.txt');
      expect(editor.restoredStates).toEqual([]);
      expect(keptViewState('m', 'view:v1', '/home/u/notes.txt')).toBeUndefined();
    });

    it('restores view state when a mounted TextEditor changes path while status remains ready', async () => {
      useTerms.setState({ machines: { m: { terminals: {}, layout: layoutWith('v1') } } });
      await render('/home/u/notes.txt');
      const otherState = { cursorState: [], viewState: { scrollTop: 410 }, contributionsState: {} };
      keepViewState('m', 'view:v1', '/home/u/other.txt', otherState as unknown as Parameters<typeof keepViewState>[3]);

      // Same mounted root switches directly to /home/u/other.txt while status.kind was already 'ready'.
      await render('/home/u/other.txt');
      expect(editor.restoredStates).toEqual([otherState]);
    });
  });

  it('forwards focus on the editor root into Monaco so escaping back to the pane works', async () => {
    await render();
    focusSpy.mockClear();
    const rootEl = host.querySelector<HTMLElement>('.files-editor')!;
    await act(async () => {
      rootEl.focus();
    });
    expect(focusSpy).toHaveBeenCalledTimes(1);
  });

  it('selects and highlights target line ranges when endLine is provided', async () => {
    const lines = Array.from({ length: 25 }, (_, i) => `line ${i + 1}`).join('\n');
    file = { text: lines, size: lines.length, mtime: 7000 };
    await act(async () =>
      root.render(
        createElement(EditorPane, {
          m: 'm',
          pane: 'view:v1',
          view: { id: 'v1', plugin: 'files', kind: 'editor', path: '/home/u/mvtrack.yaml', line: 17, col: 1, endLine: 20, reveal: 1 },
          focused: true,
        }),
      ),
    );
    await flush();
    await flush();
    expect(editor.positions).toEqual([{ lineNumber: 17, column: 1 }]);
    expect(editor.selections).toEqual([{ startLineNumber: 17, startColumn: 1, endLineNumber: 20, endColumn: 8 }]);
    expect(editor.revealedRanges).toEqual([{ startLineNumber: 17, startColumn: 1, endLineNumber: 20, endColumn: 8 }]);
    expect(editor.decorations).toMatchObject([{ range: { start: 17, end: 20 }, options: { className: 'files-target-range' } }]);
  });

  describe('Markdown preview view', () => {
    it('opens .md, .mdx and .markdown files in Preview mode by default without creating Monaco until toggled', async () => {
      const { createEditor } = await import('../plugins/monaco');
      vi.mocked(createEditor).mockClear();
      const md = '# Hello Preview\n\n| A | B |\n| - | - |\n| 1 | 2 |\n\n- [x] shipped\n\n<script>alert(1)</script>';
      file = { text: md, size: md.length, mtime: 7000 };
      await render('/home/u/README.md');
      await vi.waitFor(() => expect(host.querySelector('.files-md-preview h1')?.textContent).toBe('Hello Preview'), { timeout: 5000 });
      expect(host.querySelector('.files-md-preview table td')?.textContent).toBe('1');
      expect(host.querySelector('.files-md-preview script')).toBeNull();
      // Preview-first did not initialize Monaco.
      expect(createEditor).not.toHaveBeenCalled();
      expect(button(t('files.markdown.previewShort'))?.getAttribute('aria-checked')).toBe('true');

      // Switch to Split mode: creates Monaco and updates the live preview on edit.
      await act(async () => button(t('files.markdown.splitShort'))!.click());
      await flush();
      await flush();
      expect(createEditor).toHaveBeenCalledTimes(1);
      expect(host.querySelector('.files-editor-body.split')).not.toBeNull();
      expect(host.querySelector('.files-md-preview')).not.toBeNull();

      await act(async () => editor.model!.setValue('# Live Updated\n\nBody text'));
      await flush();
      await vi.waitFor(() => expect(host.querySelector('.files-md-preview h1')?.textContent).toBe('Live Updated'), { timeout: 5000 });

      // Switch to Source mode: hides preview.
      await act(async () => button(t('files.markdown.sourceShort'))!.click());
      await flush();
      expect(host.querySelector('.files-md-preview')).toBeNull();

      // Switch back to Preview mode: keeps live unsaved edit without re-creating Monaco.
      await act(async () => button(t('files.markdown.previewShort'))!.click());
      await flush();
      await vi.waitFor(() => expect(host.querySelector('.files-md-preview h1')?.textContent).toBe('Live Updated'), { timeout: 5000 });
      expect(createEditor).toHaveBeenCalledTimes(1);
    });

    it('takes Cmd+Shift+V on macOS and Ctrl+Shift+V elsewhere as the preview key', () => {
      const v = { key: 'V', metaKey: false, ctrlKey: false, altKey: false, shiftKey: true };
      expect(isPreviewChord({ ...v, metaKey: true }, true)).toBe(true);
      expect(isPreviewChord({ ...v, ctrlKey: true }, true)).toBe(false);
      expect(isPreviewChord({ ...v, ctrlKey: true }, false)).toBe(true);
      expect(isPreviewChord({ ...v, metaKey: true, shiftKey: false, key: 'v' }, true)).toBe(false);
      expect(isPreviewChord({ ...v, metaKey: true, altKey: true }, true)).toBe(false);
    });

    it('turns the preview on and off with Cmd+Shift+V (Ctrl+Shift+V off macOS), back to the source as it was shown', async () => {
      const md = '# Toggle\n\nBody';
      file = { text: md, size: md.length, mtime: 7000 };
      await render('/home/u/TOGGLE.md');
      await vi.waitFor(() => expect(host.querySelector('.files-md-preview h1')?.textContent).toBe('Toggle'), { timeout: 5000 });
      const mac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
      const mode = () =>
        ['preview', 'split', 'source'].find((m) => button(t(`files.markdown.${m}Short` as never))?.getAttribute('aria-checked') === 'true');
      const root = host.querySelector<HTMLElement>('.files-editor')!;
      const key = (init: KeyboardEventInit = {}) => {
        const ev = new KeyboardEvent('keydown', {
          key: 'V',
          shiftKey: true,
          bubbles: true,
          cancelable: true,
          ...(mac ? { metaKey: true } : { ctrlKey: true }),
          ...init,
        });
        root.dispatchEvent(ev);
        return ev;
      };
      expect(tooltipText(button(t('files.markdown.previewShort'))!)).toContain(keyLabel(PREVIEW_KEY));
      // From the preview, outside Monaco: the source, never shown before.
      await act(async () => void expect(key().defaultPrevented).toBe(true));
      await flush();
      await flush();
      expect(mode()).toBe('source');
      // In Monaco, which takes it before the pane: the preview again.
      await act(async () => editor.press!(2048 | 1024 | 52));
      await flush();
      expect(mode()).toBe('preview');
      // Back to split when split was shown last; a held key or another chord does nothing.
      await act(async () => button(t('files.markdown.splitShort'))!.click());
      await act(async () => editor.press!(2048 | 1024 | 52));
      await flush();
      expect(mode()).toBe('preview');
      await act(async () => void key({ repeat: true }));
      await act(async () => void expect(key({ altKey: true }).defaultPrevented).toBe(false));
      expect(mode()).toBe('preview');
      await act(async () => void key());
      await flush();
      expect(mode()).toBe('split');
    });

    it('hides HTML comments, renders safe HTML and relative <img>, and strips XSS in File Preview', async () => {
      const md = [
        '<!-- single-line note -->',
        '<!--',
        'multi-line',
        '',
        'comment',
        '-->',
        '# Safe Preview',
        '',
        '<details open><summary>Summary</summary>',
        '',
        'Press <kbd>Cmd</kbd>+<kbd>S</kbd>',
        '',
        '</details>',
        '',
        '<img src="./diagram.png" alt="Diagram" width="200" onerror="alert(1)">',
        '',
        '<script>alert(1)</script>',
        '<style>body{display:none}</style>',
        '<iframe src="javascript:alert(1)"></iframe>',
      ].join('\n');
      file = { text: md, size: md.length, mtime: 7000 };
      await render('/home/u/docs/README.md');
      await vi.waitFor(() => expect(host.querySelector('.files-md-preview h1')?.textContent).toBe('Safe Preview'), { timeout: 5000 });
      const preview = host.querySelector('.files-md-preview')!;
      expect(preview.querySelector('.markdown')?.classList.contains('markdown-document')).toBe(true);
      expect(preview.textContent).not.toContain('single-line note');
      expect(preview.textContent).not.toContain('multi-line');
      expect(preview.querySelector('details summary')?.textContent).toBe('Summary');
      expect([...preview.querySelectorAll('kbd')].map((k) => k.textContent)).toEqual(['Cmd', 'S']);
      const img = preview.querySelector('img')!;
      // Read through the media cache (MachineImage): its object URL.
      await vi.waitFor(() => expect(img.getAttribute('src')).toMatch(/^blob:/));
      expect(img.getAttribute('width')).toBe('200');
      expect(img.getAttribute('onerror')).toBeNull();
      expect(preview.querySelector('script')).toBeNull();
      expect(preview.querySelector('style')).toBeNull();
      expect(preview.querySelector('iframe')).toBeNull();
      expect(preview.textContent).not.toContain('display:none');
    });

    it('opens .mdx files with a target line in Source mode and reveals the line range', async () => {
      const mdx = 'line 1\nline 2\n# Heading\nline 4\nline 5';
      file = { text: mdx, size: mdx.length, mtime: 7000 };
      await act(async () =>
        root.render(
          createElement(EditorPane, {
            m: 'm',
            pane: 'view:v1',
            view: { id: 'v1', plugin: 'files', kind: 'editor', path: '/home/u/doc.mdx', line: 3, col: 1, endLine: 4, reveal: 1 },
            focused: true,
          }),
        ),
      );
      await flush();
      await flush();
      expect(button(t('files.markdown.sourceShort'))?.getAttribute('aria-checked')).toBe('true');
      expect(host.querySelector('.files-md-preview')).toBeNull();
      expect(editor.selections).toEqual([{ startLineNumber: 3, startColumn: 1, endLineNumber: 4, endColumn: 7 }]);
    });

    it('live-updates Markdown Preview when the file changes on disk even before Monaco is created', async () => {
      const { createEditor } = await import('../plugins/monaco');
      vi.mocked(createEditor).mockClear();
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
      try {
        file = { text: '# Initial Title\n', size: 16, mtime: 7000 };
        await act(async () =>
          root.render(
            createElement(EditorPane, {
              m: 'm',
              pane: 'view:v1',
              view: { id: 'v1', plugin: 'files', kind: 'editor', path: '/home/u/live.markdown' },
              focused: true,
            }),
          ),
        );
        await act(async () => {
          await vi.advanceTimersByTimeAsync(0);
          await vi.advanceTimersByTimeAsync(0);
        });
        expect(host.querySelector('.files-md-preview h1')?.textContent).toBe('Initial Title');
        expect(createEditor).not.toHaveBeenCalled();

        // File updates on disk while still in Preview-only mode.
        file = { text: '# Updated From Disk\n', size: 20, mtime: 8000 };
        await act(async () => {
          await vi.advanceTimersByTimeAsync(CHECK_MS);
        });
        expect(host.querySelector('.files-md-preview h1')?.textContent).toBe('Updated From Disk');
        expect(createEditor).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    it('synchronizes scroll bidirectionally in Split mode and preserves topLine anchor across mode switches', async () => {
      const mdLines = [
        '# Section 1', // 1
        '', // 2
        'Intro paragraph.', // 3
        '', // 4
        '## Section 2', // 5
        '', // 6
        'Middle paragraph.', // 7
        '', // 8
        '## Section 3', // 9
        '', // 10
        'Closing paragraph.', // 11
      ];
      const md = mdLines.join('\n');
      file = { text: md, size: md.length, mtime: 7000 };

      let nowMs = 5000;
      const perfNow = vi.spyOn(performance, 'now').mockImplementation(() => nowMs);
      const rafCallbacks: Array<() => void> = [];
      const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
        rafCallbacks.push(() => cb(nowMs));
        return rafCallbacks.length;
      });
      const cancelRafSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});

      const stubPreviewGeometry = (el: HTMLElement) => {
        Object.defineProperty(el, 'scrollHeight', { value: 1400, configurable: true });
        Object.defineProperty(el, 'clientHeight', { value: 400, configurable: true });
        el.getBoundingClientRect = () =>
          ({ top: 0, bottom: 400, height: 400, width: 600, left: 0, right: 600, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
        for (const block of el.querySelectorAll<HTMLElement>('[data-src-line]')) {
          const line = Number(block.getAttribute('data-src-line'));
          const contentTop = (line - 1) * 100; // 100px per source line
          block.getBoundingClientRect = () =>
            ({
              top: contentTop - el.scrollTop,
              bottom: contentTop + 40 - el.scrollTop,
              height: 40,
              width: 600,
              left: 0,
              right: 600,
              x: 0,
              y: contentTop - el.scrollTop,
              toJSON: () => ({}),
            }) as DOMRect;
        }
      };

      try {
        await render('/home/u/sync.md');
        await vi.waitFor(() => expect(host.querySelector('.files-md-preview h1')?.textContent).toBe('Section 1'), { timeout: 5000 });

        // Switch to Split mode and measure preview geometry.
        await act(async () => button(t('files.markdown.splitShort'))!.click());
        await flush();
        await flush();
        const previewEl = host.querySelector<HTMLElement>('.files-md-preview')!;
        stubPreviewGeometry(previewEl);

        // Advance past initial mode-switch suppression lock window (120ms).
        nowMs += 200;

        // 1. Source -> Preview sync: scroll Monaco to line 5 (scrollTop = 4 * 20 = 80).
        await act(async () => editor.setScrollTop(80));
        expect(rafCallbacks.length).toBeGreaterThanOrEqual(1);
        await act(async () => {
          const pending = rafCallbacks.splice(0);
          pending.forEach((fn) => fn());
        });
        expect(previewEl.scrollTop).toBeCloseTo(400, 1);

        // 2. Echo suppression: preview scroll event fired immediately after does NOT bounce back to Monaco.
        await act(async () => void previewEl.dispatchEvent(new Event('scroll')));
        expect(rafCallbacks).toHaveLength(0);
        expect(editor.scrollTop).toBe(80);

        // 3. After 120ms lock expires, Preview -> Source sync drives Monaco smoothly to line 9 (top = 800 -> editor scrollTop = 160).
        nowMs += 200;
        previewEl.scrollTop = 800;
        await act(async () => void previewEl.dispatchEvent(new Event('scroll')));
        expect(rafCallbacks.length).toBeGreaterThanOrEqual(1);
        await act(async () => {
          const pending = rafCallbacks.splice(0);
          pending.forEach((fn) => fn());
        });
        expect(editor.scrollTop).toBeCloseTo(160, 1);

        // 4. Mode switch Split -> Preview -> Source preserves topLine anchor (line 9).
        nowMs += 200;
        await act(async () => button(t('files.markdown.previewShort'))!.click());
        await flush();
        const previewOnly = host.querySelector<HTMLElement>('.files-md-preview')!;
        stubPreviewGeometry(previewOnly);
        // Simulate scrolling in Preview-only mode to line 5 (scrollTop = 400).
        nowMs += 200;
        previewOnly.scrollTop = 400;
        await act(async () => void previewOnly.dispatchEvent(new Event('scroll')));

        // Switch Preview -> Source: Monaco aligns immediately to line 5 (scrollTop = 80).
        await act(async () => button(t('files.markdown.sourceShort'))!.click());
        await flush();
        expect(editor.scrollTop).toBeCloseTo(80, 1);

        // Unmount flushes Markdown state to Tier 2 so reopening in a new pane restores mode & topLine.
        await act(async () => root.unmount());
        expect(docViewState.getTier2('m', '/home/u/sync.md', markdownDocView)).toMatchObject({
          mode: 'source',
          topLine: 5,
        });
      } finally {
        perfNow.mockRestore();
        rafSpy.mockRestore();
        cancelRafSpy.mockRestore();
      }
    });

    it('restores code scroll and cursor from Tier 2 after pane close and reopen in a new pane', async () => {
      const lines = Array.from({ length: 40 }, (_, i) => `const line_${i + 1} = ${i + 1};`).join('\n');
      file = { text: lines, size: lines.length, mtime: 7000 };
      await render('/home/u/tier2.ts');

      // Simulate scrolling and moving cursor in pane v1, then closing pane v1.
      editor.savedState = {
        cursorState: [{ inSelectionMode: false, selectionStart: { lineNumber: 22, column: 6 }, position: { lineNumber: 22, column: 6 } }],
        viewState: { scrollTop: 420, scrollLeft: 18 },
        contributionsState: {},
      };
      await act(async () => root.unmount());
      expect(docViewState.getTier2('m', '/home/u/tier2.ts', codeDocView)).toEqual({
        kind: 'code',
        scrollTop: 420,
        scrollLeft: 18,
        line: 22,
        col: 6,
      });

      // Reopen the same file in a DIFFERENT pane id (`view:v2`): Tier 1 misses, Tier 2 restores scroll & cursor!
      editor.savedState = undefined;
      editor.restoredStates = [];
      editor.positions = [];
      editor.scrollTop = 0;
      editor.scrollLeft = 0;
      root = createRoot(host);
      await act(async () =>
        root.render(
          createElement(EditorPane, {
            m: 'm',
            pane: 'view:v2',
            view: { id: 'v2', plugin: 'files', kind: 'editor', path: '/home/u/tier2.ts' },
            focused: true,
          }),
        ),
      );
      await flush();
      await flush();

      expect(editor.scrollTop).toBe(420);
      expect(editor.scrollLeft).toBe(18);
      expect(editor.positions).toEqual([{ lineNumber: 22, column: 6 }]);
    });
  });

  describe('remote file performance & tab-switch caching', () => {
    it('revalidates stale cache silently in the background on tab switch without flashing "Loading…"', async () => {
      const { putCachedFile } = await import('../plugins/files/fileCache');
      const { REVALIDATE_MS } = await import('../lib/files');
      file = { text: 'v2 from disk', size: 12, mtime: 9000 };
      // Seed cache with an older (stale) version verified > REVALIDATE_MS ago.
      putCachedFile('m', '/home/u/stale.txt', 'v1 cached', { size: 9, mtime: 7000, bom: false }, Date.now() - REVALIDATE_MS - 500);
      await act(async () =>
        root.render(
          createElement(EditorPane, {
            m: 'm',
            pane: 'view:v1',
            view: { id: 'v1', plugin: 'files', kind: 'editor', path: '/home/u/stale.txt' },
            focused: true,
          }),
        ),
      );
      // Immediately hydrated without flashing "Loading…".
      expect(host.textContent).not.toContain(t('files.loading'));
      await flush();
      await flush();
      // Background stat detected mtime change and reloaded smoothly to v2.
      expect(statRequests).toEqual([['/home/u/stale.txt']]);
      expect(fileRequests).toHaveLength(1);
      expect(editor.model?.getValue()).toBe('v2 from disk');
      expect(host.textContent).not.toContain(t('files.loading'));
    });
    it('loads in a single GET request (no HEAD) and hydrates immediately without "Loading…" on tab switch', async () => {
      file = { text: 'cached content', size: 14, mtime: 7000 };
      await render('/home/u/remote.yaml');
      // Single GET with max_size — zero HEAD round-trips!
      expect(fileRequests).toHaveLength(1);
      expect(fileRequests[0].method).toBe('GET');
      expect(fileRequests[0].maxSize).toBe(String(MAX_SIZE));
      expect(editor.model?.getValue()).toBe('cached content');

      // Switch away (unmount) and return (remount): NO "Loading…" and NO extra /file fetch!
      fileRequests.length = 0;
      await act(async () => root.unmount());
      root = createRoot(host);
      await act(async () =>
        root.render(
          createElement(EditorPane, {
            m: 'm',
            pane: 'view:v1',
            view: { id: 'v1', plugin: 'files', kind: 'editor', path: '/home/u/remote.yaml' },
            focused: true,
          }),
        ),
      );
      // Immediately rendered without "Loading…".
      expect(host.textContent).not.toContain(t('files.loading'));
      await flush();
      await flush();
      expect(fileRequests).toHaveLength(0);
      expect(editor.model?.getValue()).toBe('cached content');
    });

    it('hydrates dirty kept files immediately on tab switch without waiting for GET /file', async () => {
      useTerms.setState({
        machines: {
          m: {
            terminals: {},
            layout: {
              workspaces: [
                { id: 'w', tabs: [{ root: { view: { id: 'v1', plugin: 'files', kind: 'editor' } }, focused: 'view:v1' }], selected: 0 },
              ],
              selected: 0,
            } as unknown as Layout,
          },
        },
      });
      await render('/home/u/dirty.txt');
      await act(async () => editor.model!.setValue('unsaved work'));
      await act(async () => root.unmount());

      // Block GET /file indefinitely — tab switch back must NOT wait on it or show "Loading…".
      fileRequests.length = 0;
      hold = new Promise(() => {});
      root = createRoot(host);
      await act(async () =>
        root.render(
          createElement(EditorPane, {
            m: 'm',
            pane: 'view:v1',
            view: { id: 'v1', plugin: 'files', kind: 'editor', path: '/home/u/dirty.txt' },
            focused: true,
          }),
        ),
      );
      expect(host.textContent).not.toContain(t('files.loading'));
      await flush();
      await flush();
      expect(fileRequests).toHaveLength(0);
      expect(editor.model?.getValue()).toBe('unsaved work');
      dropEdit('m', 'view:v1');
    });

    it('pauses disk polling while a kept pane is hidden (shown=false)', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
      try {
        await act(async () =>
          root.render(
            createElement(EditorPane, {
              m: 'm',
              pane: 'view:v1',
              view: { id: 'v1', plugin: 'files', kind: 'editor', path: '/home/u/bg.txt' },
              focused: false,
              shown: false,
            }),
          ),
        );
        await act(async () => {
          await vi.advanceTimersByTimeAsync(CHECK_MS * 3);
        });
        expect(statRequests).toHaveLength(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it('shows a folder notice with Show in Explorer when /file reports a directory', async () => {
      fileStatus = 400;
      fileErrorCode = 'is_dir';
      await render('/home/u/configs');
      expect(host.textContent).toContain(t('files.isDir', { name: 'configs' }));
      expect(button(t('files.reveal'))).toBeDefined();
    });

    it('switches a mounted preview pane from file A to delayed cold-loaded file B without showing A’s content', async () => {
      const { createEditor } = await import('../plugins/monaco');
      file = { text: 'content of A', size: 12, mtime: 7000 };
      await render('/home/u/a.ts');
      expect(editor.model?.getValue()).toBe('content of A');

      // Switch the same mounted pane to cold-loaded file B whose remote fetch is slow.
      vi.mocked(createEditor).mockClear();
      file = { text: 'content of B', size: 12, mtime: 8000 };
      let release = () => {};
      hold = new Promise<void>((r) => (release = r));
      await act(async () =>
        root.render(
          createElement(EditorPane, {
            m: 'm',
            pane: 'view:v1',
            view: { id: 'v1', plugin: 'files', kind: 'editor', path: '/home/u/b.ts', preview: true },
            focused: true,
          }),
        ),
      );
      await flush();
      // Monaco must NOT mount with A's stale text while B is still loading.
      expect(createEditor).not.toHaveBeenCalled();
      expect(host.textContent).toContain(t('files.loading'));

      // Once B finishes loading, Monaco mounts with B's text (never A's).
      hold = undefined;
      release();
      await flush();
      await flush();
      expect(createEditor).toHaveBeenCalledTimes(1);
      expect(editor.model?.getValue()).toBe('content of B');
    });

    it('switches a mounted preview pane from .ts to .md in Preview mode without mounting Monaco', async () => {
      const { createEditor } = await import('../plugins/monaco');
      file = { text: 'const x = 1;\n', size: 13, mtime: 7000 };
      await render('/home/u/app.ts');
      expect(editor.model?.getValue()).toBe('const x = 1;\n');

      vi.mocked(createEditor).mockClear();
      file = { text: '# Switched Markdown\n', size: 20, mtime: 8000 };
      await render('/home/u/doc.md');
      await vi.waitFor(() => expect(host.querySelector('.files-md-preview h1')?.textContent).toBe('Switched Markdown'), { timeout: 5000 });
      expect(createEditor).not.toHaveBeenCalled();
      expect(button(t('files.markdown.previewShort'))?.getAttribute('aria-checked')).toBe('true');
    });

    it('mounts Monaco when reloading after an initial read error (both text and missing file)', async () => {
      const { createEditor } = await import('../plugins/monaco');
      vi.mocked(createEditor).mockClear();
      fileStatus = 500;
      await render('/home/u/flaky.ts');
      expect(host.querySelector('.files-editor-note[data-note="error"]')).not.toBeNull();
      expect(createEditor).not.toHaveBeenCalled();

      // Reload succeeds with text: Monaco mounts and displays it.
      fileStatus = undefined;
      file = { text: 'recovered text', size: 14, mtime: 9000 };
      await act(async () => button(t('files.revert'))!.click());
      await flush();
      await flush();
      expect(createEditor).toHaveBeenCalledTimes(1);
      expect(editor.model?.getValue()).toBe('recovered text');

      // Reload after initial error into a missing (404) file opens an empty editable buffer.
      vi.mocked(createEditor).mockClear();
      fileStatus = 500;
      await render('/home/u/missing-after-err.ts');
      expect(createEditor).not.toHaveBeenCalled();
      fileStatus = undefined;
      file = undefined;
      await act(async () => button(t('files.revert'))!.click());
      await flush();
      await flush();
      expect(createEditor).toHaveBeenCalledTimes(1);
      expect(editor.model?.getValue()).toBe('');
    });

    it('pauses audio/video playback when a media pane is hidden (shown=false)', async () => {
      const pauseSpy = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
      try {
        await act(async () =>
          root.render(
            createElement(EditorPane, {
              m: 'm',
              pane: 'view:v1',
              view: { id: 'v1', plugin: 'files', kind: 'editor', path: '/home/u/track.mp3' },
              focused: true,
              shown: true,
            }),
          ),
        );
        expect(host.querySelector('audio')).not.toBeNull();
        pauseSpy.mockClear();
        await act(async () =>
          root.render(
            createElement(EditorPane, {
              m: 'm',
              pane: 'view:v1',
              view: { id: 'v1', plugin: 'files', kind: 'editor', path: '/home/u/track.mp3' },
              focused: false,
              shown: false,
            }),
          ),
        );
        expect(pauseSpy).toHaveBeenCalled();
      } finally {
        pauseSpy.mockRestore();
      }
    });
  });

  describe('unsaved Markdown restore, Monaco creation race, and save/reload guards', () => {
    const layoutWithV1 = (): Layout =>
      ({
        workspaces: [
          { id: 'w', tabs: [{ root: { view: { id: 'v1', plugin: 'files', kind: 'editor' } }, focused: 'view:v1' }], selected: 0 },
        ],
        selected: 0,
      }) as unknown as Layout;

    afterEach(() => {
      dropEdit('m', 'view:v1');
      resetViewStates();
    });

    it('restores unsaved Markdown edits in Source mode so Save works, and disposes pendingKept on Revert', async () => {
      useTerms.setState({ machines: { m: { terminals: {}, layout: layoutWithV1() } } });
      file = { text: '# Original\n', size: 11, mtime: 7000 };
      await render('/home/u/doc.md');
      // Switch to Source, edit, then switch back to Preview before unmounting.
      await act(async () => button(t('files.markdown.sourceShort'))!.click());
      await flush();
      await flush();
      await act(async () => editor.model!.setValue('# Edited\n'));
      await act(async () => button(t('files.markdown.previewShort'))!.click());
      await flush();

      // Unmount (tab switch away) and remount: unsaved edit prioritizes Source over saved 'preview'.
      await act(async () => root.unmount());
      root = createRoot(host);
      await render('/home/u/doc.md');
      expect(button(t('files.markdown.sourceShort'))?.getAttribute('aria-checked')).toBe('true');
      expect(editor.model?.getValue()).toBe('# Edited\n');
      expect(host.querySelector('.files-dirty')).not.toBeNull();
      // Save button works and writes the edited content.
      await act(async () => button(t('files.save'))!.click());
      await flush();
      expect(file?.text).toBe('# Edited\n');
      expect(host.querySelector('.files-dirty')).toBeNull();

      // Now edit again, unmount, and hold createEditor while remounting so pendingKept is still pending;
      // clicking Revert must dispose pendingKept so discarded edits never resurrect when Monaco loads.
      await act(async () => editor.model!.setValue('# Discarded\n'));
      await act(async () => root.unmount());
      const { createEditor } = await import('../plugins/monaco');
      const spy = vi.mocked(createEditor);
      const orig = spy.getMockImplementation()!;
      let releaseEditor!: () => void;
      const editorGate = new Promise<void>((r) => (releaseEditor = r));
      spy.mockImplementationOnce(async (el, o) => {
        await editorGate;
        return orig(el, o);
      });

      root = createRoot(host);
      await act(async () =>
        root.render(
          createElement(EditorPane, {
            m: 'm',
            pane: 'view:v1',
            view: { id: 'v1', plugin: 'files', kind: 'editor', path: '/home/u/doc.md' },
            focused: true,
          }),
        ),
      );
      await flush();
      // Click Revert before Monaco finishes mounting.
      await act(async () => button(t('files.revert'))!.click());
      await flush();
      releaseEditor();
      await flush();
      await flush();
      expect(editor.model?.getValue()).toBe('# Edited\n');
      expect(host.querySelector('.files-dirty')).toBeNull();
      // Switching modes never resurrects the discarded edit.
      await act(async () => button(t('files.markdown.previewShort'))!.click());
      await act(async () => button(t('files.markdown.sourceShort'))!.click());
      await flush();
      expect(editor.model?.getValue()).toBe('# Edited\n');
    });

    it('does not create duplicate Monaco editors when showEditor toggles while createEditor is still pending', async () => {
      const { createEditor } = await import('../plugins/monaco');
      const spy = vi.mocked(createEditor);
      const orig = spy.getMockImplementation()!;
      spy.mockClear();
      let releaseEditor!: () => void;
      const editorGate = new Promise<void>((r) => (releaseEditor = r));
      spy.mockImplementationOnce(async (el, o) => {
        await editorGate;
        return orig(el, o);
      });

      file = { text: '# Race\n', size: 7, mtime: 7000 };
      await render('/home/u/race.md');
      expect(spy).not.toHaveBeenCalled();

      // Toggle source -> preview -> source while the first createEditor is still in flight.
      await act(async () => button(t('files.markdown.sourceShort'))!.click());
      await flush();
      expect(spy).toHaveBeenCalledTimes(1);
      await act(async () => button(t('files.markdown.previewShort'))!.click());
      await act(async () => button(t('files.markdown.sourceShort'))!.click());
      await flush();
      expect(spy).toHaveBeenCalledTimes(1);

      releaseEditor();
      await flush();
      await flush();
      expect(spy).toHaveBeenCalledTimes(1);
      expect(editor.model?.getValue()).toBe('# Race\n');
    });

    it('protects edits started while a background reload from Preview mode is in flight', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
      try {
        file = { text: '# Initial\n', size: 10, mtime: 7000 };
        await act(async () =>
          root.render(
            createElement(EditorPane, {
              m: 'm',
              pane: 'view:v1',
              view: { id: 'v1', plugin: 'files', kind: 'editor', path: '/home/u/bg.md' },
              focused: true,
            }),
          ),
        );
        await act(async () => {
          await vi.advanceTimersByTimeAsync(0);
          await vi.advanceTimersByTimeAsync(0);
        });

        // Disk changes while still in Preview mode (ed.current is undefined); hold loadText.
        file = { text: '# From Disk\n', size: 12, mtime: 8000 };
        let releaseLoad!: () => void;
        hold = new Promise<void>((r) => (releaseLoad = r));
        await act(async () => {
          await vi.advanceTimersByTimeAsync(CHECK_MS);
        });

        // User switches to Source and edits before the background loadText finishes.
        await act(async () => button(t('files.markdown.sourceShort'))!.click());
        await act(async () => {
          await vi.advanceTimersByTimeAsync(0);
          await vi.advanceTimersByTimeAsync(0);
        });
        await act(async () => editor.model!.setValue('# My Unsaved Edit\n'));

        hold = undefined;
        releaseLoad();
        await act(async () => {
          await vi.advanceTimersByTimeAsync(0);
        });

        // Background reload must NOT overwrite the user's edit and must surface the conflict bar.
        expect(editor.model?.getValue()).toBe('# My Unsaved Edit\n');
        expect(host.querySelector('[data-notice="conflict"]')?.textContent).toContain(t('files.conflict.changed', { name: 'bg.md' }));
      } finally {
        hold = undefined;
        vi.useRealTimers();
      }
    });

    it('guards save() against concurrent double Cmd+S writes and stale completions after path switch', async () => {
      file = { text: 'hello', size: 5, mtime: 7000 };
      await render('/home/u/slow.txt');
      await act(async () => editor.model!.setValue('first save'));

      // Hold the first write and fire save twice back-to-back: only one write goes out, no false 409.
      let releaseWrite!: () => void;
      holdWrite = new Promise<void>((r) => (releaseWrite = r));
      await act(async () => {
        editor.save!();
        editor.save!();
      });
      expect(writes).toHaveLength(1);
      holdWrite = undefined;
      releaseWrite();
      await flush();
      expect(host.querySelector('[data-notice="conflict"]')).toBeNull();
      expect(host.querySelector('.files-dirty')).toBeNull();
      expect(file?.text).toBe('first save');

      // Start another slow save, then switch the mounted pane to another file before it settles.
      await act(async () => editor.model!.setValue('stale write'));
      let releaseStale!: () => void;
      holdWrite = new Promise<void>((r) => (releaseStale = r));
      await act(async () => {
        editor.save!();
      });
      file = { text: 'other file', size: 10, mtime: 9000 };
      await render('/home/u/other.txt');
      expect(editor.model?.getValue()).toBe('other file');

      // Release the old write: must not overwrite /home/u/other.txt's state or show conflict.
      holdWrite = undefined;
      releaseStale();
      await flush();
      expect(editor.model?.getValue()).toBe('other file');
      expect(host.querySelector('[data-notice="conflict"]')).toBeNull();
      expect(host.querySelector('.files-dirty')).toBeNull();
    });

    it('does not steal DOM focus from an outside element when Monaco finishes lazy-loading, while focusing when focus is unassigned or inside the pane', async () => {
      const { createEditor } = await import('../plugins/monaco');
      const spy = vi.mocked(createEditor);
      const orig = spy.getMockImplementation()!;

      const outsideTree = document.createElement('div');
      outsideTree.setAttribute('role', 'tree');
      outsideTree.tabIndex = 0;
      document.body.appendChild(outsideTree);
      try {
        // 1. Focus held by an outside element (e.g. File Explorer tree after quickLook):
        //    async Monaco mount must NOT steal focus.
        let releaseFirst!: () => void;
        const firstGate = new Promise<void>((r) => (releaseFirst = r));
        spy.mockImplementationOnce(async (el, o) => {
          await firstGate;
          return orig(el, o);
        });
        outsideTree.focus();
        expect(document.activeElement).toBe(outsideTree);
        focusSpy.mockClear();

        file = { text: 'preview text\n', size: 13, mtime: 7000 };
        await act(async () =>
          root.render(
            createElement(EditorPane, {
              m: 'm',
              pane: 'view:v1',
              view: { id: 'v1', plugin: 'files', kind: 'editor', path: '/home/u/preview.txt', preview: true },
              focused: true,
            }),
          ),
        );
        await flush();
        releaseFirst();
        await flush();
        await flush();
        expect(focusSpy).not.toHaveBeenCalled();
        expect(document.activeElement).toBe(outsideTree);

        // 2. Focus on document.body (unassigned): async Monaco mount focuses cleanly.
        outsideTree.blur();
        expect(document.activeElement).toBe(document.body);
        focusSpy.mockClear();
        file = { text: 'body text\n', size: 10, mtime: 8000 };
        await act(async () =>
          root.render(
            createElement(EditorPane, {
              m: 'm',
              pane: 'view:v2',
              view: { id: 'v2', plugin: 'files', kind: 'editor', path: '/home/u/body.txt' },
              focused: true,
            }),
          ),
        );
        await flush();
        await flush();
        expect(focusSpy).toHaveBeenCalledTimes(1);

        // 3. Focus inside the editor pane root (.files-editor): async Monaco mount focuses cleanly.
        let releaseInside!: () => void;
        const insideGate = new Promise<void>((r) => (releaseInside = r));
        spy.mockImplementationOnce(async (el, o) => {
          await insideGate;
          return orig(el, o);
        });
        focusSpy.mockClear();
        file = { text: 'inside text\n', size: 12, mtime: 9000 };
        await act(async () =>
          root.render(
            createElement(EditorPane, {
              m: 'm',
              pane: 'view:v3',
              view: { id: 'v3', plugin: 'files', kind: 'editor', path: '/home/u/inside.txt' },
              focused: true,
            }),
          ),
        );
        await flush();
        const paneRoot = host.querySelector<HTMLElement>('.files-editor')!;
        paneRoot.focus();
        expect(document.activeElement).toBe(paneRoot);
        releaseInside();
        await flush();
        await flush();
        expect(focusSpy).toHaveBeenCalledTimes(1);
      } finally {
        outsideTree.remove();
      }
    });
  });
});

describe('eolOf', () => {
  it('gives the line end Monaco makes a model’s', () => {
    expect(eolOf('one line')).toBeUndefined();
    expect(eolOf('a\nb\n')).toBe('\n');
    expect(eolOf('a\r\nb\r\n')).toBe('\r\n');
    expect(eolOf('a\r\nb\n')).toBe('\n');
    expect(eolOf('a\r\nb\r\nc\n')).toBe('\r\n');
    expect(eolOf('a\rb\r')).toBe('\r\n');
  });
});

describe('loadText & EditorPane fetch abort on rapid file switching', () => {
  it('passes AbortSignal to fetch and aborts stale in-flight cold loads when switching files rapidly', async () => {
    const seen: Array<{ path: string; signal?: AbortSignal }> = [];
    const resolvers = new Map<string, () => void>();
    vi.stubGlobal('fetch', (input: string, init?: RequestInit) => {
      const url = new URL(input, 'http://x');
      const path = url.searchParams.get('path') ?? '';
      seen.push({ path, signal: init?.signal ?? undefined });
      return new Promise<Response>((resolve, reject) => {
        const onAbort = () => reject(new DOMException('Aborted', 'AbortError'));
        if (init?.signal?.aborted) return onAbort();
        init?.signal?.addEventListener('abort', onAbort, { once: true });
        resolvers.set(path, () => {
          init?.signal?.removeEventListener('abort', onAbort);
          resolve(new Response(`content of ${path}\n`, { status: 200, headers: { ETag: 'W/"10-100"' } }));
        });
      });
    });

    // 1. Direct loadText respects caller AbortSignal.
    const directAc = new AbortController();
    const directP = loadText('m', '/direct.txt', directAc.signal);
    directAc.abort();
    await expect(directP).rejects.toThrow(/Aborted/);

    // 2. Rapidly switching EditorPane from /big1.txt to /big2.txt aborts /big1.txt's fetch cleanly.
    const host2 = document.createElement('div');
    document.body.append(host2);
    const root2 = createRoot(host2);
    try {
      await act(async () =>
        root2.render(
          createElement(EditorPane, {
            m: 'm',
            pane: 'view:switch',
            view: { id: 'switch', plugin: 'files', kind: 'editor', path: '/big1.txt' },
            focused: true,
          }),
        ),
      );
      await act(settle);
      const firstReq = seen.find((s) => s.path === '/big1.txt');
      expect(firstReq?.signal).toBeDefined();
      expect(firstReq?.signal?.aborted).toBe(false);

      // Switch to /big2.txt before /big1.txt resolves.
      await act(async () =>
        root2.render(
          createElement(EditorPane, {
            m: 'm',
            pane: 'view:switch',
            view: { id: 'switch', plugin: 'files', kind: 'editor', path: '/big2.txt' },
            focused: true,
          }),
        ),
      );
      await act(settle);
      expect(firstReq?.signal?.aborted).toBe(true);

      const secondReq = seen.find((s) => s.path === '/big2.txt');
      expect(secondReq?.signal?.aborted).toBe(false);
      resolvers.get('/big2.txt')?.();
      await act(settle);
      await act(settle);
      expect(editor.model?.getValue()).toBe('content of /big2.txt\n');
    } finally {
      await act(async () => root2.unmount());
      host2.remove();
      resetViewStates();
    }
  });
});
