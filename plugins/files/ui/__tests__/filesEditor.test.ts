// @vitest-environment jsdom
//
// The file explorer's editor pane (plugins/files/EditorPane.tsx) with
// Monaco replaced: it loads a file with the version in its ETag, saves with
// that version, and on a conflict offers to load the file again or to
// overwrite it; files that are not text are offered for download; media
// show as in Quick Look; a preview is kept by its first edit; the gutter
// marks lines that differ from the quick diff provider's text.

import { saveCopy as writeCopy } from '../writeReceipt';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withTransfers } from '@test/transfers';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

const transfers = withTransfers();

vi.mock('../../../../renderer/src/lib/conn', () => ({ conn: { setTheme: () => {}, send: () => {}, connected: true } }));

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
    this.changed();
  }
  getEOL() {
    return this.eol;
  }
  pushEOL(seq: number) {
    this.eol = seq === 1 ? '\r\n' : '\n';
    this.value = this.value.replace(/\r\n|\r|\n/g, this.eol);
    this.edits++;
    this.changed();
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
    this.changed();
    return null;
  }
  private changed() {
    this.version++;
    this.listeners.forEach((listener) => listener());
  }
}

type FakeDecoration = { range: { start: number; end: number }; options: { linesDecorationsClassName: string } };

const focusSpy = vi.fn();
const fakeEditor = () => ({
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
  onDidChangeCursorSelection() {
    return { dispose() {} };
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
    this._decorationSets.add(entry);
    return {
      clear: () => {
        this._decorationSets.delete(entry);
      },
    };
  },
});
let editor: ReturnType<typeof fakeEditor>;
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
vi.mock('../../../../renderer/src/editor/monaco', () => ({
  setLanguage: vi.fn(),
  createEditor: vi.fn(async (_el: HTMLElement, o: { readOnly?: boolean }) => {
    // With `separate`, each editor is its own (as in Monaco): own model and key listener.
    const e = separate ? fakeEditor() : editor;
    e.readOnly = o.readOnly;
    return { monaco, editor: e };
  }),
}));

// The desktop app's links and machines' images in rendered Markdown.
import '../../../../renderer/src/app/desktopHosts';
import { useStore } from '../../../../renderer/src/state/store';
import { terms, useTerms } from '../../../../renderer/src/state/terms';
import type { MachineState } from '@host/machine';
import * as L from '@host/layout';
import { mdpreviewPlugin } from '../../../mdpreview/ui';
import { preview as markdownPreview } from '../../../mdpreview/ui/preview';
import { definePlugins } from '../../../../renderer/src/plugin-host/registry';
import { stubPlugin, withPlugins } from '@test/plugins';
import { DATABASES_PLUGIN, DATABASES_VIEW, SQLITE_SOURCE } from '../../../databases/ui/view';
import { isMac, keyLabel } from '@workspace/input/keys';
import { t } from '@host/i18n';
import { createEditor } from '../../../../renderer/src/editor/monaco';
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
} from '../EditorPane';
import { docViewState } from '@host/docViewState';
import { codeDocView, markdownDocView } from '../editor/viewState';
import { filesPlugin } from '../index';
import { documentGuard, unsavedPanes } from '../../../../renderer/src/state/panes';
import { moveFileCopies } from '../followMove';
import { fileCopyUri, workingCopies } from '../../../../renderer/src/editor/workingCopy';

import { registerQuickDiff } from '../quickDiff';
import { databasesServiceApi } from '../../../databases/ui/api';
import { DatabasesService } from '../../../../renderer/src/plugin-host/platform';
import { captureServiceAction } from '@host/actionContext';
import { useGoneFiles, watchMessage } from '../gone';
import { fakeSettingsApi, savedSettingResponse } from '@test/settings';
import { useSettings } from '@host/settings';
import { MIXED_LINE_ENDINGS } from '@host/eol';
import { FakeHub, settle } from '@test/hub';
import { noteFocus, resetHistory } from '@host/paneHistory';
import { actions } from '@host/workspace';
import { tooltipText } from '@workspace/ui/testing';
import { createPaneHeaderStore, fitActions, PaneHeaderSlot, type ActionBarItem } from '@workspace/ui';

/** The file on the machine. */
let file: { text: string | Uint8Array<ArrayBuffer>; size: number; mtime: number; stamp?: string } | undefined;
/** The status /file answers with instead of the file (a stat that failed),
 * and its code (the header of a plain-text failure). */
let fileStatus: number | undefined;
let fileErrorCode: string | undefined;
const held: Partial<Record<'read' | 'write', Promise<void>>> = {};
function pause(operation: keyof typeof held) {
  let release!: () => void;
  held[operation] = new Promise<void>((resolve) => (release = resolve));
  return () => {
    delete held[operation];
    release();
  };
}
// Saving computes the expected digest asynchronously before dispatch.
let onWrite: (() => void) | undefined;
function nextWrite() {
  return new Promise<void>((resolve) => {
    onWrite = resolve;
  });
}
const writes: Array<{ q: URLSearchParams; body: string; raw: Uint8Array }> = [];
const fileRequests: Array<{ method: string; path: string; maxSize: string | null; range: string | null }> = [];
const statRequests: string[][] = [];
/** The next write stops partway (the machine's disk is full). */
let failWrite: boolean | 'outdated' | 'lost' | 'truncated' | 'bad-size' = false;

function stubFetch() {
  vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
    const url = new URL(input, 'http://x');
    const method = init?.method ?? 'GET';
    if (url.pathname === '/api/ui/settings' && method === 'PUT') return savedSettingResponse(init?.body);
    if (url.pathname === '/api/m/m/file') {
      const range = new Headers(init?.headers).get('Range');
      fileRequests.push({ method, path: url.searchParams.get('path') ?? '', maxSize: url.searchParams.get('max_size'), range });
      if (fileStatus)
        return new Response('lstat: input/output error', {
          status: fileStatus,
          headers: fileErrorCode ? { 'X-Error-Code': fileErrorCode } : {},
        });
      if (!file) return new Response('not found', { status: 404 });
      const etag = file.stamp
        ? `"${file.stamp}-${file.size.toString(16)}-${file.mtime.toString(16)}"`
        : `W/"${file.size.toString(16)}-${file.mtime.toString(16)}"`;
      // A range of the file's first bytes, as the hub answers one (serve.ts).
      const first = range && /^bytes=0-(\d+)$/.exec(range);
      if (first) {
        const bytes = typeof file.text === 'string' ? new TextEncoder().encode(file.text) : file.text;
        return new Response(bytes.slice(0, Number(first[1]) + 1), { status: 206, headers: { ETag: etag } });
      }
      const headers = { ETag: etag, 'Content-Length': String(file.size) };
      if (method !== 'HEAD' && held.read) await held.read;
      return new Response(method === 'HEAD' ? null : file.text, { status: 200, headers });
    }
    if (url.pathname === '/api/m/m/p/files/stat') {
      const { paths } = JSON.parse(init!.body as string) as { paths: string[] };
      statRequests.push(paths);
      return new Response(
        JSON.stringify({
          entries: paths.map((path) =>
            file
              ? { path, exists: true, size: file.size, mtime: file.mtime, ...(file.stamp ? { stamp: file.stamp } : {}) }
              : { path, exists: false },
          ),
        }),
      );
    }
    if (url.pathname === '/api/m/m/p/files/write') {
      const raw = init!.body as Uint8Array;
      const body = new TextDecoder().decode(raw);
      writes.push({ q: url.searchParams, body, raw });
      onWrite?.();
      onWrite = undefined;
      if (held.write) await held.write;
      const q = url.searchParams;
      const cur = file ? { path: q.get('path'), exists: true, size: file.size, mtime: file.mtime } : { path: q.get('path'), exists: false };
      const matches =
        q.get('force') === '1' ||
        (!file && q.get('new') === '1') ||
        (q.get('recreate') === '1' && (!file || (+q.get('mtime')! === file.mtime && +q.get('size')! === file.size)));
      if (!matches) return new Response(JSON.stringify({ error: 'conflict', current: cur }), { status: 409 });
      if (failWrite === 'outdated') return new Response(JSON.stringify({ error: 'outdated' }), { status: 400 });
      if (failWrite === true) {
        failWrite = false;
        file = { text: body.slice(0, 2), size: 2, mtime: (file?.mtime ?? 0) + 500 };
        return new Response(JSON.stringify({ error: 'partial_write', message: 'partial_write: no_space' }), { status: 400 });
      }
      file = { text: raw[0] === 0xef ? (raw as Uint8Array<ArrayBuffer>) : body, size: raw.length, mtime: (file?.mtime ?? 0) + 1000 };
      if (failWrite === 'lost') throw Error('reply lost');
      if (failWrite === 'truncated') return new Response('{');
      if (failWrite === 'bad-size') return Response.json({ entry: { ...cur, size: raw.length + 1 } });
      return new Response(
        JSON.stringify({ paths: [q.get('path')], entry: { path: q.get('path'), exists: true, size: file.size, mtime: file.mtime } }),
      );
    }
    return new Response('{}');
  });
}

describe('EditorPane', () => {
  const files = stubPlugin('files', { paneViews: filesPlugin.paneViews });
  withPlugins([files, mdpreviewPlugin]);
  let host: HTMLDivElement;
  let root: Root;
  const notes = '/home/u/notes.txt';
  // Separate turns let effects observe state published by the previous render.
  const flush = async (count = 1) => {
    for (let i = 0; i < count; i++) await act(settle);
  };
  const edit = (text: string) => act(async () => editor.model!.setValue(text));
  const saveInEditor = async () => {
    const sent = nextWrite();
    await act(async () => {
      editor.save!();
      await sent;
    });
    await flush();
  };
  const paneKey = async (target: HTMLElement, init: KeyboardEventInit = {}) => {
    const ev = new KeyboardEvent('keydown', { key: 's', metaKey: isMac, ctrlKey: !isMac, bubbles: true, cancelable: true, ...init });
    await act(async () => void target.querySelector('.files-editor')!.dispatchEvent(ev));
    return ev;
  };
  const previewHeading = (heading: string) =>
    vi.waitFor(() => expect(host.querySelector('.files-md-preview h1')?.textContent).toBe(heading), { timeout: 5000 });
  interface PaneOptions {
    id?: string;
    focused?: boolean;
    shown?: boolean;
    preview?: boolean;
    line?: number;
    col?: number;
    endLine?: number;
    reveal?: number;
  }

  const pane = (path: string, { id = 'v1', focused = true, shown, ...view }: PaneOptions = {}) =>
    createElement(EditorPane, {
      m: 'm',
      pane: `view:${id}`,
      view: { id, plugin: 'files', kind: 'editor', path, ...view },
      focused,
      shown,
    });
  // Some checks observe the first paint before pending file reads settle.
  const mount = (path: string, options?: PaneOptions, into = root) => act(async () => into.render(pane(path, options)));
  const render = async (path = notes, options?: PaneOptions, into?: Root) => {
    await mount(path, options, into);
    await flush(2);
  };
  const holdEditor = () => {
    const spy = vi.mocked(createEditor);
    const original = spy.getMockImplementation()!;
    let release!: () => void;
    const ready = new Promise<void>((resolve) => (release = resolve));
    spy.mockImplementationOnce(async (el, options) => {
      await ready;
      return original(el, options);
    });
    return release;
  };

  const keepPanes = (...views: string[]) => {
    useTerms.setState({ machines: { m: { terminals: {}, layout: FakeHub.editorLayout(...views) } } });
  };

  /** The button named label: by its text or title, else its accessible name (a title with its key). */
  const button = (label: string) => {
    const all = [...host.querySelectorAll<HTMLButtonElement>('button')];
    return (
      all.find((b) => b.textContent?.trim() === label || b.title === label) ??
      all.find((b) => b.getAttribute('aria-label') === label || b.querySelector(`:scope > [aria-label="${label}"]`))
    );
  };

  beforeEach(() => workingCopies.registerSave('file', (copy, force) => writeCopy(copy, copy.path, force)));
  beforeEach(() => {
    file = { text: 'hello', size: 5, mtime: 7000 };
    fileStatus = undefined;
    fileErrorCode = undefined;
    delete held.read;
    delete held.write;
    writes.length = 0;
    onWrite = undefined;
    fileRequests.length = 0;
    statRequests.length = 0;
    failWrite = false;
    useStore.setState({ toasts: [] });
    editor = fakeEditor();
    useTerms.setState({ machines: {} });
    resetViewStates();
    stubFetch();
    const s = useStore.getState();
    s.setMachines([{ id: 'm', label: 'm', kind: 'ssh', status: 'ready', info: { home: '/home/u' } } as unknown as MachineState]);
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    workingCopies.reset();
    host.remove();
    vi.unstubAllGlobals();
  });

  const splitEditors = () => {
    separate = true;
    const hosts = [document.createElement('div'), document.createElement('div')];
    const roots = hosts.map((h) => {
      document.body.append(h);
      return createRoot(h);
    });
    return {
      hosts,
      roots,
      async close() {
        separate = false;
        for (const r of roots) await act(async () => r.unmount());
        hosts.forEach((h) => h.remove());
      },
    };
  };

  it('shares one canonical model and WorkingCopy across split panes of the same file without 409 self-conflict', async () => {
    const { hosts, roots, close } = splitEditors();
    const hub = new FakeHub();
    const view = (id: string) => ({ view: { id, plugin: 'files', kind: 'editor', path: notes } });
    const first = L.openPane(L.createWorkspace(L.emptyLayout, 'w1', 'w', '/home/u'), view('v0'));
    hub.machine('m', [], L.splitPane(first, 'view:v0', 'horizontal', view('v1')));
    const model = hub.install();
    try {
      model.subscribe('m');
      await settle();
      const created = () => vi.mocked(monaco.editor.createModel).mock.calls.map((c) => (c[2] as { query: string }).query);
      vi.mocked(monaco.editor.createModel).mockClear();
      const renderSplit = async (i: number) => {
        await render(notes, { id: `v${i}`, focused: false }, roots[i]);
      };
      await renderSplit(0);
      await renderSplit(1);
      // Only one canonical ITextModel is created — no ?pane=... clone.
      expect(created()).toEqual(['m=m']);
      expect(models.size).toBe(1);
      const sharedModel = [...models.values()][0]!;

      // Alternate panes so the second save depends on the first save's new baseline.
      for (const [i, text] of ['synced edit', 'synced edit 2'].entries()) {
        await act(async () => sharedModel.setValue(text));
        await flush();
        for (const pane of hosts) expect(pane.querySelector('.files-dirty')).not.toBeNull();
        const sent = nextWrite();
        expect((await paneKey(hosts[i])).defaultPrevented).toBe(true);
        await sent;
        await flush();
        expect(writes).toHaveLength(i + 1);
        expect(writes[i].body).toBe(text);
        for (const pane of hosts) {
          expect(pane.querySelector('.files-dirty')).toBeNull();
          expect(pane.querySelector('[data-notice="conflict"]')).toBeNull();
        }
      }

      // Once the newer holder unmounts, the original guard must still save.
      await act(async () => {
        model.mutate('m', (layout) => L.closePane(layout, 'view:v1'));
        await settle();
      });
      await act(async () => sharedModel.setValue('after pane 1 closed'));
      await flush();
      await act(async () => roots[1].render(null));
      await flush();
      expect(models.size).toBe(1);
      const guards = unsavedPanes('m', ['view:v0']);
      expect(guards).toHaveLength(1);
      await act(async () => {
        expect(await guards[0].save()).toBe(true);
      });
      await flush();
      expect(writes).toHaveLength(3);
      expect(writes[2].body).toBe('after pane 1 closed');
      expect(hosts[0].querySelector('.files-dirty')).toBeNull();

      // Closing pane 0 disposes the clean shared model; reopening creates it again.
      await act(async () => {
        model.mutate('m', (layout) => L.closePane(layout, 'view:v0'));
        await settle();
      });
      await act(async () => roots[0].render(null));
      expect(models.size).toBe(0);
      model.mutate('m', (layout) => L.openPane(layout, view('v1')));
      await settle();
      await renderSplit(1);
      expect(created()).toEqual(['m=m', 'm=m']);
    } finally {
      await close();
      model.forget('m');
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
    await flush(2);

    // EditorPane re-read disk, updated its live model without a literal BOM, and preserved bom: true for future saves.
    expect(model.getValue()).toBe('from-staged\n');
    expect(host.querySelector('.files-dirty')).toBeNull();
    await act(async () => model.setValue('from-staged-edited\n'));
    const sent = nextWrite();
    await paneKey(host);
    await sent;
    await flush();
    expect(new TextDecoder('utf-8', { ignoreBOM: true }).decode(writes.at(-1)!.raw)).toBe('\ufefffrom-staged-edited\n');
  });

  // The chord is each editor's own: with two panes mounted, Cmd+S in one
  // saves its file, not the one of the editor created last.
  it('saves each pane’s own file on the save chord, and on the chord outside the editor', async () => {
    const { hosts, roots, close } = splitEditors();
    try {
      const editors: Array<{ model?: FakeModel; save?: () => void }> = [];
      const paths = ['/home/u/a.txt', '/home/u/b.txt'];
      const spy = vi.mocked(createEditor);
      for (const i of [0, 1]) {
        await render(paths[i], { id: `v${i}` }, roots[i]);
        editors.push((await spy.mock.results[spy.mock.results.length - 1].value).editor);
      }
      await act(async () => editors[0].model!.setValue('first'));
      const first = nextWrite();
      await act(async () => editors[0].save!());
      await first;
      await flush();
      expect(writes.map((w) => [w.q.get('path'), w.body])).toEqual([['/home/u/a.txt', 'first']]);

      // On the toolbar, outside Monaco: Ctrl+S (Cmd+S on macOS) of the pane at hand.
      await act(async () => editors[1].model!.setValue('second'));
      expect((await paneKey(hosts[1], { shiftKey: true })).defaultPrevented).toBe(false);
      expect((await paneKey(hosts[1], { repeat: true })).defaultPrevented).toBe(true);
      expect(writes).toHaveLength(1);
      const second = nextWrite();
      expect((await paneKey(hosts[1])).defaultPrevented).toBe(true);
      await second;
      await flush();
      expect(writes.map((w) => [w.q.get('path'), w.body])).toEqual([
        ['/home/u/a.txt', 'first'],
        ['/home/u/b.txt', 'second'],
      ]);
    } finally {
      await close();
    }
  });

  // A search's match: the editor shows its line with the cursor at its
  // column once the text is there, and again when asked again (reveal).
  it('shows the line and column the view asks for', async () => {
    file = { text: 'a\nb\nneedle here\n', size: 16, mtime: 7000 };
    const target = { line: 3, col: 2, reveal: 1 };
    await render('/home/u/n.txt', target);
    expect(editor.positions).toEqual([{ lineNumber: 3, column: 2 }]);
    expect(editor.revealed).toEqual([3]);
    // The same request, drawn again: nothing moves; a new one shows it again.
    await mount('/home/u/n.txt', { ...target, focused: false });
    expect(editor.revealed).toEqual([3]);
    await mount('/home/u/n.txt', { ...target, reveal: 2, focused: false });
    expect(editor.revealed).toEqual([3, 3]);
  });

  it('reads the version from the ETag', () => {
    expect(versionOf('W/"1a-ff"')).toEqual({ size: 26, mtime: 255 });
    // A file changed before 1970, as the hub writes its time.
    const before1970 = Date.UTC(1969, 6, 20, 20, 17, 40, 250);
    expect(versionOf(`W/"${(5).toString(16)}-${before1970.toString(16)}"`)).toEqual({ size: 5, mtime: before1970 });
    expect(versionOf('"abc-1a-ff"')).toEqual({ size: 26, mtime: 255 });
    const stamp = 'a'.repeat(32);
    expect(versionOf('"' + stamp + '-1a-ff"')).toEqual({ size: 26, mtime: 255, stamp });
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
      await act(async () => root.render(createElement(PaneHeaderSlot.Provider, { value: store }, pane(path, { preview }))));
      await flush(2);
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
      await edit('changed');
      await flush();
      expect(store.get().status).toHaveLength(1);
      expect(store.get().actions.find((i) => i.id === 'files.save')!.disabledReason).toBeUndefined();
      // Its edit is not kept for the next pane.
      await act(async () => root.unmount());
      workingCopies.reset();
      root = createRoot(host);
    });
  });

  // The keyboard command returns before the digest or a verification read completes.
  const notesCopy = () => workingCopies.get(fileCopyUri('m', notes))!;
  const saveCopy = () =>
    act(async () => {
      await notesCopy().save();
    });

  it('keeps edits made after Load Theirs starts and leaves the original save baseline intact', async () => {
    await render();
    const copy = notesCopy();
    const before = copy.fileVersion;
    file = { text: 'external', size: 8, mtime: 90000 };
    await edit('first draft');
    await saveCopy();
    // A failed reload must leave the draft and its conflict actions usable.
    fileStatus = 503;
    await act(async () => button(t('files.conflict.reload'))!.click());
    await flush();
    expect(editor.model!.getValue()).toBe('first draft');
    expect(host.querySelector('[data-notice="conflict"]')).not.toBeNull();
    fileStatus = undefined;
    const release = pause('read');
    await act(async () => button(t('files.conflict.reload'))!.click());
    await edit('later draft');
    release();
    await flush();
    expect(editor.model!.getValue()).toBe('later draft');
    expect(copy.dirty).toBe(true);
    expect(copy.fileVersion).toBe(before);
    expect(host.querySelector('[data-notice="conflict"]')).not.toBeNull();
  });

  it('a close request cannot discard a new edit made during a confirmed save', async () => {
    await render();
    await edit('first');
    const guard = documentGuard(fileCopyUri('m', notes))!;
    const release = pause('write');
    const sent = nextWrite();
    await act(async () => {
      const saving = guard.save();
      await sent;
      editor.model!.setValue('later');
      release();
      expect(await saving).toBe(false);
    });
    expect(file?.text).toBe('first');
    expect(editor.model!.getValue()).toBe('later');
    expect(documentGuard(fileCopyUri('m', notes))).toBe(guard);
  });

  it.each(['lost', 'truncated', 'bad-size'] as const)(
    'checks exact file bytes after a %s write reply without replaying the write',
    async (reason) => {
      await render();
      await edit('恢复');
      failWrite = reason;
      const reads = fileRequests.length;
      await saveCopy();
      await flush();
      expect(fileRequests.length).toBe(reads + 1);
      expect(writes).toHaveLength(1);
      expect(host.querySelector('.files-dirty')).toBeNull();
      expect(file?.text).toBe('恢复');
    },
  );

  const unconfirmedSave = async (text: string, reason: 'lost' | 'truncated') => {
    await render();
    await edit(text);
    failWrite = reason;
    fileStatus = 503;
    await saveCopy();
    await flush();
    expect(host.querySelector('.files-dirty')).not.toBeNull();
    expect(useStore.getState().toasts.at(-1)?.msg).toBe(t('files.error.write_unconfirmed'));
  };

  it('retains an unconfirmed submission across reconnect and only marks that revision saved', async () => {
    file = { text: '\ufeffhello', size: 8, mtime: 7000 };
    await unconfirmedSave('submitted', 'lost');
    const machine = useStore.getState().machines.m;
    await act(async () => useStore.getState().setMachines([{ ...machine, status: 'connecting' } as MachineState]));
    await edit('later edit');
    fileStatus = undefined;
    failWrite = false;
    const working = notesCopy();
    const recovered = new Promise<void>((resolve) => {
      const off = working.subscribe((e) => {
        if (e.type === 'saved') {
          off();
          resolve();
        }
      });
    });
    await act(async () => useStore.getState().setMachines([machine]));
    await act(async () => await recovered);
    expect(writes).toHaveLength(1);
    expect(host.querySelector('.files-dirty')).not.toBeNull();
    expect(editor.model!.getValue()).toBe('later edit');
    const copy = notesCopy();
    expect(copy.raw).toBe('submitted');
    expect(copy.fileVersion?.bom).toBe(true);
    await saveCopy();
    await flush();
    expect(writes[1].q.get('mtime')).toBe('8000');
    expect(writes[1].q.has('force')).toBe(false);
    expect(host.querySelector('.files-dirty')).toBeNull();
  });

  it('checks a lost reply on explicit save and refuses to treat same-size foreign content as success', async () => {
    await unconfirmedSave('draft', 'truncated');
    await saveCopy();
    await flush();
    expect(writes).toHaveLength(1);
    failWrite = false;
    fileStatus = undefined;
    file = { text: 'other', size: 5, mtime: 8000 };
    await saveCopy();
    await flush();
    expect(host.querySelector('[data-notice="conflict"]')).not.toBeNull();
    expect(editor.model!.getValue()).toBe('draft');
    expect(file.text).toBe('other');
    expect(writes.every((w) => !w.q.has('force'))).toBe(true);
  });

  it('keeps the original digest and unsaved text when the node cannot verify the file', async () => {
    await render();
    failWrite = 'outdated';
    await edit('draft');
    await saveCopy();
    expect(writes).toHaveLength(1);
    expect(writes[0].q.get('sha256')).toBe('2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824');
    expect(file?.text).toBe('hello');
    expect(editor.model!.getValue()).toBe('draft');
    expect(host.querySelector('.files-dirty')).not.toBeNull();
    expect(useStore.getState().toasts.at(-1)?.msg).toContain(t('files.error.outdated'));
    failWrite = false;
    await saveCopy();
    expect(writes[1].q.get('sha256')).toBe(writes[0].q.get('sha256'));
    expect(file?.text).toBe('draft');
  });

  it('saves with the version it loaded, and keeps a file changed meanwhile unless told', async () => {
    await render();
    expect(editor.model?.getValue()).toBe('hello');
    expect(host.querySelector('.files-dirty')).toBeNull();
    await edit('hello world');
    expect(host.querySelector('.files-dirty')).not.toBeNull();
    await saveCopy();
    expect(writes[0].q.get('mtime')).toBe('7000');
    expect(writes[0].q.get('size')).toBe('5');
    expect(file?.text).toBe('hello world');
    expect(host.querySelector('.files-dirty')).toBeNull();

    // Changed on the machine since: a conflict, nothing written.
    file = { text: 'theirs', size: 6, mtime: 99000 };
    await edit('mine');
    await saveCopy();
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
    await edit('mine again');
    await saveCopy();
    await act(async () => button(t('files.conflict.reload'))!.click());
    await flush();
    expect(editor.model!.getValue()).toBe('theirs again');
    expect(host.querySelector('[data-notice="conflict"]')).toBeNull();
    expect(host.querySelector('.files-dirty')).toBeNull();
    // Saving now goes with the version loaded.
    await edit('merged');
    await saveCopy();
    expect(file.text).toBe('merged');
  });

  it('initializes a missing file once for both splits and saves the shared draft from the other split', async () => {
    const { hosts, roots, close } = splitEditors();
    try {
      file = undefined;
      for (const i of [0, 1]) await render(notes, { id: `v${i}` }, roots[i]);
      const create = (i: number) => hosts[i].querySelector<HTMLButtonElement>('[data-action="create"]');
      expect(create(1)).not.toBeNull();
      await act(async () => create(0)!.click());
      await flush(2);
      expect(create(1)).toBeNull();
      expect(models.size).toBe(1);
      await act(async () => [...models.values()][0]!.setValue('shared draft'));
      for (const pane of hosts) expect(pane.querySelector('.files-dirty')).not.toBeNull();
      await paneKey(hosts[1]);
      await flush();
      expect(writes.map((w) => w.body)).toEqual(['shared draft']);
    } finally {
      await close();
    }
  });

  it('creates a file that is not there yet, refusing one made meanwhile', async () => {
    file = undefined;
    await render('/home/u/new.txt');
    expect(host.querySelector('.files-editor-note[data-note="missing"]')).not.toBeNull();
    expect(createEditor).not.toHaveBeenCalled();
    await act(async () => button(t('files.createFile'))!.click());
    await flush(2);
    expect(editor.model?.getValue()).toBe('');
    await edit('first');
    file = { text: 'other', size: 5, mtime: 1000 };
    await saveInEditor();
    expect(writes[0].q.get('new')).toBe('1');
    expect(host.querySelector('[data-notice="conflict"]')).not.toBeNull();
  });

  it('a partial-write action cannot force-save the next file in the pane', async () => {
    await render();
    await edit('first');
    failWrite = true;
    await saveCopy();
    const retry = useStore.getState().toasts.at(-1)!.action!;
    expect(retry.label).toBe(t('files.saveAgain'));
    file = { text: 'next', size: 4, mtime: 12000 };
    await render('/home/u/another.txt');
    await edit('new text');
    await act(async () => retry.run());
    await flush();
    expect(writes).toHaveLength(1);
    expect(file.text).toBe('next');
  });

  it('keeps the text after a write that stopped partway, and saves it again over what is there', async () => {
    await render();
    await edit('hello world');
    failWrite = true;
    await saveInEditor();
    expect(file?.text).toBe('he');
    expect(host.querySelector('.files-dirty')).not.toBeNull();
    const toast = useStore.getState().toasts.at(-1)!;
    expect(toast.kind).toBe('error');
    expect(toast.msg).toBe(t('files.saveFailed', { error: t('files.error.partial_write.no_space') }));
    expect(toast.action?.label).toBe(t('files.saveAgain'));
    const sent = nextWrite();
    await act(async () => toast.action!.run());
    await sent;
    await flush();
    expect(writes.at(-1)!.q.get('force')).toBe('1');
    expect(file?.text).toBe('hello world');
    expect(host.querySelector('.files-dirty')).toBeNull();
  });

  it('does not attach a moved draft to a new file occupying its old name', async () => {
    keepPanes('v1');
    try {
      await render();
      await edit('belongs to the moved file');
      const moved = editor.model;
      moveFileCopies('m', '/home/u/notes.txt', '/home/u/renamed.txt');
      await render('/home/u/renamed.txt');
      expect(editor.model).toBe(moved);
      await render('/home/u/notes.txt');
      expect(editor.model).not.toBe(moved);
      await edit('new occupant');
      expect(moved?.getValue()).toBe('belongs to the moved file');
      expect(workingCopies.get(fileCopyUri('m', '/home/u/notes.txt'))?.model?.getValue()).toBe('new occupant');
    } finally {
      workingCopies.reset();
    }
  });

  // A rename in the explorer moves the editor to the new path (followMove):
  // its unsaved text goes along and a save writes the new path, also from
  // text kept for a pane not shown.
  it('keeps unsaved text across a rename of its file, and saves where the file is now', async () => {
    keepPanes('v1');
    try {
      await render();
      await edit('unsaved edit');
      moveFileCopies('m', '/home/u/notes.txt', '/home/u/renamed.txt');
      await render('/home/u/renamed.txt');
      expect(editor.model?.getValue()).toBe('unsaved edit');
      await saveInEditor();
      expect(writes.at(-1)?.q.get('path')).toBe('/home/u/renamed.txt');
      // Text kept while the pane is not shown is saved where the file went.
      await edit('more');
      await act(async () => root.unmount());
      moveFileCopies('m', '/home/u/renamed.txt', '/home/u/again.txt');
      const guard = documentGuard(fileCopyUri('m', '/home/u/again.txt'));
      expect(guard).toBeDefined();
      await act(async () => void (await guard!.save()));
      expect(writes.at(-1)?.q.get('path')).toBe('/home/u/again.txt');
      root = createRoot(host);
    } finally {
      workingCopies.reset();
    }
  });

  describe('downloads', () => {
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
      expect(host.querySelector('a[href*="download=1"]')).toBeNull();
      await act(async () => host.querySelector<HTMLButtonElement>('.files-editor-note button.btn')!.click());
      expect(transfers.downloads).toEqual([{ m: 'm', paths: ['/home/u/a.bin'] }]);
    });

    it('offers a tracked media download only where the transfer service allows it', async () => {
      const path = '/srv/clip.mp4';
      await render(path);
      expect(host.querySelector('a[href*="download=1"]')).toBeNull();
      await act(async () => button(t('preview.download'))!.click());
      expect(transfers.downloads).toEqual([{ m: 'm', paths: [path] }]);

      transfers.downloadable = () => false;
      await render('/Users/u/clip.mp4');
      expect(host.querySelector('video')).not.toBeNull();
      expect(button(t('preview.download'))).toBeUndefined();
    });
  });

  describe('SQLite databases', () => {
    const header = new TextEncoder().encode('SQLite format 3\0');
    /** A database's first page, as SQLite writes it: the header, then binary. */
    const database = () => new Uint8Array([...header, 0x10, 0x00, 0x01, 0x01, 0x00, 0x40, 0x20, 0x20, ...new Uint8Array(64)]);
    const key = `plugins.${DATABASES_PLUGIN}.enabled`;
    const dbPlugin = (activationEvents?: typeof files.activationEvents) =>
      stubPlugin(DATABASES_PLUGIN, {
        activate(ctx) {
          ctx.services.provide(DatabasesService, databasesServiceApi);
        },
        ...(activationEvents ? { activationEvents } : {}),
      });
    const setDatabasesOn = (on: boolean) =>
      act(async () =>
        useSettings.setState((s) => ({
          values: { ...s.values, [key]: { value: on, source: 'global' } },
        })),
      );

    withPlugins([files, dbPlugin()]);
    afterEach(async () => {
      await act(async () =>
        useSettings.setState((s) => {
          const { [key]: _, ...values } = s.values;
          return { values };
        }),
      );
      vi.restoreAllMocks();
    });

    it('binds an explorer service choice to both registrations and the original machine', async () => {
      await setDatabasesOn(true);
      const run = vi.fn();
      const action = () => captureServiceAction('m', 'files', DatabasesService, run)!;
      const before = action();
      const machine = useStore.getState().machines.m!;
      useStore.getState().setMachines([{ ...machine, status: 'connecting' } as MachineState]);
      useStore.getState().setMachines([machine]);
      await before();
      expect(run).not.toHaveBeenCalled();
      const disabledHere = action();
      useSettings.setState((s) => ({
        values: { ...s.values, [key]: { value: true, source: 'global', machines: { m: false } } },
      }));
      expect(action()).toBeUndefined();
      await setDatabasesOn(true);
      await disabledHere();
      expect(run).not.toHaveBeenCalled();
      const previous = action();
      definePlugins([files, dbPlugin(['onService:databases'])]);
      await previous();
      expect(run).not.toHaveBeenCalled();
      await action()();
      expect(run).toHaveBeenCalledWith(databasesServiceApi);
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

    it('offers to turn the databases plugin on while it is off', async () => {
      await setDatabasesOn(false);
      file = { text: database(), size: 88, mtime: 1 };
      await render('/home/u/app.db');
      expect(host.textContent).toContain(t('files.sqlite', { name: 'app.db' }));
      expect(host.textContent).toContain(t('files.sqlite.pluginOff'));
      expect(button(t('files.openInDatabaseViewer'))).toBeUndefined();
      const defs = useSettings.getState().defs;
      const changes = fakeSettingsApi();
      try {
        await act(async () =>
          useSettings.setState({
            defs: [...defs, { key, owner: 'backend', type: 'bool', scope: 'app', default: false, section: 'plugins', order: 1 }],
          }),
        );
        await act(async () => button(t('files.sqlite.turnOn'))!.click());
        await flush();
        expect(changes).toMatchObject([{ url: '/api/backend/settings/global', body: { key, expected: false, value: true } }]);
      } finally {
        await act(async () => useSettings.setState({ defs }));
        stubFetch();
      }
      expect(useSettings.getState().values[key]?.value).toBe(true);
      expect(button(t('files.openInDatabaseViewer'))).toBeDefined();
    });
  });

  it("marks the lines that differ from the quick diff provider's text", async () => {
    const released = vi.fn();
    const stop = registerQuickDiff({ follow: () => released, original: async () => 'hello\nold\n' });
    let remove: (() => void) | undefined;
    try {
      file = { text: 'hello\nnew\nmore\n', size: 15, mtime: 1 };
      await render();
      await flush();
      expect(editor.decorations.map((d) => [d.range.start, d.range.end, d.options.linesDecorationsClassName])).toEqual([
        [2, 3, 'qd-modified'],
      ]);
      const next = vi.fn(() => () => {});
      await act(async () => {
        remove = registerQuickDiff({ follow: next, original: async () => 'hello\nnew\nmore\n' });
        stop();
      });
      await flush();
      expect(released).toHaveBeenCalledTimes(1);
      expect(next).toHaveBeenCalledTimes(1);
      expect(editor.decorations).toEqual([]);
    } finally {
      await act(async () => {
        stop();
        remove?.();
      });
    }
  });

  it('says a file it cannot read is not readable, rather than opening it empty', async () => {
    fileStatus = 403;
    await render();
    expect(host.querySelector('.files-editor-note[data-note="error"] .ui-error-body')?.textContent).toBe(t('files.error.denied'));
    expect(editor.model).toBeUndefined();
    fileErrorCode = 'protected_hub_file';
    expect(await loadText('m', '/a.txt')).toEqual({ kind: 'error', message: t('error.protected_hub_file') });
    fileErrorCode = undefined;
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
    await edit('ho');
    await saveInEditor();
    expect([...writes[0].raw]).toEqual([0xef, 0xbb, 0xbf, 0x68, 0x6f]);
    // A file without one gets none.
    file = { text: 'plain', size: 5, mtime: 1000 };
    expect(await loadText('m', '/b.txt')).toMatchObject({ text: 'plain', version: { bom: false } });
  });

  describe('changes on disk', () => {
    const advance = (...steps: number[]) =>
      act(async () => {
        for (const ms of steps) await vi.advanceTimersByTimeAsync(ms);
      });
    const gone = () => !!useGoneFiles.getState().gone['m\n/home/u/notes.txt'];
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    });
    afterEach(() => {
      vi.useRealTimers();
    });
    const renderNow = async (path = notes, id = 'v1') => {
      await mount(path, { id, focused: false });
      await advance(0);
      await advance(0);
    };

    it('initializes Monaco with the file text and reloads changes as undoable edits', async () => {
      await renderNow();
      expect(monaco.editor.createModel).toHaveBeenLastCalledWith('hello', undefined, expect.anything());
      expect(editor.model?.sets).toBe(0);
      expect(editor.model?.getValue()).toBe('hello');
      file = { text: 'hello there', size: 11, mtime: 8000 };
      await advance(CHECK_MS);
      expect(editor.model?.getValue()).toBe('hello there');
      expect(editor.model?.edits).toBe(1);
      expect(host.querySelector('.files-dirty')).toBeNull();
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

    it('keeps unsaved changes of a removed file and saves them directly without overwriting a competing file', async () => {
      const diskText = () => file?.text;
      const saveAfterDeletion = async (save: () => void) => {
        const sent = nextWrite();
        await act(async () => {
          save();
          await sent;
        });
        await advance(0);
      };
      await mount(notes, { id: 'v1', focused: false, preview: true });
      await advance(0, 0);
      await edit('typed');
      // Immediate save after external deletion (before watch notices) writes directly.
      file = undefined;
      await saveAfterDeletion(() => editor.save!());
      expect(host.querySelector('[data-notice="conflict"]')).toBeNull();
      expect(host.querySelector('.files-dirty')).toBeNull();
      expect(diskText()).toBe('typed');
      expect(gone()).toBe(false);

      // Deletion observed by watch marks the tab gone without blocking editing or Save.
      await edit('typed again');
      file = undefined;
      await advance(CHECK_MS);
      expect(gone()).toBe(true);
      expect(host.querySelector('[data-notice="conflict"]')).toBeNull();
      expect(button(t('files.save'))?.disabled).toBe(false);
      expect(editor.model?.getValue()).toBe('typed again');
      // Back with other text: conflict bar appears.
      file = { text: 'other', size: 5, mtime: 9000 };
      await advance(CHECK_MS);
      expect(gone()).toBe(false);
      expect(host.querySelector('[data-notice="conflict"]')?.textContent).toContain(t('files.conflict.changed', { name: 'notes.txt' }));
      // Competing file removed again: conflict clears and Save writes directly.
      file = undefined;
      await advance(CHECK_MS);
      expect(gone()).toBe(true);
      expect(host.querySelector('[data-notice="conflict"]')).toBeNull();
      expect(button(t('files.save'))?.disabled).toBe(false);
      await saveAfterDeletion(() => button(t('files.save'))!.click());
      expect(writes.at(-1)?.q.has('force')).toBe(false);
      expect(diskText()).toBe('typed again');
      expect(host.querySelector('.files-dirty')).toBeNull();
      expect(gone()).toBe(false);
    });

    it('keeps what was typed while the file was loading again, and offers the change', async () => {
      await renderNow();
      file = { text: 'theirs', size: 6, mtime: 8000 };
      const release = pause('read');
      await advance(CHECK_MS);
      // The pane is reading the new text; the user types meanwhile.
      await edit('typed');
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
      await renderNow('/home/u/pushed.txt', 'v-push');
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

    it('pauses disk polling while a kept pane is hidden (shown=false)', async () => {
      await mount('/home/u/bg.txt', { focused: false, shown: false });
      await advance(CHECK_MS * 3);
      expect(statRequests).toHaveLength(0);
    });

    it('live-updates Markdown Preview when the file changes on disk even before Monaco is created', async () => {
      vi.mocked(createEditor).mockClear();
      file = { text: '# Initial Title\n', size: 16, mtime: 7000 };
      await mount('/home/u/live.markdown');
      await advance(0, 0);
      expect(host.querySelector('.files-md-preview h1')?.textContent).toBe('Initial Title');
      expect(createEditor).not.toHaveBeenCalled();
      file = { text: '# Updated From Disk\n', size: 20, mtime: 8000 };
      await advance(CHECK_MS);
      expect(host.querySelector('.files-md-preview h1')?.textContent).toBe('Updated From Disk');
      expect(createEditor).not.toHaveBeenCalled();
    });

    it('protects edits started while a background reload from Preview mode is in flight', async () => {
      file = { text: '# Initial\n', size: 10, mtime: 7000 };
      await mount('/home/u/bg.md');
      await advance(0, 0);
      // Disk changes while still in Preview mode (ed.current is undefined); hold loadText.
      file = { text: '# From Disk\n', size: 12, mtime: 8000 };
      const release = pause('read');
      await advance(CHECK_MS);
      // User switches to Source and edits before the background loadText finishes.
      await act(async () => button(t('mdpreview.sourceShort'))!.click());
      await advance(0, 0);
      await edit('# My Unsaved Edit\n');
      release();
      await advance(0);
      expect(editor.model?.getValue()).toBe('# My Unsaved Edit\n');
      expect(host.querySelector('[data-notice="conflict"]')?.textContent).toContain(t('files.conflict.changed', { name: 'bg.md' }));
    });

    it('reloads a clean editor and flags conflict in a dirty editor on same-length same-mtime overwrite via stamp', async () => {
      file = { text: 'AAAA', size: 4, mtime: 5000, stamp: 'a'.repeat(32) };
      await renderNow();
      expect(editor.model?.getValue()).toBe('AAAA');

      // 1. Clean editor: same-length, same-mtime rewrite with new stamp reloads silently.
      file = { text: 'BBBB', size: 4, mtime: 5000, stamp: 'b'.repeat(32) };
      await advance(CHECK_MS);
      expect(editor.model?.getValue()).toBe('BBBB');

      // 2. Dirty editor: same-length, same-mtime rewrite with new stamp raises conflict banner.
      await edit('mine');
      file = { text: 'CCCC', size: 4, mtime: 5000, stamp: 'c'.repeat(32) };
      await advance(CHECK_MS);
      expect(host.querySelector('[data-notice="conflict"]')?.textContent).toContain(t('files.conflict.changed', { name: 'notes.txt' }));

      // 3. After Keep Editing dismisses stamp 'c', another same-length same-mtime rewrite ('d') raises conflict again.
      await act(async () => button(t('files.conflict.keep'))!.click());
      await advance(CHECK_MS);
      expect(host.querySelector('[data-notice="conflict"]')).toBeNull();

      file = { text: 'DDDD', size: 4, mtime: 5000, stamp: 'd'.repeat(32) };
      await advance(CHECK_MS);
      expect(host.querySelector('[data-notice="conflict"]')?.textContent).toContain(t('files.conflict.changed', { name: 'notes.txt' }));
    });
  });

  it('shows media as Quick Look does, without the text editor', async () => {
    await render('/home/u/cat.png');
    // The image is read into the media cache (state/mediaCache.ts) and shown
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
      await edit('one\ntwo\nTHREE\nfour\nfive\n');
      await saveInEditor();
      expect(writes[0].body).toBe('one\r\ntwo\nTHREE\r\nfour\nfive\n');
      // Saved again, from what was saved.
      await edit('one\ntwo\nTHREE\nfour\nfive\nsix\n');
      await saveInEditor();
      expect(writes[1].body).toBe('one\r\ntwo\nTHREE\r\nfour\nfive\nsix\n');
    });

    it('writes the editor’s endings when told to unify them', async () => {
      await setMode('unify');
      await render('/home/u/mixed.txt');
      expect(host.querySelector('[data-notice="eol"]')?.textContent).toBe(t('eol.unify', { name: 'mixed.txt' }));
      await edit('one\ntwo\nthree\nfour\n');
      await saveInEditor();
      expect(writes[0].body).toBe('one\ntwo\nthree\nfour\n');
      expect(host.querySelector('[data-notice="eol"]')).toBeNull();
    });

    it('opens such a file read-only when told', async () => {
      await setMode('readOnly');
      await render('/home/u/mixed.txt');
      expect(editor.readOnly).toBe(true);
      expect(host.querySelector('[data-notice="eol"]')?.textContent).toBe(t('eol.readOnly', { name: 'mixed.txt' }));
      await edit('changed\n');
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
    afterEach(() => {
      workingCopies.reset();
      resetViewStates();
    });
    const kept = () => keptViewState('m', 'view:v1', notes);
    const leaveNotes = async (state: unknown) => {
      editor.savedState = state;
      await act(async () => root.unmount());
      expect(kept()).toEqual(state);
    };
    const scrolled = (scrollTop: number) => ({ cursorState: [], viewState: { scrollTop }, contributionsState: {} });

    it('persists and restores ICodeEditorViewState across tab switches for clean and dirty files', async () => {
      keepPanes('v1', 'v2');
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
      await render();
      await leaveNotes(viewState);
      root = createRoot(host);
      await render();
      expect(editor.restoredStates).toEqual([viewState]);
      expect(kept()).toBeUndefined();

      // Dirty file also preserves view state alongside kept unsaved text.
      const dirtyViewState = {
        ...viewState,
        viewState: { ...viewState.viewState, scrollTop: 620, scrollTopWithoutViewZones: 620 },
      };
      await edit('unsaved edit');
      await leaveNotes(dirtyViewState);
      root = createRoot(host);
      await render();
      expect(editor.model?.getValue()).toBe('unsaved edit');
      expect(editor.restoredStates).toEqual([viewState, dirtyViewState]);
    });

    it('cleans up view state after the tab or pane close commits', async ({ onTestFinished }) => {
      const hub = new FakeHub();
      const both = () => FakeHub.editorLayout('v1', 'v2');
      const closed = () => FakeHub.editorLayout('v2');
      hub.machine('m', [], both());
      const model = hub.install();
      onTestFinished(() => model.forget('m'));
      model.subscribe('m');
      await settle();
      const viewState = scrolled(150);
      await render();
      await leaveNotes(viewState);
      model.mutate('m', closed);
      expect(kept()).toEqual(viewState);
      await settle();
      expect(kept()).toBeUndefined();

      // Closing while mounted does not save view state.
      model.mutate('m', both);
      await settle();
      root = createRoot(host);
      await render();
      editor.savedState = viewState;
      await act(async () => {
        model.mutate('m', closed);
        await settle();
        root.unmount();
      });
      expect(kept()).toBeUndefined();
    });

    it('does not restore a previous file’s view state when a preview pane opens another file', async () => {
      keepPanes('v1');
      await render();
      await leaveNotes(scrolled(220));
      root = createRoot(host);
      await render('/home/u/other.txt');
      expect(editor.restoredStates).toEqual([]);
      expect(kept()).toBeUndefined();
    });

    it('restores view state when a mounted TextEditor changes path while status remains ready', async () => {
      keepPanes('v1');
      await render();
      const otherState = scrolled(410);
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
    await render('/home/u/mvtrack.yaml', { line: 17, col: 1, endLine: 20, reveal: 1 });
    expect(editor.positions).toEqual([{ lineNumber: 17, column: 1 }]);
    expect(editor.selections).toEqual([{ startLineNumber: 17, startColumn: 1, endLineNumber: 20, endColumn: 8 }]);
    expect(editor.revealedRanges).toEqual([{ startLineNumber: 17, startColumn: 1, endLineNumber: 20, endColumn: 8 }]);
    expect(editor.decorations).toMatchObject([{ range: { start: 17, end: 20 }, options: { className: 'files-target-range' } }]);
  });

  describe('Markdown preview view', () => {
    it('keeps a dirty split on the same model across conflicting providers and machine-specific switches', async () => {
      const path = '/home/u/extension.md';
      const old = useSettings.getState().values;
      const alternative = stubPlugin('extra', {
        title: 'files.title',
        editorPreviews: [
          { ...markdownPreview, setting: 'extra.preview', Body: ({ text }) => createElement('div', { 'data-extra': '' }, text) },
        ],
      });
      const change = (key: string, value: boolean) =>
        act(async () =>
          useSettings.setState((s) => ({ values: { ...s.values, [key]: { value: true, source: 'global', machines: { m: value } } } })),
        );
      try {
        await render(path);
        await act(async () => button(t('mdpreview.splitShort'))!.click());
        await flush();
        const model = editor.model!;
        const count = vi.mocked(createEditor).mock.calls.length;
        const requests = fileRequests.length;
        await act(async () => model.setValue('before provider change'));
        await act(async () => definePlugins([files, mdpreviewPlugin, alternative]));
        expect(host.querySelector('.files-md-preview')).toBeNull();
        await act(async () => model.setValue('edited while ambiguous'));
        await change('files.markdownPreview', false);
        expect(host.querySelector('[data-extra]')?.textContent).toBe('edited while ambiguous');
        await change('plugins.extra.enabled', false);
        expect(host.querySelector('.files-md-preview')).toBeNull();
        await change('files.markdownPreview', true);
        expect(host.querySelector('.files-editor-body.split')).not.toBeNull();
        expect(editor.model).toBe(model);
        expect(workingCopies.get(fileCopyUri('m', path))?.dirty).toBe(true);
        expect(fileRequests).toHaveLength(requests);
        expect(createEditor).toHaveBeenCalledTimes(count);
      } finally {
        await act(async () => {
          definePlugins([files, mdpreviewPlugin]);
          useSettings.setState({ values: old });
        });
      }
    });

    it('opens .md, .mdx and .markdown files in Preview mode by default without creating Monaco until toggled', async () => {
      vi.mocked(createEditor).mockClear();
      const md = '# Hello Preview\n\n| A | B |\n| - | - |\n| 1 | 2 |\n\n- [x] shipped\n\n<script>alert(1)</script>';
      file = { text: md, size: md.length, mtime: 7000 };
      await render('/home/u/README.md');
      await previewHeading('Hello Preview');
      expect(host.querySelector('.files-md-preview table td')?.textContent).toBe('1');
      expect(host.querySelector('.files-md-preview script')).toBeNull();
      // Preview-first did not initialize Monaco.
      expect(createEditor).not.toHaveBeenCalled();
      expect(button(t('mdpreview.previewShort'))?.getAttribute('aria-checked')).toBe('true');

      // Switch to Split mode: creates Monaco and updates the live preview on edit.
      await act(async () => button(t('mdpreview.splitShort'))!.click());
      await flush(2);
      expect(createEditor).toHaveBeenCalledTimes(1);
      expect(host.querySelector('.files-editor-body.split')).not.toBeNull();
      expect(host.querySelector('.files-md-preview')).not.toBeNull();

      await edit('# Live Updated\n\nBody text');
      await flush();
      await previewHeading('Live Updated');

      // Switch to Source mode: hides preview.
      await act(async () => button(t('mdpreview.sourceShort'))!.click());
      await flush();
      expect(host.querySelector('.files-md-preview')).toBeNull();

      // Switch back to Preview mode: keeps live unsaved edit without re-creating Monaco.
      await act(async () => button(t('mdpreview.previewShort'))!.click());
      await flush();
      await previewHeading('Live Updated');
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
      await previewHeading('Toggle');
      const mode = () =>
        ['preview', 'split', 'source'].find((m) => button(t(`mdpreview.${m}Short` as never))?.getAttribute('aria-checked') === 'true');
      const key = (init: KeyboardEventInit = {}) => paneKey(host, { key: 'V', shiftKey: true, ...init });
      expect(tooltipText(button(t('mdpreview.previewShort'))!)).toContain(keyLabel(PREVIEW_KEY));
      // From the preview, outside Monaco: the source, never shown before.
      expect((await key()).defaultPrevented).toBe(true);
      await flush(2);
      expect(mode()).toBe('source');
      // In Monaco, which takes it before the pane: the preview again.
      await act(async () => editor.press!(2048 | 1024 | 52));
      await flush();
      expect(mode()).toBe('preview');
      // Back to split when split was shown last; a held key or another chord does nothing.
      await act(async () => button(t('mdpreview.splitShort'))!.click());
      await act(async () => editor.press!(2048 | 1024 | 52));
      await flush();
      expect(mode()).toBe('preview');
      await key({ repeat: true });
      expect((await key({ altKey: true })).defaultPrevented).toBe(false);
      expect(mode()).toBe('preview');
      await key();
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
      await previewHeading('Safe Preview');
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
      await render('/home/u/doc.mdx', { line: 3, col: 1, endLine: 4, reveal: 1 });
      expect(button(t('mdpreview.sourceShort'))?.getAttribute('aria-checked')).toBe('true');
      expect(host.querySelector('.files-md-preview')).toBeNull();
      expect(editor.selections).toEqual([{ startLineNumber: 3, startColumn: 1, endLineNumber: 4, endColumn: 7 }]);
    });

    it('synchronizes scroll bidirectionally in Split mode and preserves topLine anchor across mode switches', async () => {
      const md = ['# Section 1', 'Intro paragraph.', '## Section 2', 'Middle paragraph.', '## Section 3', 'Closing paragraph.'].join(
        '\n\n',
      );
      file = { text: md, size: md.length, mtime: 7000 };

      let nowMs = 5000;
      const perfNow = vi.spyOn(performance, 'now').mockImplementation(() => nowMs);
      const rafCallbacks: Array<() => void> = [];
      const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
        rafCallbacks.push(() => cb(nowMs));
        return rafCallbacks.length;
      });
      const cancelRafSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});

      const frame = async () => {
        expect(rafCallbacks.length).toBeGreaterThanOrEqual(1);
        await act(async () => rafCallbacks.splice(0).forEach((fn) => fn()));
      };
      const previewGeometry = () => {
        const el = host.querySelector<HTMLElement>('.files-md-preview')!;
        Object.defineProperty(el, 'scrollHeight', { value: 1400, configurable: true });
        Object.defineProperty(el, 'clientHeight', { value: 400, configurable: true });
        el.getBoundingClientRect = () => new DOMRect(0, 0, 600, 400);
        for (const block of el.querySelectorAll<HTMLElement>('[data-src-line]')) {
          const top = (Number(block.dataset.srcLine) - 1) * 100;
          block.getBoundingClientRect = () => new DOMRect(0, top - el.scrollTop, 600, 40);
        }
        return el;
      };

      try {
        await render('/home/u/sync.md');
        await previewHeading('Section 1');

        // Switch to Split mode and measure preview geometry.
        await act(async () => button(t('mdpreview.splitShort'))!.click());
        await flush(2);
        const previewEl = previewGeometry();

        // Advance past initial mode-switch suppression lock window (120ms).
        nowMs += 200;

        // 1. Source -> Preview sync: scroll Monaco to line 5 (scrollTop = 4 * 20 = 80).
        await act(async () => editor.setScrollTop(80));
        await frame();
        expect(previewEl.scrollTop).toBeCloseTo(400, 1);

        // 2. Echo suppression: preview scroll event fired immediately after does NOT bounce back to Monaco.
        await act(async () => void previewEl.dispatchEvent(new Event('scroll')));
        expect(rafCallbacks).toHaveLength(0);
        expect(editor.scrollTop).toBe(80);

        // 3. After 120ms lock expires, Preview -> Source sync drives Monaco smoothly to line 9 (top = 800 -> editor scrollTop = 160).
        nowMs += 200;
        previewEl.scrollTop = 800;
        await act(async () => void previewEl.dispatchEvent(new Event('scroll')));
        await frame();
        expect(editor.scrollTop).toBeCloseTo(160, 1);

        // 4. Mode switch Split -> Preview -> Source preserves topLine anchor (line 9).
        nowMs += 200;
        await act(async () => button(t('mdpreview.previewShort'))!.click());
        await flush();
        const previewOnly = previewGeometry();
        // Simulate scrolling in Preview-only mode to line 5 (scrollTop = 400).
        nowMs += 200;
        previewOnly.scrollTop = 400;
        await act(async () => void previewOnly.dispatchEvent(new Event('scroll')));

        // Switch Preview -> Source: Monaco aligns immediately to line 5 (scrollTop = 80).
        await act(async () => button(t('mdpreview.sourceShort'))!.click());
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
      await render('/home/u/tier2.ts', { id: 'v2' });

      expect(editor.scrollTop).toBe(420);
      expect(editor.scrollLeft).toBe(18);
      expect(editor.positions).toEqual([{ lineNumber: 22, column: 6 }]);
    });
  });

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
    await mount('/big1.txt', { id: 'switch' });
    await act(settle);
    const firstReq = seen.find((s) => s.path === '/big1.txt');
    expect(firstReq?.signal).toBeDefined();
    expect(firstReq?.signal?.aborted).toBe(false);

    // Switch to /big2.txt before /big1.txt resolves.
    await mount('/big2.txt', { id: 'switch' });
    await act(settle);
    expect(firstReq?.signal?.aborted).toBe(true);

    const secondReq = seen.find((s) => s.path === '/big2.txt');
    expect(secondReq?.signal?.aborted).toBe(false);
    resolvers.get('/big2.txt')?.();
    await act(settle);
    await act(settle);
    expect(editor.model?.getValue()).toBe('content of /big2.txt\n');
  });

  describe('remote file performance & tab-switch caching', () => {
    const returnToFile = async (path: string, expected: string) => {
      fileRequests.length = 0;
      root = createRoot(host);
      await mount(path);
      expect(host.textContent).not.toContain(t('files.loading'));
      await flush(2);
      expect(fileRequests).toHaveLength(0);
      expect(editor.model?.getValue()).toBe(expected);
    };
    it('revalidates stale cache silently in the background on tab switch without flashing "Loading…"', async () => {
      const { putCachedFile } = await import('../fileCache');
      const { REVALIDATE_MS } = await import('@host/files');
      file = { text: 'v2 from disk', size: 12, mtime: 9000 };
      // Seed cache with an older (stale) version verified > REVALIDATE_MS ago.
      putCachedFile('m', '/home/u/stale.txt', 'v1 cached', { size: 9, mtime: 7000, bom: false }, Date.now() - REVALIDATE_MS - 500);
      await mount('/home/u/stale.txt');
      // Immediately hydrated without flashing "Loading…".
      expect(host.textContent).not.toContain(t('files.loading'));
      await flush(2);
      // Background stat detected mtime change and reloaded smoothly to v2.
      expect(statRequests).toEqual([['/home/u/stale.txt']]);
      expect(fileRequests).toHaveLength(1);
      expect(editor.model?.getValue()).toBe('v2 from disk');
      expect(host.textContent).not.toContain(t('files.loading'));
    });
    it('loads in a single GET request (no HEAD) and hydrates immediately without "Loading…" on tab switch', async () => {
      file = { text: 'cached content', size: 14, mtime: 7000 };
      await render('/home/u/remote.yaml');
      expect(fileRequests).toMatchObject([{ method: 'GET', maxSize: String(MAX_SIZE) }]);
      expect(editor.model?.getValue()).toBe('cached content');

      await act(async () => root.unmount());
      await returnToFile('/home/u/remote.yaml', 'cached content');
    });

    it('hydrates dirty kept files immediately on tab switch without waiting for GET /file', async () => {
      keepPanes('v1');
      await render('/home/u/dirty.txt');
      await edit('unsaved work');
      await act(async () => root.unmount());

      const release = pause('read');
      try {
        await returnToFile('/home/u/dirty.txt', 'unsaved work');
      } finally {
        release();
        workingCopies.reset();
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
      file = { text: 'content of A', size: 12, mtime: 7000 };
      await render('/home/u/a.ts');
      expect(editor.model?.getValue()).toBe('content of A');

      // Switch the same mounted pane to cold-loaded file B whose remote fetch is slow.
      vi.mocked(createEditor).mockClear();
      file = { text: 'content of B', size: 12, mtime: 8000 };
      const release = pause('read');
      await mount('/home/u/b.ts', { preview: true });
      await flush();
      // Monaco must NOT mount with A's stale text while B is still loading.
      expect(createEditor).not.toHaveBeenCalled();
      expect(host.textContent).toContain(t('files.loading'));

      // Once B finishes loading, Monaco mounts with B's text (never A's).
      release();
      await flush(2);
      expect(createEditor).toHaveBeenCalledTimes(1);
      expect(editor.model?.getValue()).toBe('content of B');
    });

    it('switches a mounted preview pane from .ts to .md in Preview mode without mounting Monaco', async () => {
      file = { text: 'const x = 1;\n', size: 13, mtime: 7000 };
      await render('/home/u/app.ts');
      expect(editor.model?.getValue()).toBe('const x = 1;\n');

      vi.mocked(createEditor).mockClear();
      file = { text: '# Switched Markdown\n', size: 20, mtime: 8000 };
      await render('/home/u/doc.md');
      await previewHeading('Switched Markdown');
      expect(createEditor).not.toHaveBeenCalled();
      expect(button(t('mdpreview.previewShort'))?.getAttribute('aria-checked')).toBe('true');
    });

    it('mounts Monaco when reloading after an initial read error (text directly, missing via Create File)', async () => {
      vi.mocked(createEditor).mockClear();
      fileStatus = 500;
      await render('/home/u/flaky.ts');
      expect(host.querySelector('.files-editor-note[data-note="error"]')).not.toBeNull();
      expect(createEditor).not.toHaveBeenCalled();
      fileStatus = undefined;
      file = { text: 'recovered text', size: 14, mtime: 9000 };
      await act(async () => button(t('files.revert'))!.click());
      await flush(2);
      expect(createEditor).toHaveBeenCalledTimes(1);
      expect(editor.model?.getValue()).toBe('recovered text');

      // When a retry after an initial error returns 404, show explicit missing state until Create File is clicked.
      vi.mocked(createEditor).mockClear();
      fileStatus = 500;
      await render('/home/u/missing-after-err.ts');
      expect(host.querySelector('.files-editor-note[data-note="error"]')).not.toBeNull();
      expect(createEditor).not.toHaveBeenCalled();
      fileStatus = undefined;
      file = undefined;
      await act(async () => button(t('files.revert'))!.click());
      await flush(2);
      expect(host.querySelector('.files-editor-note[data-note="missing"]')).not.toBeNull();
      expect(createEditor).not.toHaveBeenCalled();
      await act(async () => button(t('files.createFile'))!.click());
      await flush(2);
      expect(createEditor).toHaveBeenCalledTimes(1);
      expect(editor.model?.getValue()).toBe('');
    });

    it('shows explicit missing state with Go Back, Create File (switching Markdown to Source), Try Again, and header nav only on unpinned previews with history', async () => {
      resetHistory();
      const previewLayout = (path: string, preview = true): L.Layout => ({
        version: 2,
        workspaces: [
          {
            id: 'w1',
            name: '',
            cwd: '/home/u',
            tabs: [{ id: 'tab1', root: { view: { id: 'v1', plugin: 'files', kind: 'editor', path, preview } }, focused: 'view:v1' }],
            selected: 0,
          },
        ],
        selected: 0,
      });
      const goSpy = vi.spyOn(actions, 'goPaneInPane').mockImplementation(() => {});
      try {
        // Seed history: /home/u/index.md -> /home/u/missing.md on unpinned preview pane view:v1.
        useTerms.setState({
          machines: { m: { status: 'ready', terminals: {}, layout: previewLayout('/home/u/missing.md', true) } as never },
        });
        noteFocus({ m: 'm', pane: 'view:v1', path: '/home/u/index.md' });
        noteFocus({ m: 'm', pane: 'view:v1', path: '/home/u/missing.md' });

        file = undefined;
        await render('/home/u/missing.md', { preview: true });
        const missingNote = host.querySelector('.files-editor-note[data-note="missing"]');
        expect(missingNote).not.toBeNull();
        expect(missingNote?.textContent).toContain(t('files.missing', { name: 'missing.md' }));
        expect(createEditor).not.toHaveBeenCalled();

        // Header shows Back (enabled) and Forward (disabled) on unpinned preview with history.
        const headerBack = button(t('files.nav.back'));
        const headerForward = button(t('files.nav.forward'));
        expect(headerBack).toBeDefined();
        expect(headerForward).toBeDefined();
        expect(headerBack?.getAttribute('aria-disabled')).toBeNull();
        expect(headerForward?.getAttribute('aria-disabled')).toBe('true');

        // Go Back in missing state invokes goPaneInPane(-1).
        const noteBack = missingNote?.querySelector<HTMLButtonElement>('[data-action="back"]');
        expect(noteBack).not.toBeNull();
        await act(async () => noteBack!.click());
        expect(goSpy).toHaveBeenCalledWith('m', 'view:v1', -1);

        // Pinning hides header Back/Forward and Go Back action in the missing state.
        await act(async () => {
          useTerms.setState({
            machines: { m: { status: 'ready', terminals: {}, layout: previewLayout('/home/u/missing.md', false) } as never },
          });
        });
        await render('/home/u/missing.md', { preview: false });
        expect(host.querySelector('[data-action="files.back"]')).toBeNull();
        expect(host.querySelector('[data-action="files.forward"]')).toBeNull();
        expect(host.querySelector('.files-editor-note[data-note="missing"] [data-action="back"]')).toBeNull();

        // Clicking Create File on a missing Markdown file switches to Source mode and mounts Monaco.
        vi.mocked(createEditor).mockClear();
        await act(async () => host.querySelector<HTMLButtonElement>('[data-action="create"]')!.click());
        await flush(2);
        expect(createEditor).toHaveBeenCalledTimes(1);
        expect(button(t('mdpreview.sourceShort'))?.getAttribute('aria-checked')).toBe('true');
        expect(editor.model?.getValue()).toBe('');

        // Try Again loads the file once it exists on disk.
        file = undefined;
        await render('/home/u/later.md', { preview: true });
        expect(host.querySelector('.files-editor-note[data-note="missing"]')).not.toBeNull();
        file = { text: '# Created Later\n', size: 16, mtime: 9000 };
        await act(async () => host.querySelector<HTMLButtonElement>('[data-action="retry"]')!.click());
        await flush(2);
        await previewHeading('Created Later');

        // Error and isDir notes also show Go Back when preview history exists.
        await act(async () => {
          useTerms.setState({
            machines: { m: { status: 'ready', terminals: {}, layout: previewLayout('/home/u/broken.md', true) } as never },
          });
          noteFocus({ m: 'm', pane: 'view:v1', path: '/home/u/broken.md' });
        });
        fileStatus = 500;
        await render('/home/u/broken.md', { preview: true });
        expect(host.querySelector('.files-editor-note[data-note="error"] [data-action="back"]')).not.toBeNull();
        await act(async () => {
          useTerms.setState({
            machines: { m: { status: 'ready', terminals: {}, layout: previewLayout('/home/u/dir-link', true) } as never },
          });
          noteFocus({ m: 'm', pane: 'view:v1', path: '/home/u/dir-link' });
        });
        fileStatus = 400;
        fileErrorCode = 'is_dir';
        await render('/home/u/dir-link', { preview: true });
        expect(host.querySelector('.files-editor-note[data-note="isDir"] [data-action="back"]')).not.toBeNull();
      } finally {
        fileStatus = undefined;
        fileErrorCode = undefined;
        goSpy.mockRestore();
        await act(async () => {
          resetHistory();
          useTerms.setState({ machines: {} });
        });
      }
    });

    it('renders Back/Forward header actions and error Go Back fallback on MediaFile previews with history', async () => {
      resetHistory();
      const previewLayout: L.Layout = {
        version: 2,
        workspaces: [
          {
            id: 'w1',
            name: '',
            cwd: '/home/u',
            tabs: [
              {
                id: 'tab1',
                root: { view: { id: 'v1', plugin: 'files', kind: 'editor', path: '/home/u/missing.png', preview: true } },
                focused: 'view:v1',
              },
            ],
            selected: 0,
          },
        ],
        selected: 0,
      };
      const goSpy = vi.spyOn(actions, 'goPaneInPane').mockImplementation(() => {});
      try {
        useTerms.setState({ machines: { m: { status: 'ready', terminals: {}, layout: previewLayout } as never } });
        noteFocus({ m: 'm', pane: 'view:v1', path: '/home/u/doc.md' });
        noteFocus({ m: 'm', pane: 'view:v1', path: '/home/u/missing.png' });
        file = undefined;
        await render('/home/u/missing.png', { preview: true });
        await flush(3);
        expect(host.querySelector('[data-action="files.back"]')).not.toBeNull();
        const fallbackBack = host.querySelector<HTMLButtonElement>('.ui-error [data-action="back"]');
        expect(fallbackBack).not.toBeNull();
        await act(async () => fallbackBack!.click());
        expect(goSpy).toHaveBeenCalledWith('m', 'view:v1', -1);
      } finally {
        goSpy.mockRestore();
        await act(async () => {
          resetHistory();
          useTerms.setState({ machines: {} });
        });
      }
    });

    it('forwards line/col and expands ~/ home links clicked in Markdown preview', async () => {
      const hub = new FakeHub();
      hub.machine('m', [], FakeHub.editorLayout('v1'));
      const model = hub.install();
      model.subscribe('m');
      await flush();
      const openSpy = vi.spyOn(actions, 'openView').mockResolvedValue('view:v1');
      const prevMachines = useStore.getState().machines;
      try {
        useStore.setState({
          machines: { ...prevMachines, m: { ...prevMachines.m, info: { ...prevMachines.m?.info, home: '/home/alice' } } as MachineState },
        });
        file = { text: '[code](./app.ts:42:7)\n\n[notes](~/notes.md#L9)\n', size: 46, mtime: 7000 };
        await render('/home/u/docs/README.md', { preview: true });
        await vi.waitFor(() => expect(host.querySelectorAll('.files-md-preview a').length).toBe(2), { timeout: 5000 });
        const [codeLink, homeLink] = [...host.querySelectorAll<HTMLAnchorElement>('.files-md-preview a')];
        await act(async () => void codeLink.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })));
        await flush();
        expect(openSpy).toHaveBeenCalledWith(
          'm',
          expect.objectContaining({ path: '/home/u/docs/app.ts', line: 42, col: 7, preview: true }),
          expect.anything(),
        );
        openSpy.mockClear();
        await act(async () => void homeLink.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })));
        await flush();
        expect(openSpy).toHaveBeenCalledWith(
          'm',
          expect.objectContaining({ path: '/home/alice/notes.md', line: 9, col: 1, preview: true }),
          expect.anything(),
        );
      } finally {
        openSpy.mockRestore();
        await act(async () => {
          model.forget('m');
          useStore.setState({ machines: prevMachines });
        });
      }
    });

    it('pauses audio/video playback when a media pane is hidden (shown=false)', async () => {
      const pauseSpy = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
      try {
        await mount('/home/u/track.mp3', { shown: true });
        expect(host.querySelector('audio')).not.toBeNull();
        expect(host.querySelector('.files-editor-status')).toBeNull();
        pauseSpy.mockClear();
        await mount('/home/u/track.mp3', { focused: false, shown: false });
        expect(pauseSpy).toHaveBeenCalled();
      } finally {
        pauseSpy.mockRestore();
      }
    });
  });

  describe('unsaved Markdown restore, Monaco creation race, and save/reload guards', () => {
    afterEach(() => {
      workingCopies.reset();
      resetViewStates();
    });

    it('restores unsaved Markdown edits in Source mode so Save works, and disposes pendingKept on Revert', async () => {
      keepPanes('v1');
      file = { text: '# Original\n', size: 11, mtime: 7000 };
      await render('/home/u/doc.md');
      // Switch to Source, edit, then switch back to Preview before unmounting.
      await act(async () => button(t('mdpreview.sourceShort'))!.click());
      await flush(2);
      await edit('# Edited\n');
      await act(async () => button(t('mdpreview.previewShort'))!.click());
      await flush();

      // Unmount (tab switch away) and remount: unsaved edit prioritizes Source over saved 'preview'.
      await act(async () => root.unmount());
      root = createRoot(host);
      await render('/home/u/doc.md');
      expect(button(t('mdpreview.sourceShort'))?.getAttribute('aria-checked')).toBe('true');
      expect(editor.model?.getValue()).toBe('# Edited\n');
      expect(host.querySelector('.files-dirty')).not.toBeNull();
      // Save button works and writes the edited content.
      await act(async () => button(t('files.save'))!.click());
      await flush();
      expect(file?.text).toBe('# Edited\n');
      expect(host.querySelector('.files-dirty')).toBeNull();

      // Now edit again, unmount, and hold createEditor while remounting so pendingKept is still pending;
      // clicking Revert must dispose pendingKept so discarded edits never resurrect when Monaco loads.
      await edit('# Discarded\n');
      await act(async () => root.unmount());
      const releaseEditor = holdEditor();

      root = createRoot(host);
      await mount('/home/u/doc.md');
      await flush();
      // Click Revert before Monaco finishes mounting.
      await act(async () => button(t('files.revert'))!.click());
      await flush();
      releaseEditor();
      await flush(2);
      expect(editor.model?.getValue()).toBe('# Edited\n');
      expect(host.querySelector('.files-dirty')).toBeNull();
      // Switching modes never resurrects the discarded edit.
      await act(async () => button(t('mdpreview.previewShort'))!.click());
      await act(async () => button(t('mdpreview.sourceShort'))!.click());
      await flush();
      expect(editor.model?.getValue()).toBe('# Edited\n');
    });

    it('does not create duplicate Monaco editors when showEditor toggles while createEditor is still pending', async () => {
      const spy = vi.mocked(createEditor);
      spy.mockClear();
      const releaseEditor = holdEditor();

      file = { text: '# Race\n', size: 7, mtime: 7000 };
      await render('/home/u/race.md');
      expect(spy).not.toHaveBeenCalled();

      // Toggle source -> preview -> source while the first createEditor is still in flight.
      await act(async () => button(t('mdpreview.sourceShort'))!.click());
      await flush();
      expect(spy).toHaveBeenCalledTimes(1);
      await act(async () => button(t('mdpreview.previewShort'))!.click());
      await act(async () => button(t('mdpreview.sourceShort'))!.click());
      await flush();
      expect(spy).toHaveBeenCalledTimes(1);

      releaseEditor();
      await flush(2);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(editor.model?.getValue()).toBe('# Race\n');
    });

    it('guards save() against concurrent double Cmd+S writes and stale completions after path switch', async () => {
      await render('/home/u/slow.txt');
      await edit('first save');

      // Hold the first write and fire save twice back-to-back: only one write goes out, no false 409.
      const releaseWrite = pause('write');
      const first = nextWrite();
      await act(async () => {
        editor.save!();
        editor.save!();
        await first;
      });
      expect(writes).toHaveLength(1);
      releaseWrite();
      await flush();
      expect(host.querySelector('[data-notice="conflict"]')).toBeNull();
      expect(host.querySelector('.files-dirty')).toBeNull();
      expect(file?.text).toBe('first save');

      // Start another slow save, then switch the mounted pane to another file before it settles.
      await edit('stale write');
      const releaseStale = pause('write');
      const second = nextWrite();
      await act(async () => {
        editor.save!();
        await second;
      });
      expect(writes).toHaveLength(2);
      file = { text: 'other file', size: 10, mtime: 9000 };
      await render('/home/u/other.txt');
      expect(editor.model?.getValue()).toBe('other file');

      // Release the old write: must not overwrite /home/u/other.txt's state or show conflict.
      releaseStale();
      await flush();
      expect(editor.model?.getValue()).toBe('other file');
      expect(host.querySelector('[data-notice="conflict"]')).toBeNull();
      expect(host.querySelector('.files-dirty')).toBeNull();
    });

    it('does not steal DOM focus from an outside element when Monaco finishes lazy-loading, while focusing when focus is unassigned or inside the pane', async () => {
      const outsideTree = document.createElement('div');
      outsideTree.setAttribute('role', 'tree');
      outsideTree.tabIndex = 0;
      document.body.appendChild(outsideTree);
      try {
        // 1. Focus held by an outside element (e.g. File Explorer tree after quickLook):
        //    async Monaco mount must NOT steal focus.
        const releaseFirst = holdEditor();
        outsideTree.focus();
        expect(document.activeElement).toBe(outsideTree);
        focusSpy.mockClear();

        file = { text: 'preview text\n', size: 13, mtime: 7000 };
        await mount('/home/u/preview.txt', { preview: true });
        await flush();
        releaseFirst();
        await flush(2);
        expect(focusSpy).not.toHaveBeenCalled();
        expect(document.activeElement).toBe(outsideTree);

        // 2. Focus on document.body (unassigned): async Monaco mount focuses cleanly.
        outsideTree.blur();
        expect(document.activeElement).toBe(document.body);
        focusSpy.mockClear();
        file = { text: 'body text\n', size: 10, mtime: 8000 };
        await render('/home/u/body.txt', { id: 'v2' });
        expect(focusSpy).toHaveBeenCalledTimes(1);

        // 3. Focus inside the editor pane root (.files-editor): async Monaco mount focuses cleanly.
        const releaseInside = holdEditor();
        focusSpy.mockClear();
        file = { text: 'inside text\n', size: 12, mtime: 9000 };
        await mount('/home/u/inside.txt', { id: 'v3' });
        await flush();
        const paneRoot = host.querySelector<HTMLElement>('.files-editor')!;
        paneRoot.focus();
        expect(document.activeElement).toBe(paneRoot);
        releaseInside();
        await flush(2);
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
