// The file explorer's editor pane ({view: {plugin: 'files', kind: 'editor',
// path, preview}}): a text file of the pane's machine in Monaco, a first-class
// Markdown preview/split/source view for .md/.mdx/.markdown files, or an
// image, video, audio file or PDF as Quick Look shows it. A preview (a single
// click in the tree, or Cmd/Ctrl+click on a terminal link) is replaced by the
// next one until it is kept: by a double click, the pin button or the first
// edit. Cmd+S (Ctrl+S) saves it, with the size and modification time it was
// loaded with: a file changed since (by a program, another page) is not
// overwritten; the pane offers to load it again or to overwrite it. While the
// text has no unsaved changes, a change on disk loads it again by itself, as
// an edit that undo takes back; typing meanwhile keeps the text and offers the
// change. Binary files, text that is not UTF-8 and files over MAX_SIZE offer a
// download, and a SQLite database (by its header) the database viewer in the
// pane's place; a UTF-8 byte order mark is kept. A view-only page edits nothing.
//
// Loaded files are cached (fileCache.ts) and kept panes stay mounted across
// tab switches (keptPanes.ts) so returning to an already-opened file never
// flashes "Loading..." and only revalidates silently in the background.

import { useCallback, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { create as createStore } from 'zustand';
import { saveHandlers } from '../saveKey';
import {
  Code as CodeIcon,
  Columns2,
  Copy,
  Download,
  ExternalLink,
  Eye,
  FileDiff,
  FolderTree,
  Link,
  Pin,
  RotateCcw,
  Save,
  WrapText,
} from 'lucide-react';
import { plainFailure } from '../../lib/api';
import { FileCode, fileUrl, versionOf } from '../../lib/files';
import { canDownload, startDownload } from '../../download';
import { APP_SLUG } from '../../brand';
import { loadPref, savePref, useStore } from '../../state/store';
import { terms, useTerms } from '../../state/terms';
import * as L from '../../term/layout';
import { t } from '../../i18n';
import { isMac, keyLabel } from '../../keys';
import { openMenu, type MenuEntry } from '../../contextMenu';
import { PaneFindBar } from '../../components/FindBar';
import { highlightDomMatches } from '../../components/domFind';
import { paneFindKey, useFindTarget } from '../../findTarget';
import { compileFindQuery } from '../../vt/find';
import { rangeAnchor, selectionMenuItems, selectionWithin } from '../../selectionActions';
import { useSettings } from '../../settings';
import { openWebLink } from '../../terminal/openLink';
import { keepEdit, keptEdit, takeEdit, useUnsaved, type KeptEdit } from '../../unsaved';
import type { PaneViewProps } from '../api';
import { createEditor, setLanguage, type CodeEditor, type EditorViewState, type Monaco, type TextModel } from '../monaco';
import { ConflictError, errorText, FilesError, filesApi, type Entry } from './api';
import { CursorStatus } from './CursorStatus';
import { copyText, keepEditor, loadRevealable, openEditor, reveal, revealEntries } from './ops';
import { lineChanges, quickDiff, type LineChange } from './quickDiff';
import { useDecorationVersion } from './decorations';
import { followFile, isPushed, noteFile, onPushChange } from './gone';
import { startPolling } from './poller';
import { parentOf } from './tree';
import {
  dedupLoad,
  dropCachedFile,
  dropInflightFile,
  getCachedFile,
  putCachedFile,
  resetFileCache,
  REVALIDATE_MS,
  touchCachedFile,
} from './fileCache';
import { isMediaPath, MediaView } from '../../components/PreviewPane';
import { docViewState, resetDocViewState, type CodeDocViewState, type MarkdownDocViewState } from '../../lib/docViewState';
import { isMarkdownPath, safeLink } from '../../markdown/links';
import { Markdown } from '../../markdown/Markdown';
import {
  collectSyncAnchors,
  createMarkdownScrollSync,
  DEFAULT_SYNC_LOCK_MS,
  getEditorTopLine,
  lineToPreviewScrollTop,
  previewScrollTopToLine,
  setEditorTopLine,
  type MarkdownScrollSync,
} from '../../markdown/scrollSync';
import { isMixed, restoreEols, useMixedLineEndings } from '../../eol';
import { hasSqliteHeader, sniffSqliteFile } from '../databases/sqliteFile';
import { SqliteNote } from './SqliteNote';
import './files.css';

export { isMarkdownPath, resetFileCache };

/** The browser's key of the override of soft-wrapping (useWordWrapPref). */
const WORD_WRAP_PREF = 'files.wordWrap';

/** Browser-local override for soft-wrapping in the file explorer's Monaco editor;
 * null falls back to the `files.wordWrap` hub setting. */
const useWordWrapPref = createStore<{ override: boolean | null }>(() => ({
  override: loadPref<boolean | null>(WORD_WRAP_PREF, null),
}));

/** Toggles soft-wrap in every open editor pane and remembers it in this browser. */
export function setWordWrap(on: boolean) {
  savePref(WORD_WRAP_PREF, on);
  useWordWrapPref.setState({ override: on });
}

/** Clears the in-memory word-wrap override (for tests). */
export function resetWordWrapPref() {
  useWordWrapPref.setState({ override: null });
}

function useWordWrap(): boolean {
  const override = useWordWrapPref((s) => s.override);
  const setting = useSettings((s) => s.values['files.wordWrap']?.value === true);
  return override ?? setting;
}

/** The largest file the editor opens (matches the hub's streaming 32 MiB write limit). */
export const MAX_SIZE = 32 << 20;
/** How often an open file is checked for changes on disk. */
export const CHECK_MS = 5000;

/** View modes for Markdown files in the editor pane. */
export type MarkdownMode = 'preview' | 'split' | 'source';

/** The key that turns a Markdown file's preview on and off, VS Code's:
 * Cmd+Shift+V on macOS, Ctrl+Shift+V elsewhere. Like the save chord
 * (saveKey.ts) it is the pane's own, never bound app-wide, so terminals
 * keep it. */
export const PREVIEW_KEY = isMac ? 'cmd+shift+v' : 'ctrl+shift+v';

/** Whether a key event is PREVIEW_KEY. */
export function isPreviewChord(ev: Pick<KeyboardEvent, 'key' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey'>, mac = isMac): boolean {
  const mod = mac ? ev.metaKey && !ev.ctrlKey : ev.ctrlKey && !ev.metaKey;
  return mod && ev.shiftKey && !ev.altKey && ev.key.toLowerCase() === 'v';
}

/** A file's size and modification time as the editor loaded or saved it;
 * bom: it starts with a UTF-8 byte order mark, which the editor does not
 * show and a save writes back. */
export interface Version {
  size: number;
  mtime: number;
  bom?: boolean;
}

/** The UTF-8 byte order mark, as text. */
const BOM = '\ufeff';

/** A file's state on disk as a key: what Keep Editing dismissed. */
const diskKey = (e: Pick<Entry, 'exists' | 'size' | 'mtime'>) => (e.exists ? `${e.size}:${e.mtime}` : 'gone');

/** Why a file could not be read, from the status of /file and its code
 * (404 is a file not there yet, not a failure). */
function readFailure(r: Response): string {
  if (r.status === 403) return t('files.error.denied');
  if (r.status === 502 || r.status === 504) return t('files.error.transport');
  return t('files.readFailed', { error: errorText(plainFailure(r)) });
}

/** The line end Monaco gives a model of text (its text buffer's rule):
 * CRLF when more than half the line ends have a CR; undefined without one. */
export function eolOf(text: string): '\n' | '\r\n' | undefined {
  let all = 0;
  let cr = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 13) {
      all++;
      cr++;
      if (text.charCodeAt(i + 1) === 10) i++;
    } else if (c === 10) all++;
  }
  if (all === 0) return undefined;
  return cr > all / 2 ? '\r\n' : '\n';
}

/** Puts text in model. Into text it showed already, as one edit of the
 * part that changed (the cursor stays, undo takes it back), a change of
 * the line ends as another; a new model just takes it. A model that holds
 * the text already (with its line ends made one kind) stays as it is:
 * setValue would drop its undo history, which Monaco gives a model made
 * again with the same text. */
export function applyText(monaco: Monaco, model: TextModel, text: string, edit: boolean) {
  const eol = eolOf(text);
  if (edit && eol && eol !== model.getEOL()) {
    model.pushStackElement();
    model.pushEOL(eol === '\r\n' ? monaco.editor.EndOfLineSequence.CRLF : monaco.editor.EndOfLineSequence.LF);
  }
  const want = text.replace(/\r\n|\r|\n/g, model.getEOL());
  const old = model.getValue();
  if (old === want) return;
  if (!edit) return model.setValue(text);
  text = want;
  const max = Math.min(old.length, text.length);
  let a = 0;
  while (a < max && old.charCodeAt(a) === text.charCodeAt(a)) a++;
  let b = 0;
  while (b < max - a && old.charCodeAt(old.length - 1 - b) === text.charCodeAt(text.length - 1 - b)) b++;
  // Not inside a surrogate pair or a CRLF.
  const high = (c: number) => c >= 0xd800 && c <= 0xdbff;
  if (a > 0 && (high(old.charCodeAt(a - 1)) || old[a - 1] === '\r')) a--;
  const end = old.length - b;
  if (b > 0 && (high(old.charCodeAt(end - 1)) || (old[end] === '\n' && old[end - 1] === '\r'))) b--;
  const from = model.getPositionAt(a);
  const to = model.getPositionAt(old.length - b);
  model.pushStackElement();
  model.pushEditOperations(
    [],
    [{ range: new monaco.Range(from.lineNumber, from.column, to.lineNumber, to.column), text: text.slice(a, text.length - b) }],
    () => null,
  );
  model.pushStackElement();
}

export { versionOf } from '../../lib/files';

/** What the editor found in a file of machine m: text to edit, none there
 * yet, or why it shows a note instead. A file that is not text, or too large
 * to edit, says whether it is a SQLite database by its first bytes: the
 * editor then offers the database viewer (SqliteNote.tsx). */
export type Loaded =
  | { kind: 'text'; text: string; version: Version }
  | { kind: 'missing' }
  | { kind: 'binary' | 'tooLarge'; sqlite: boolean }
  | { kind: 'notUtf8' | 'isDir' }
  | { kind: 'error'; message: string };

/** A file too large to edit, whose header alone is read (for SQLite's). */
const tooLarge = async (m: string, path: string, signal?: AbortSignal): Promise<Loaded> => ({
  kind: 'tooLarge',
  sqlite: await sniffSqliteFile(m, path, signal),
});

/** Reads a file for the editor in a single HTTP request (passing max_size so
 * the hub rejects oversized files with 413 without streaming them, and checking
 * Content-Length as a fallback). Only 404 is missing; any other failure is an
 * error, never an empty new file. */
export async function loadText(m: string, path: string, signal?: AbortSignal): Promise<Loaded> {
  const url = `${fileUrl(m, path)}&max_size=${MAX_SIZE}`;
  const r = await fetch(url, signal ? { cache: 'no-store', signal } : { cache: 'no-store' });
  if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');
  if (r.status === 404) return { kind: 'missing' };
  if (r.status === 413) return tooLarge(m, path, signal);
  if (!r.ok) {
    if (plainFailure(r).code === FileCode.IsDir) return { kind: 'isDir' };
    return { kind: 'error', message: readFailure(r) };
  }
  const declared = Number(r.headers.get('Content-Length') ?? 0);
  if (declared > MAX_SIZE) {
    void r.body?.cancel?.().catch(() => {});
    return tooLarge(m, path, signal);
  }
  const version = versionOf(r.headers.get('ETag'));
  const buf = new Uint8Array(await r.arrayBuffer());
  if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');
  if (buf.byteLength > MAX_SIZE) return { kind: 'tooLarge', sqlite: hasSqliteHeader(buf) };
  if (buf.subarray(0, 8000).includes(0)) return { kind: 'binary', sqlite: hasSqliteHeader(buf) };
  let text: string;
  try {
    // The byte order mark stays in the text here, to be taken off below.
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buf);
  } catch {
    return { kind: 'notUtf8' };
  }
  const bom = text.startsWith(BOM);
  return { kind: 'text', text: bom ? text.slice(1) : text, version: { ...(version ?? { size: buf.length, mtime: 0 }), bom } };
}

/** Ref-counted abort controllers for in-flight cold loads so concurrent panes
 * opening the same file share one fetch while switching away from the last
 * consumer aborts stale multi-MiB transfers cleanly. */
const activeLoads = new Map<string, { ac: AbortController; refs: number }>();

function acquireLoad(m: string, path: string): { promise: Promise<Loaded>; release: () => void } {
  const k = `${m}\n${path}`;
  let entry = activeLoads.get(k);
  if (!entry || entry.ac.signal.aborted) {
    entry = { ac: new AbortController(), refs: 0 };
    activeLoads.set(k, entry);
  }
  const current = entry;
  let settled = false;
  current.refs++;
  const promise = dedupLoad(m, path, () => loadText(m, path, current.ac.signal)).finally(() => {
    settled = true;
    if (activeLoads.get(k) === current) activeLoads.delete(k);
  });
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    current.refs--;
    if (!settled && current.refs <= 0 && activeLoads.get(k) === current) {
      activeLoads.delete(k);
      dropInflightFile(m, path);
      current.ac.abort();
    }
  };
  return { promise, release };
}

/** Tells gone.ts what a load found: a file there, or none (404); a file
 * that could not be read says nothing. */
function noteLoaded(m: string, path: string, r: Loaded) {
  if (r.kind === 'missing') noteFile(m, path, false);
  else if (r.kind !== 'error') noteFile(m, path, true);
}

type Status =
  | { kind: 'loading' }
  | { kind: 'ready' }
  // disk: the file's state on disk (diskKey) when it is known.
  | { kind: 'conflict'; removed: boolean; disk?: string }
  | Exclude<Loaded, { kind: 'text' }>;

/** Shows line (1-based) and col of the editor's file in the middle of the
 * view, with the cursor there; when endLine >= line is also given, selects the
 * target range (e.g. `file.yaml:17-20`). Monaco keeps places past the end
 * within the document. */
export function revealAt(
  editor: Pick<CodeEditor, 'setPosition' | 'revealLineInCenter'> &
    Partial<Pick<CodeEditor, 'setSelection' | 'revealRangeInCenter' | 'getModel'>>,
  line: number,
  col = 1,
  endLine?: number,
  endCol?: number,
) {
  const startLine = Math.max(1, Math.floor(line));
  const startCol = Math.max(1, Math.floor(col));
  editor.setPosition({ lineNumber: startLine, column: startCol });
  if (typeof endLine === 'number' && endLine >= startLine) {
    const model = editor.getModel?.();
    const maxLine = model?.getLineCount?.();
    const clampedEnd = maxLine ? Math.min(Math.floor(endLine), maxLine) : Math.floor(endLine);
    const targetEndCol = typeof endCol === 'number' && endCol > 0 ? Math.floor(endCol) : (model?.getLineMaxColumn?.(clampedEnd) ?? 1);
    const range = {
      startLineNumber: startLine,
      startColumn: startCol,
      endLineNumber: Math.max(startLine, clampedEnd),
      endColumn: Math.max(1, targetEndCol),
    };
    editor.setSelection?.(range);
    if (editor.revealRangeInCenter) editor.revealRangeInCenter(range);
    else editor.revealLineInCenter(startLine);
    return;
  }
  editor.revealLineInCenter(startLine);
}

export function EditorPane(props: PaneViewProps) {
  const path = String(props.view.path ?? '');
  // Another component for media, so that the text editor's state starts
  // afresh when a preview pane turns from one kind to the other.
  return isMediaPath(path) ? <MediaFile {...props} /> : <TextEditor {...props} />;
}

/** The editor bar: the file's state and the pane's tools, a pin for a
 * preview (the pane's header has the file's name and path). */
function EditorBar({ m, pane, view, children }: Pick<PaneViewProps, 'm' | 'pane' | 'view'> & { children?: React.ReactNode }) {
  const path = String(view.path ?? '');
  const viewOnly = useStore((s) => s.viewOnly);
  // Whether the pane's menus offer Reveal in Finder.
  useEffect(() => loadRevealable(m), [m]);
  return (
    <div className="files-editor-bar">
      {children}
      {view.preview === true && !viewOnly && (
        <button className="icon" title={t('files.keep')} aria-label={t('files.keep')} onClick={() => keepEditor(m, pane)}>
          <Pin />
        </button>
      )}
      <button className="icon" title={t('files.reveal')} aria-label={t('files.reveal')} onClick={() => reveal(m, path)}>
        <FolderTree />
      </button>
    </div>
  );
}

/** An image, video, audio file or PDF. */
function MediaFile({ m, pane, view, focused, shown = true }: PaneViewProps) {
  const path = String(view.path ?? '');
  return (
    <div className="files-editor" data-autofocus tabIndex={-1} onMouseDown={() => !focused && terms.mutate(m, (l) => L.focusPane(l, pane))}>
      <EditorBar m={m} pane={pane} view={view}>
        <span className="spacer" />
        {canDownload(m) && (
          <button
            className="icon"
            title={t('preview.download')}
            aria-label={t('preview.download')}
            onClick={() => startDownload(m, [path])}
          >
            <Download />
          </button>
        )}
      </EditorBar>
      <div className="preview-body">
        <MediaView m={m} path={path} pane={pane} shown={shown} />
      </div>
    </div>
  );
}

/** How long after a keystroke the quick diff is computed again. */
const DIFF_DELAY_MS = 250;

/** The editor's quick diff: bars in the gutter and the overview ruler
 * where the text (unsaved changes included) differs from version
 * control's, as VS Code shows them; the number of changed places. */
function useQuickDiff(
  m: string,
  path: string,
  ed: React.RefObject<{ editor: CodeEditor; monaco: Monaco } | undefined>,
  ready: boolean,
  editorTick: number,
) {
  const version = useDecorationVersion((s) => s.v);
  const original = useRef<string | undefined>(undefined);
  const [changes, setChanges] = useState<LineChange[]>([]);
  const timer = useRef<number | undefined>(undefined);

  const compute = useCallback(() => {
    const text = ed.current?.editor.getValue();
    setChanges(original.current === undefined || text === undefined ? [] : lineChanges(original.current, text));
  }, [ed]);

  useEffect(() => quickDiff()?.follow(m, path), [m, path]);
  useEffect(() => {
    if (!ready || !ed.current) return;
    let cancelled = false;
    const p = quickDiff()?.original(m, path) ?? Promise.resolve(undefined);
    p.catch(() => undefined).then((text) => {
      if (cancelled) return;
      original.current = text;
      compute();
    });
    return () => {
      cancelled = true;
    };
  }, [m, path, ready, editorTick, version, compute, ed]);

  // Again after edits, once typing pauses.
  useEffect(() => {
    const e = ed.current?.editor;
    if (!ready || !e) return;
    const sub = e.onDidChangeModelContent(() => {
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(compute, DIFF_DELAY_MS);
    });
    return () => {
      sub.dispose();
      window.clearTimeout(timer.current);
    };
  }, [ready, editorTick, ed, compute]);

  // The decorations.
  useEffect(() => {
    const c = ed.current;
    if (!c || !ready || changes.length === 0) return;
    const style = getComputedStyle(document.documentElement);
    const color = (kind: string) => style.getPropertyValue(`--ds-git-${kind}`).trim() || '#888888';
    const { monaco, editor } = c;
    const lane = monaco.editor.OverviewRulerLane.Left;
    const collection = editor.createDecorationsCollection(
      changes.map((ch) => {
        const kind = ch.kind === 'deleted' ? 'deleted' : ch.kind === 'added' ? 'added' : 'modified';
        const [start, end] = ch.kind === 'deleted' ? [Math.max(ch.after, 1), Math.max(ch.after, 1)] : [ch.start, ch.end];
        return {
          range: new monaco.Range(start, 1, end, 1),
          options: {
            isWholeLine: true,
            linesDecorationsClassName: `qd-${kind}${ch.kind === 'deleted' && ch.after === 0 ? ' qd-top' : ''}`,
            overviewRuler: { color: color(kind), position: lane },
          },
        };
      }),
    );
    return () => collection.clear();
  }, [changes, ready, editorTick, ed]);

  return changes.length;
}

/** An editor's unsaved text while its pane's component is not mounted. */
interface KeptText extends KeptEdit {
  path: string;
  model: TextModel;
  version: Version | undefined;
  savedAt: number;
  /** The text as loaded or saved (its line endings, eol.ts). */
  raw: string;
}

export const MAX_VIEW_STATES = 64;
let unfollowTerms: (() => void) | undefined;
let unfollowStore: (() => void) | undefined;

function paneGone(m: string, pane: string, machines = useTerms.getState().machines): boolean {
  const known = useStore.getState().machines;
  if (!known[m] && Object.keys(known).length > 0) return true;
  const layout = machines[m]?.layout;
  return !!layout && !layout.workspaces.some((ws) => ws.tabs.some((tb) => L.tabPanes(tb).includes(pane)));
}

function syncViewWatch() {
  if (docViewState.tier1Size > 0) {
    unfollowTerms ??= useTerms.subscribe((s) => dropGoneViewStates(s.machines));
    unfollowStore ??= useStore.subscribe(() => dropGoneViewStates());
  } else {
    unfollowTerms?.();
    unfollowTerms = undefined;
    unfollowStore?.();
    unfollowStore = undefined;
  }
}

function codeStateFromViewState(state: EditorViewState): CodeDocViewState {
  const vs = (state as { viewState?: { scrollTop?: number; scrollLeft?: number } } | undefined)?.viewState;
  const pos = (state as { cursorState?: Array<{ position?: { lineNumber?: number; column?: number } }> } | undefined)?.cursorState?.[0]
    ?.position;
  const scrollTop = typeof vs?.scrollTop === 'number' && Number.isFinite(vs.scrollTop) && vs.scrollTop >= 0 ? vs.scrollTop : 0;
  const scrollLeft = typeof vs?.scrollLeft === 'number' && Number.isFinite(vs.scrollLeft) && vs.scrollLeft >= 0 ? vs.scrollLeft : 0;
  const line = typeof pos?.lineNumber === 'number' && Number.isInteger(pos.lineNumber) && pos.lineNumber >= 1 ? pos.lineNumber : undefined;
  const col = typeof pos?.column === 'number' && Number.isInteger(pos.column) && pos.column >= 1 ? pos.column : undefined;
  return {
    kind: 'code',
    scrollTop,
    scrollLeft,
    ...(line !== undefined ? { line } : {}),
    ...(col !== undefined ? { col } : {}),
    viewState: state,
  };
}

function readLiveCodeState(editor: CodeEditor): CodeDocViewState {
  const rawTop = editor.getScrollTop?.();
  const rawLeft = editor.getScrollLeft?.();
  const pos = editor.getPosition?.();
  const scrollTop = typeof rawTop === 'number' && Number.isFinite(rawTop) && rawTop >= 0 ? rawTop : 0;
  const scrollLeft = typeof rawLeft === 'number' && Number.isFinite(rawLeft) && rawLeft >= 0 ? rawLeft : 0;
  const line = pos && Number.isInteger(pos.lineNumber) && pos.lineNumber >= 1 ? pos.lineNumber : undefined;
  const col = pos && Number.isInteger(pos.column) && pos.column >= 1 ? pos.column : undefined;
  return {
    kind: 'code',
    scrollTop,
    scrollLeft,
    ...(line !== undefined ? { line } : {}),
    ...(col !== undefined ? { col } : {}),
  };
}

export function keepViewState(m: string, pane: string, path: string, state: EditorViewState, flush = false) {
  const codeState = codeStateFromViewState(state);
  if (paneGone(m, pane)) {
    docViewState.deletePane(m, pane);
    // Keep the compact serializable subset in Tier 2 so reopening this path
    // later or after an app reload restores scroll & cursor position.
    docViewState.set({ m, path }, codeState, { tier1: false, tier2: true, flush });
    syncViewWatch();
    return;
  }
  docViewState.deletePane(m, pane);
  docViewState.set({ m, pane, path }, codeState, { tier1: true, tier2: true, flush });
  syncViewWatch();
}

export function keptViewState(m: string, pane: string, path: string): EditorViewState | undefined {
  return docViewState.getTier1(m, pane, path, 'code')?.viewState;
}

export function takeViewState(m: string, pane: string, path: string): EditorViewState | undefined {
  const entry = docViewState.takeTier1(m, pane, path, 'code');
  const prefix = `${m}\0${pane}\0`;
  const exact = `${prefix}${path}`;
  for (const k of docViewState.tier1Keys()) {
    if (k.startsWith(prefix) && k !== exact) {
      docViewState.deletePane(m, pane);
      break;
    }
  }
  syncViewWatch();
  return entry?.viewState;
}

export function dropViewState(m: string, pane: string) {
  if (docViewState.deletePane(m, pane)) syncViewWatch();
}

function keepMarkdownState(m: string, pane: string, path: string, state: Omit<MarkdownDocViewState, 'kind'>, flush = false) {
  const full: MarkdownDocViewState = { kind: 'markdown', ...state };
  if (paneGone(m, pane)) {
    docViewState.deletePane(m, pane);
    docViewState.set({ m, path }, full, { tier1: false, tier2: true, flush });
    syncViewWatch();
    return;
  }
  docViewState.set({ m, pane, path }, full, { tier1: true, tier2: true, flush });
  syncViewWatch();
}

export function keptMarkdownMode(m: string, pane: string, path: string): MarkdownMode | undefined {
  return docViewState.get({ m, pane, path }, 'markdown')?.mode;
}

function keptMarkdownState(m: string, pane: string, path: string): MarkdownDocViewState | undefined {
  return docViewState.get({ m, pane, path }, 'markdown');
}

export function dropGoneViewStates(machines = useTerms.getState().machines) {
  if (docViewState.prunePanes((m, pane) => paneGone(m, pane, machines))) syncViewWatch();
}

export function resetViewStates() {
  for (const entry of activeLoads.values()) entry.ac.abort();
  activeLoads.clear();
  resetDocViewState();
  resetFileCache();
  syncViewWatch();
}

function defaultMdMode(m: string, pane: string, path: string, hasLine: boolean, hasKept: boolean): MarkdownMode {
  if (hasLine) return 'source';
  const saved = keptMarkdownMode(m, pane, path);
  if (hasKept) return saved === 'split' ? 'split' : 'source';
  return saved ?? 'preview';
}

function TextEditor({ m, pane, view, focused, shown: paneShown = true }: PaneViewProps) {
  const path = String(view.path ?? '');
  const isMarkdown = isMarkdownPath(path);
  const hasLineTarget = typeof view.line === 'number' && view.line > 0;
  const viewOnly = useStore((s) => s.viewOnly);
  const wordWrap = useWordWrap();
  const wordWrapRef = useRef(wordWrap);
  wordWrapRef.current = wordWrap;
  // A file that mixes line endings (eol.ts): Monaco shows one kind; a
  // save keeps each line's own (keep), writes Monaco's (unify), or the
  // file is not edited (readOnly).
  const eolMode = useMixedLineEndings();
  const [mixed, setMixed] = useState(false);
  /** The text as loaded or saved, whose line endings a save keeps. */
  const raw = useRef('');
  const locked = viewOnly || (mixed && eolMode === 'readOnly');
  const rootRef = useRef<HTMLDivElement>(null);
  const host = useRef<HTMLDivElement>(null);
  const previewRef = useRef<HTMLDivElement>(null);
  const ed = useRef<{ editor: CodeEditor; monaco: Monaco }>(undefined);
  /** Bumped whenever Monaco attaches for the current file so hooks (quick diff, reveal) sync. */
  const [editorTick, setEditorTick] = useState(0);
  /** The version on disk the text was loaded or saved as; undefined for a
   * file not there yet. */
  const version = useRef<Version | undefined>(undefined);
  const savedAt = useRef(0);
  const lastChecked = useRef(0);
  const previewScrollTop = useRef(0);

  // Hydrate synchronously from kept unsaved edit or fileCache so switching back
  // to an opened file tab NEVER flashes "Loading..." even if the component remounted.
  const initialKept = keptEdit<KeptText>(m, pane);
  const initialHasKept = initialKept?.path === path;
  const initialCached = initialHasKept ? undefined : getCachedFile(m, path);
  const [status, setStatus] = useState<Status>(() => (initialHasKept || initialCached ? { kind: 'ready' } : { kind: 'loading' }));
  const [content, setContent] = useState<string>(() =>
    initialHasKept ? initialKept.model.getValue() : initialCached ? initialCached.text : '',
  );
  const deferredContent = useDeferredValue(content);
  const [mdMode, setMdMode] = useState<MarkdownMode>(() =>
    isMarkdown ? defaultMdMode(m, pane, path, hasLineTarget, initialHasKept) : 'source',
  );
  const mdModeRef = useRef(mdMode);
  mdModeRef.current = mdMode;
  /** The mode PREVIEW_KEY goes back to from the preview: the last one with
   * the source shown. */
  const editMode = useRef<MarkdownMode>(mdMode === 'preview' ? 'source' : mdMode);
  if (mdMode !== 'preview') editMode.current = mdMode;
  const currentKey = `${m}\n${pane}\n${path}`;
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const statusRef = useRef(status);
  statusRef.current = status;
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  const savingRef = useRef(false);
  /** The (m, pane, path) key whose text and mdMode are synced and ready for Effect 2. */
  const [loadedKey, setLoadedKey] = useState<string | null>(null);
  const pendingKept = useRef<KeptText | undefined>(undefined);
  const loadKeyRef = useRef('');
  const [retry, setRetry] = useState(0);
  const machineStatus = useStore((s) => s.machines[m]?.status);
  const prevMachine = useRef({ m, status: machineStatus });
  const paneShownRef = useRef(paneShown);
  paneShownRef.current = paneShown;
  const focusedRef = useRef(focused);
  focusedRef.current = focused;
  const canFocusEditor = () => {
    const active = document.activeElement;
    return !active || active === document.body || active === document.documentElement || !!rootRef.current?.contains(active);
  };

  const markClean = () => {
    const e = ed.current?.editor;
    savedAt.current = e?.getModel()?.getAlternativeVersionId() ?? 0;
    setDirty(false);
  };

  /** The model a text was shown in: the next text is an edit of it. */
  const shown = useRef<TextModel | undefined>(undefined);
  /** The file starts with a byte order mark, which a save writes back. */
  const bom = useRef(false);
  /** The state on disk Keep Editing dismissed (diskKey): the bar comes back
   * only for a newer change. */
  const dismissed = useRef<string | undefined>(undefined);

  const showText = useCallback(
    (text: string, v: Version | undefined) => {
      const droppedKept = pendingKept.current;
      pendingKept.current = undefined;
      droppedKept?.dispose();
      version.current = v;
      bom.current = !!v?.bom;
      raw.current = text;
      lastChecked.current = Date.now();
      setMixed(isMixed(text));
      setContent(text);
      dismissed.current = undefined;
      if (v) putCachedFile(m, path, text, v, lastChecked.current);
      const c = ed.current;
      const model = c?.editor.getModel() ?? undefined;
      if (c && model) {
        applyText(c.monaco, model, text, shown.current === model);
        setLanguage(c.monaco, model, path);
      }
      shown.current = model;
      markClean();
      setStatus({ kind: 'ready' });
      setLoadedKey(currentKey);
    },
    [m, path, currentKey],
  );

  const reloadAbort = useRef<AbortController | undefined>(undefined);

  /** Loads the file (again). In the background (the file changed on disk
   * while the text had no changes), typing meanwhile wins: the text stays
   * and the bar offers the change. */
  const reload = useCallback(
    async (background = false) => {
      reloadAbort.current?.abort();
      const ac = new AbortController();
      reloadAbort.current = ac;
      const model = background ? ed.current?.editor.getModel() : undefined;
      const at = model?.getVersionId();
      const r = await loadText(m, path, ac.signal).catch((e): Loaded => ({ kind: 'error', message: errorText(e) }));
      if (reloadAbort.current === ac) reloadAbort.current = undefined;
      if (ac.signal.aborted || loadKeyRef.current !== currentKey) return r;
      noteLoaded(m, path, r);
      if (background) {
        if (savingRef.current) return r;
        const nowModel = ed.current?.editor.getModel();
        let edited = false;
        if (model) {
          if (nowModel !== model) return r; // closed meanwhile
          edited = model.getVersionId() !== at;
        } else {
          edited =
            dirtyRef.current ||
            (!!nowModel && nowModel.getAlternativeVersionId() !== savedAt.current) ||
            (!!pendingKept.current && pendingKept.current.model.getAlternativeVersionId() !== pendingKept.current.savedAt);
        }
        if (edited) {
          if (r.kind === 'text' || r.kind === 'missing') {
            const disk = r.kind === 'text' ? diskKey({ exists: true, ...r.version }) : 'gone';
            if (disk !== dismissed.current) setStatus({ kind: 'conflict', removed: r.kind === 'missing', disk });
          }
          return r;
        }
      }
      if (r.kind === 'text') showText(r.text, r.version);
      else if (r.kind === 'missing') {
        dropCachedFile(m, path);
        showText('', undefined);
      } else {
        dropCachedFile(m, path);
        setStatus(r);
      }
      return r;
    },
    [m, path, currentKey, showText],
  );

  const save = useCallback(
    async (force = false) => {
      if (savingRef.current || locked) return false;
      const e = ed.current?.editor;
      const model = e?.getModel() ?? pendingKept.current?.model;
      if (!model) return false;
      const currentValue = model.getValue();
      const body = eolMode === 'keep' ? restoreEols(raw.current, currentValue) : currentValue;
      const wroteBom = bom.current;
      const text = (wroteBom ? BOM : '') + body;
      const at = model.getAlternativeVersionId();
      savingRef.current = true;
      setSaving(true);
      try {
        const r = await filesApi.write(m, path, text, force ? 'force' : (version.current ?? 'new'));
        noteFile(m, path, true);
        const nextVersion = r.entry ? { size: r.entry.size, mtime: r.entry.mtime, bom: wroteBom } : undefined;
        const now = Date.now();
        if (nextVersion) putCachedFile(m, path, body, nextVersion, now);
        if (loadKeyRef.current !== currentKey) return true;
        if (nextVersion) version.current = nextVersion;
        raw.current = body;
        lastChecked.current = now;
        if (!nextVersion && version.current) putCachedFile(m, path, body, version.current, now);
        setMixed(isMixed(body));
        dismissed.current = undefined;
        savedAt.current = at;
        if (pendingKept.current?.model === model) {
          pendingKept.current.savedAt = at;
          pendingKept.current.version = version.current;
          pendingKept.current.raw = body;
        }
        setDirty(model.getAlternativeVersionId() !== at);
        setStatus({ kind: 'ready' });
        return true;
      } catch (err) {
        if (loadKeyRef.current !== currentKey) return false;
        if (err instanceof ConflictError) setStatus({ kind: 'conflict', removed: !err.current.exists, disk: diskKey(err.current) });
        else {
          // A write that stopped partway changed the file: saving again
          // overwrites it, whatever it holds now.
          const again =
            err instanceof FilesError && err.code === 'partial_write'
              ? { label: t('files.saveAgain'), run: () => void saveRef.current(true) }
              : undefined;
          useStore.getState().toast(t('files.saveFailed', { error: errorText(err) }), again, undefined, 'error');
        }
        return false;
      } finally {
        if (loadKeyRef.current === currentKey) {
          savingRef.current = false;
          setSaving(false);
        }
      }
    },
    [m, path, currentKey, locked, eolMode],
  );
  const saveRef = useRef(save);
  saveRef.current = save;
  const saveKeys = useMemo(() => saveHandlers(() => saveRef.current()), []);
  // The first edit keeps a preview open, as in VS Code.
  useEffect(() => {
    if (dirty && view.preview === true) keepEditor(m, pane);
  }, [dirty, view.preview, m, pane]);
  // Closing the pane with changes not saved asks first (unsaved.ts).
  useUnsaved(m, pane, dirty, path.slice(path.lastIndexOf('/') + 1) || path, () => saveRef.current());

  /** Lightweight stat check against disk: reloads silently if clean and changed,
   * shows conflict bar if dirty and changed, never flashes "Loading...". */
  const checkDisk = useCallback(async () => {
    if (savingRef.current) return;
    const ms = useStore.getState().machines[m]?.status;
    if (ms && ms !== 'ready') return;
    const [e] = await filesApi.stat(m, [path]);
    if (loadKeyRef.current !== currentKey) return;
    if (!e || e.error) return;
    lastChecked.current = Date.now();
    noteFile(m, path, e.exists);
    const v = version.current;
    const same = v ? e.exists && e.size === v.size && e.mtime === v.mtime : !e.exists;
    const now = statusRef.current;
    const disk = diskKey(e);
    if (now.kind === 'conflict') {
      if (same) {
        touchCachedFile(m, path, lastChecked.current);
        setStatus({ kind: 'ready' });
      } else if (now.disk !== disk) setStatus({ kind: 'conflict', removed: !e.exists, disk });
      return;
    }
    if (same) {
      touchCachedFile(m, path, lastChecked.current);
      return;
    }
    if (dirtyRef.current) {
      if (disk !== dismissed.current) setStatus({ kind: 'conflict', removed: !e.exists, disk });
    } else if (e.exists) {
      await reload(true);
    } else {
      dropCachedFile(m, path);
    }
  }, [m, path, currentKey, reload]);

  const pendingViewState = useRef<EditorViewState | undefined>(undefined);
  const pendingCodeFallback = useRef<CodeDocViewState | undefined>(undefined);
  const editorCleanup = useRef<(() => void) | undefined>(undefined);
  const eolModeRef = useRef(eolMode);
  eolModeRef.current = eolMode;
  const contentRef = useRef(content);
  contentRef.current = content;
  const hasLineTargetRef = useRef(hasLineTarget);
  hasLineTargetRef.current = hasLineTarget;
  const mdTopLineRef = useRef(1);
  const mdSyncRef = useRef<MarkdownScrollSync | undefined>(undefined);
  const pendingMdSyncRef = useRef<
    | {
        preview?: boolean;
        source?: boolean;
        line: number;
        fallbackPreviewScrollTop?: number;
        fallbackSourceScrollTop?: number;
      }
    | undefined
  >(undefined);
  const suppressPreviewUntilRef = useRef(0);
  const suppressSourceUntilRef = useRef(0);

  const nowMs = () => (typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now());
  const totalSourceLines = () => Math.max(1, ed.current?.editor.getModel?.()?.getLineCount?.() ?? contentRef.current.split('\n').length);

  const persistMd = useCallback(
    (mode: MarkdownMode, flush = false) => {
      if (!isMarkdown) return;
      const scrollTop = ed.current?.editor.getScrollTop?.();
      const prevTop = previewRef.current ? previewRef.current.scrollTop : previewScrollTop.current;
      keepMarkdownState(
        m,
        pane,
        path,
        {
          mode,
          topLine: mdTopLineRef.current,
          ...(typeof scrollTop === 'number' && Number.isFinite(scrollTop) && scrollTop >= 0 ? { scrollTop } : {}),
          ...(Number.isFinite(prevTop) && prevTop >= 0 ? { previewScrollTop: prevTop } : {}),
        },
        flush,
      );
    },
    [isMarkdown, m, pane, path],
  );

  // Effect 1: File data lifecycle per (m, pane, path).
  // Hydrates instantaneously from kept unsaved edit or fileCache (no repeated
  // "Loading..."), and falls back to a single-RTT loadText only on cold open.
  useEffect(() => {
    let disposed = false;
    loadKeyRef.current = currentKey;
    savingRef.current = false;
    setSaving(false);
    pendingViewState.current = undefined;
    pendingCodeFallback.current = undefined;
    pendingMdSyncRef.current = undefined;
    pendingKept.current = undefined;
    shown.current = undefined;

    const savedMd = isMarkdown ? keptMarkdownState(m, pane, path) : undefined;
    previewScrollTop.current = savedMd?.previewScrollTop ?? 0;
    mdTopLineRef.current = savedMd?.topLine ?? 1;
    if (savedMd && !hasLineTarget) {
      pendingMdSyncRef.current = {
        preview: true,
        source: true,
        line: savedMd.topLine,
        fallbackPreviewScrollTop: savedMd.previewScrollTop,
        fallbackSourceScrollTop: savedMd.scrollTop,
      };
    }

    const kept = takeEdit<KeptText>(m, pane, (k) => k.path === path);
    const nextMdMode = isMarkdown ? defaultMdMode(m, pane, path, hasLineTarget, !!kept) : 'source';
    setMdMode(nextMdMode);
    mdModeRef.current = nextMdMode;

    const finishHydrated = (text: string, v: Version | undefined, isDirty: boolean, savedVer: number, revalidate: boolean) => {
      version.current = v;
      bom.current = !!v?.bom;
      raw.current = text;
      savedAt.current = savedVer;
      dismissed.current = undefined;
      setMixed(isMixed(text));
      setContent(kept ? kept.model.getValue() : text);
      setDirty(isDirty);
      setStatus({ kind: 'ready' });
      setLoadedKey(currentKey);
      if (revalidate) {
        void checkDisk().catch(() => {});
      }
    };

    let releaseLoad: (() => void) | undefined;
    if (kept) {
      pendingKept.current = kept;
      lastChecked.current = 0;
      finishHydrated(kept.raw, kept.version, kept.model.getAlternativeVersionId() !== kept.savedAt, kept.savedAt, true);
    } else {
      const cached = getCachedFile(m, path);
      if (cached) {
        noteFile(m, path, true);
        lastChecked.current = cached.verifiedAt;
        const stale = Date.now() - cached.verifiedAt >= REVALIDATE_MS;
        finishHydrated(cached.text, cached.version, false, 0, stale);
      } else {
        raw.current = '';
        setLoadedKey(null);
        setStatus({ kind: 'loading' });
        setDirty(false);
        setContent('');
        const acquired = acquireLoad(m, path);
        releaseLoad = acquired.release;
        void acquired.promise
          .catch((e): Loaded => ({ kind: 'error', message: errorText(e) }))
          .then((first) => {
            if (disposed) return;
            noteLoaded(m, path, first);
            if (first.kind === 'text') {
              lastChecked.current = Date.now();
              putCachedFile(m, path, first.text, first.version, lastChecked.current);
              finishHydrated(first.text, first.version, false, 0, false);
            } else if (first.kind === 'missing') {
              dropCachedFile(m, path);
              lastChecked.current = Date.now();
              finishHydrated('', undefined, false, 0, false);
            } else {
              dropCachedFile(m, path);
              setLoadedKey(null);
              setStatus(first);
            }
          });
      }
    }

    return () => {
      disposed = true;
      releaseLoad?.();
      reloadAbort.current?.abort();
      reloadAbort.current = undefined;
      loadKeyRef.current = '';
      savingRef.current = false;
      if (isMarkdown) {
        const prevEl = previewRef.current;
        if (mdModeRef.current === 'preview' && prevEl && prevEl.scrollHeight > prevEl.clientHeight) {
          const anchors = collectSyncAnchors(prevEl);
          mdTopLineRef.current = previewScrollTopToLine(
            prevEl.scrollTop,
            anchors,
            totalSourceLines(),
            prevEl.scrollHeight,
            prevEl.clientHeight,
          );
        } else if (mdModeRef.current !== 'preview' && ed.current) {
          mdTopLineRef.current = getEditorTopLine(ed.current.editor);
        }
        const scrollTop = ed.current?.editor.getScrollTop?.();
        const prevTop = prevEl ? prevEl.scrollTop : previewScrollTop.current;
        keepMarkdownState(
          m,
          pane,
          path,
          {
            mode: mdModeRef.current,
            topLine: mdTopLineRef.current,
            ...(typeof scrollTop === 'number' && Number.isFinite(scrollTop) && scrollTop >= 0 ? { scrollTop } : {}),
            ...(Number.isFinite(prevTop) && prevTop >= 0 ? { previewScrollTop: prevTop } : {}),
          },
          true,
        );
      }
      // Dispose Monaco if mounted, preserving viewState and any unsaved model.
      editorCleanup.current?.();
      editorCleanup.current = undefined;
      // If a kept edit was taken but Monaco had not mounted yet (e.g. quick unmount),
      // put it back so unsaved text is never lost (or dispose if already saved clean).
      const unmountedKept = pendingKept.current;
      pendingKept.current = undefined;
      if (unmountedKept) {
        if (unmountedKept.model.getAlternativeVersionId() === unmountedKept.savedAt) unmountedKept.dispose();
        else keepEdit<KeptText>(m, pane, unmountedKept);
      }
    };
    // hasLineTarget only affects the initial markdown mode when opening a path.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [m, pane, path, currentKey, isMarkdown, checkDisk, retry]);

  const isCurrentLoaded = loadedKey === currentKey;
  const isTextReady = isCurrentLoaded && (status.kind === 'ready' || status.kind === 'conflict');
  const showEditor = !isMarkdown || mdMode !== 'preview';
  const showPreview = isMarkdown && mdMode !== 'source';

  // Effect 2: Mount Monaco lazily when needed (immediately for code/text files,
  // or on first switch to Source / Split for Markdown files). Toggling back to
  // Preview hides Monaco without disposing it so switching modes is instant and
  // keeps undo history and dirty state.
  useEffect(() => {
    if (!isTextReady || !showEditor || ed.current || editorCleanup.current) return;
    const el = host.current;
    if (!el) return;
    let cancelled = false;
    let created: { editor: CodeEditor; monaco: Monaco } | undefined;
    let sub: { dispose(): void } | undefined;
    let keys: { dispose(): void } | undefined;
    let wrapAction: { dispose(): void } | undefined;
    let scrollSub: { dispose(): void } | undefined;
    let cursorSub: { dispose(): void } | undefined;
    const myKey = currentKey;

    const cleanup = () => {
      cancelled = true;
      const c = created ?? ed.current;
      ed.current = undefined;
      sub?.dispose();
      keys?.dispose();
      wrapAction?.dispose();
      scrollSub?.dispose();
      cursorSub?.dispose();
      const viewState = pendingViewState.current ?? c?.editor.saveViewState?.() ?? null;
      pendingViewState.current = undefined;
      pendingCodeFallback.current = undefined;
      if (c && !isMarkdown) {
        if (viewState) {
          keepViewState(m, pane, path, viewState, true);
        } else {
          if (paneGone(m, pane)) dropViewState(m, pane);
          docViewState.set({ m, path }, readLiveCodeState(c.editor), { tier1: false, tier2: true, flush: true });
        }
      }
      const model = c?.editor.getModel();
      c?.editor.dispose();
      if (!model) return;
      if (model.getAlternativeVersionId() === savedAt.current) return model.dispose();
      const base = version.current;
      const loaded = raw.current;
      const keep = eolModeRef.current === 'keep';
      keepEdit<KeptText>(m, pane, {
        name: path.slice(path.lastIndexOf('/') + 1) || path,
        path,
        model,
        version: base,
        savedAt: savedAt.current,
        raw: loaded,
        save: async () => {
          try {
            const body = keep ? restoreEols(loaded, model.getValue()) : model.getValue();
            await filesApi.write(m, path, (base?.bom ? BOM : '') + body, base ?? 'new');
            noteFile(m, path, true);
            return true;
          } catch (err) {
            useStore.getState().toast(t('files.saveFailed', { error: errorText(err) }), undefined, undefined, 'error');
            return false;
          }
        },
        dispose: () => model.dispose(),
      });
    };
    editorCleanup.current = cleanup;

    (async () => {
      try {
        created = await createEditor(el, {
          readOnly: useStore.getState().viewOnly,
          wordWrap: wordWrapRef.current ? 'on' : 'off',
        });
      } catch (err) {
        if (editorCleanup.current === cleanup) editorCleanup.current = undefined;
        if (!cancelled && loadKeyRef.current === myKey) {
          setStatus({ kind: 'error', message: errorText(err) });
        }
        return;
      }
      if (cancelled || loadKeyRef.current !== myKey) {
        created.editor.dispose();
        return;
      }
      const { monaco, editor } = created;
      if (!isMarkdown) {
        const savedView = takeViewState(m, pane, path);
        if (savedView) {
          pendingViewState.current = savedView;
          pendingCodeFallback.current = undefined;
        } else if (!hasLineTargetRef.current) {
          pendingCodeFallback.current = docViewState.get({ m, pane, path }, 'code');
        }
      }
      const fileUri = monaco.Uri.from({ scheme: 'file', path, query: `m=${m}` });
      const uri = monaco.editor.getModel(fileUri) ? monaco.Uri.from({ scheme: 'file', path, query: `m=${m}&pane=${pane}` }) : fileUri;
      const kept = pendingKept.current;
      pendingKept.current = undefined;
      const model = kept?.model ?? monaco.editor.getModel(uri) ?? monaco.editor.createModel(raw.current, undefined, uri);
      editor.setModel(model);
      ed.current = created;
      setLanguage(monaco, model, path);
      shown.current = model;
      if (kept) {
        savedAt.current = kept.savedAt;
        setDirty(model.getAlternativeVersionId() !== kept.savedAt);
        setContent(model.getValue());
      } else {
        savedAt.current = model.getAlternativeVersionId();
        setDirty(false);
        // If disk reloaded while Monaco was initializing, sync the latest text.
        if (model.getValue() !== raw.current.replace(/\r\n|\r|\n/g, model.getEOL())) {
          applyText(monaco, model, raw.current, false);
          savedAt.current = model.getAlternativeVersionId();
        }
      }
      const previewChord =
        isMarkdown && monaco.KeyMod.Shift && monaco.KeyCode.KeyV ? monaco.KeyMod.CtrlCmd | monaco.KeyMod.Shift | monaco.KeyCode.KeyV : 0;
      keys = editor.onKeyDown((e) => {
        saveKeys.editor(e, monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS);
        if (previewChord && e.equals(previewChord)) {
          e.preventDefault();
          e.stopPropagation();
          if (!e.browserEvent.repeat) togglePreviewRef.current();
        }
      });
      if (monaco.KeyMod?.Alt && monaco.KeyCode?.KeyZ) {
        wrapAction = editor.addAction?.({
          id: `${APP_SLUG}.toggleWordWrap`,
          label: t('files.wordWrap'),
          keybindings: [monaco.KeyMod.Alt | monaco.KeyCode.KeyZ],
          run: () => setWordWrap(!wordWrapRef.current),
        });
      }
      sub = model.onDidChangeContent(() => {
        setDirty(model.getAlternativeVersionId() !== savedAt.current);
        if (isMarkdown) setContent(model.getValue());
      });
      if (!isMarkdown) {
        const persistCode = () => {
          if (pendingViewState.current || pendingCodeFallback.current) return;
          docViewState.set({ m, pane, path }, readLiveCodeState(editor), { tier1: false, tier2: true });
        };
        scrollSub = editor.onDidScrollChange?.((e) => {
          if (e.scrollTopChanged || e.scrollLeftChanged) persistCode();
        });
        cursorSub = editor.onDidChangeCursorPosition?.(() => persistCode());
      }
      setEditorTick((n) => n + 1);
      if (focusedRef.current && paneShownRef.current && canFocusEditor()) editor.focus();
    })();
    // Cleanup is driven by Effect 1 on (m, pane, path) change or unmount, NOT when
    // toggling mdMode between preview / split / source.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isTextReady, showEditor, loadedKey, currentKey, m, pane, path]);

  // Restore saved view state (Tier 1 EditorViewState or Tier 2 scroll/cursor)
  // and Markdown source line anchor once the editor host is visible and laid out.
  useLayoutEffect(() => {
    if (!isTextReady || !showEditor || !paneShown || !ed.current) return;
    if (host.current && host.current.clientHeight > 0) ed.current.editor.layout?.();
    if (pendingViewState.current) {
      const state = pendingViewState.current;
      pendingViewState.current = undefined;
      pendingCodeFallback.current = undefined;
      ed.current.editor.restoreViewState?.(state);
    } else if (pendingCodeFallback.current) {
      const saved = pendingCodeFallback.current;
      pendingCodeFallback.current = undefined;
      const editor = ed.current.editor;
      const model = editor.getModel?.();
      const maxLine = Math.max(1, model?.getLineCount?.() ?? 1);
      if (saved.line !== undefined) {
        const line = Math.min(Math.max(1, saved.line), maxLine);
        const maxCol = Math.max(1, model?.getLineMaxColumn?.(line) ?? 1);
        const col = Math.min(Math.max(1, saved.col ?? 1), maxCol);
        editor.setPosition?.({ lineNumber: line, column: col });
      }
      if (saved.scrollTop > 0) editor.setScrollTop?.(saved.scrollTop);
      if (saved.scrollLeft > 0) editor.setScrollLeft?.(saved.scrollLeft);
    } else if (isMarkdown && pendingMdSyncRef.current?.source && (!place || revealed.current === place)) {
      const req = pendingMdSyncRef.current;
      req.source = false;
      if (!req.preview) pendingMdSyncRef.current = undefined;
      suppressSourceUntilRef.current = nowMs() + DEFAULT_SYNC_LOCK_MS;
      if (mdSyncRef.current) {
        mdSyncRef.current.syncSourceToLine(req.line);
      } else if (req.line > 1) {
        setEditorTopLine(ed.current.editor, req.line);
      } else if (req.fallbackSourceScrollTop && req.fallbackSourceScrollTop > 0) {
        ed.current.editor.setScrollTop?.(req.fallbackSourceScrollTop);
      }
    }
  }, [isTextReady, showEditor, paneShown, editorTick, mdMode, m, pane, path]);

  // Restore Markdown preview scroll position / topLine anchor when switching
  // modes (`source <-> preview <-> split`) or reopening a saved document.
  useLayoutEffect(() => {
    if (!showPreview || !paneShown || !previewRef.current) return;
    const el = previewRef.current;
    const apply = (): boolean => {
      const req = pendingMdSyncRef.current;
      if (!req?.preview) {
        suppressPreviewUntilRef.current = nowMs() + DEFAULT_SYNC_LOCK_MS;
        el.scrollTop = previewScrollTop.current;
        return true;
      }
      if (el.querySelector('.markdown-plain')) return false;
      const anchors = collectSyncAnchors(el);
      const totalLines = totalSourceLines();
      let targetTop: number;
      if (el.scrollHeight > el.clientHeight && (anchors.length > 0 || req.line > 1)) {
        targetTop = lineToPreviewScrollTop(req.line, anchors, totalLines, el.scrollHeight, el.clientHeight);
      } else if (req.fallbackPreviewScrollTop !== undefined) {
        targetTop = req.fallbackPreviewScrollTop;
      } else {
        targetTop = previewScrollTop.current;
      }
      suppressPreviewUntilRef.current = nowMs() + DEFAULT_SYNC_LOCK_MS;
      el.scrollTop = targetTop;
      previewScrollTop.current = el.scrollTop;
      req.preview = false;
      if (!req.source) pendingMdSyncRef.current = undefined;
      return true;
    };
    if (apply() || typeof MutationObserver === 'undefined') return;
    const obs = new MutationObserver(() => {
      if (apply()) obs.disconnect();
    });
    obs.observe(el, { childList: true, subtree: true });
    return () => obs.disconnect();
  }, [showPreview, paneShown, mdMode, isTextReady, m, pane, path]);

  // Bidirectional Markdown editor <-> preview scroll sync in split mode,
  // plus source-mode topLine tracking for mode-switch and Tier 2 persistence.
  useEffect(() => {
    if (!isMarkdown || !isTextReady || !paneShown) return;
    const editor = ed.current?.editor;
    if (mdMode === 'split' && editor && previewRef.current) {
      const previewEl = previewRef.current;
      const sync = createMarkdownScrollSync(
        {
          getSourceTopLine: () => getEditorTopLine(editor),
          setSourceTopLine: (line) => setEditorTopLine(editor, line),
          getTotalLines: () => totalSourceLines(),
          getPreviewMetrics: () => ({
            scrollTop: previewEl.scrollTop,
            scrollHeight: previewEl.scrollHeight,
            clientHeight: previewEl.clientHeight,
          }),
          setPreviewScrollTop: (top) => {
            previewEl.scrollTop = top;
            previewScrollTop.current = previewEl.scrollTop;
          },
          getAnchors: () => collectSyncAnchors(previewEl),
        },
        {
          onSync: (_driver, line) => {
            mdTopLineRef.current = line;
            persistMd('split', false);
          },
        },
      );
      mdSyncRef.current = sync;
      const edSub = editor.onDidScrollChange?.((e) => {
        if (!e.scrollTopChanged) return;
        if (nowMs() < suppressSourceUntilRef.current) return;
        sync.onSourceScroll();
      });
      const onPreviewScroll = () => {
        previewScrollTop.current = previewEl.scrollTop;
        if (nowMs() < suppressPreviewUntilRef.current) return;
        sync.onPreviewScroll();
      };
      previewEl.addEventListener('scroll', onPreviewScroll, { passive: true });
      return () => {
        edSub?.dispose();
        previewEl.removeEventListener('scroll', onPreviewScroll);
        sync.dispose();
        if (mdSyncRef.current === sync) mdSyncRef.current = undefined;
      };
    }
    if (mdMode === 'source' && editor) {
      const edSub = editor.onDidScrollChange?.((e) => {
        if (!e.scrollTopChanged) return;
        if (nowMs() < suppressSourceUntilRef.current) return;
        mdTopLineRef.current = getEditorTopLine(editor);
        persistMd('source', false);
      });
      return () => edSub?.dispose();
    }
  }, [isMarkdown, mdMode, isTextReady, paneShown, editorTick, m, pane, path, persistMd]);

  useEffect(() => {
    ed.current?.editor.updateOptions({ readOnly: locked, wordWrap: wordWrap ? 'on' : 'off' });
  }, [locked, wordWrap, editorTick]);

  // When a kept hidden tab becomes visible again, silently check disk if stale.
  const wasShown = useRef(paneShown);
  useEffect(() => {
    const becameShown = paneShown && !wasShown.current;
    wasShown.current = paneShown;
    if (becameShown && isTextReady && Date.now() - lastChecked.current >= REVALIDATE_MS) {
      void checkDisk().catch(() => {});
    }
  }, [paneShown, isTextReady, checkDisk]);

  // The place the view asks for (openEditor's line, col and optional endLine /
  // endCol), once the text is shown, and again each time it is asked for (reveal).
  const place =
    typeof view.line === 'number'
      ? `${m}\n${path}\n${view.line}:${String(view.col)}:${String(view.endLine)}:${String(view.endCol)}:${String(view.reveal)}`
      : undefined;
  const revealed = useRef<string | undefined>(undefined);
  const rangeHighlight = useRef<{ clear(): void } | undefined>(undefined);
  const clearRangeSub = useRef<{ dispose(): void } | undefined>(undefined);
  const clearRangeHighlight = useCallback(() => {
    clearRangeSub.current?.dispose();
    clearRangeSub.current = undefined;
    rangeHighlight.current?.clear();
    rangeHighlight.current = undefined;
  }, []);
  // Clear range highlight when switching file/machine or unmounting.
  useEffect(() => {
    revealed.current = undefined;
    clearRangeHighlight();
    return clearRangeHighlight;
  }, [m, pane, path, clearRangeHighlight]);
  useEffect(() => {
    if (!place) {
      clearRangeHighlight();
      return;
    }
    if (revealed.current === place) return;
    // If a Markdown file is currently in Preview-only mode and the user clicked a
    // line/range link (e.g. README.md:17-20), switch to Source so the line shows.
    if (isMarkdown && mdMode === 'preview') {
      setMdMode('source');
      return;
    }
    const c = ed.current;
    if (!c || status.kind !== 'ready') return;
    revealed.current = place;
    const startLine = Math.max(1, Math.floor(Number(view.line)));
    const startCol = Math.max(1, Math.floor(Number(view.col) || 1));
    const endLine = typeof view.endLine === 'number' && view.endLine >= startLine ? Math.floor(view.endLine) : undefined;
    const endCol = typeof view.endCol === 'number' && view.endCol > 0 ? Math.floor(view.endCol) : undefined;
    revealAt(c.editor, startLine, startCol, endLine, endCol);
    clearRangeHighlight();
    if (endLine !== undefined && c.editor.createDecorationsCollection) {
      const model = c.editor.getModel();
      const maxLine = model?.getLineCount?.();
      const clampedEnd = maxLine ? Math.min(endLine, maxLine) : endLine;
      rangeHighlight.current = c.editor.createDecorationsCollection([
        {
          range: new c.monaco.Range(startLine, 1, Math.max(startLine, clampedEnd), 1),
          options: { isWholeLine: true, className: 'files-target-range' },
        },
      ]);
      clearRangeSub.current = c.editor.onDidChangeModelContent?.(() => clearRangeHighlight());
    }
  }, [place, status.kind, editorTick, isMarkdown, mdMode, view.line, view.col, view.endLine, view.endCol, clearRangeHighlight]);

  useEffect(() => {
    if (focused && paneShown && showEditor && canFocusEditor()) ed.current?.editor.focus();
    else if (focused && paneShown && !showEditor && canFocusEditor()) {
      // The editor hidden under the keyboard (the Markdown preview shown):
      // the pane keeps it, for PREVIEW_KEY back.
      const active = document.activeElement;
      if (!active || !rootRef.current?.contains(active) || host.current?.contains(active)) rootRef.current?.focus({ preventScroll: true });
    }
  }, [focused, paneShown, showEditor]);

  // When the pane's machine returns from offline/reboot/disable, reload an
  // editor stuck on an error or stale in-flight load (keeping saved view
  // state and unsaved edits) or check disk state immediately if already open.
  const checkDiskRef = useRef(checkDisk);
  checkDiskRef.current = checkDisk;
  useEffect(() => {
    const prev = prevMachine.current;
    prevMachine.current = { m, status: machineStatus };
    if (prev.m !== m || prev.status === 'ready' || machineStatus !== 'ready') return;
    if (statusRef.current.kind === 'error' || statusRef.current.kind === 'loading') {
      dropInflightFile(m, path);
      setStatus({ kind: 'loading' });
      setRetry((n) => n + 1);
    } else if (statusRef.current.kind === 'ready' || statusRef.current.kind === 'conflict') {
      if (paneShownRef.current) void checkDiskRef.current().catch(() => {});
      else lastChecked.current = 0;
    }
  }, [m, path, machineStatus]);

  // A change on disk, followed only while this pane is visible on screen
  // (hidden kept tabs revalidate once when shown again): told by the hub's
  // watch of the file once it settled (gone.ts followFile), which then
  // takes the place of the pane's own polling; polled where the hub does
  // not watch it (a node of an earlier release, a network file system).
  useEffect(() => {
    if (!paneShown || !isTextReady) return;
    let live = true;
    let stopPoll: (() => void) | undefined;
    const syncFallback = () => {
      const pushed = isPushed(m, path);
      if (pushed && stopPoll) {
        stopPoll();
        stopPoll = undefined;
      } else if (!pushed && !stopPoll && live) {
        stopPoll = startPolling(CHECK_MS, async () => {
          if (live && !isPushed(m, path)) await checkDisk();
        });
      }
    };
    const unfollow = followFile(m, path, (s) => {
      const v = version.current;
      const same = v ? s.exists && s.size === v.size && s.mtime === v.mtime : !s.exists;
      if (live && !same) void checkDisk().catch(() => {});
    });
    const unsubPush = onPushChange(syncFallback);
    syncFallback();
    return () => {
      live = false;
      unsubPush();
      stopPoll?.();
      stopPoll = undefined;
      unfollow();
    };
  }, [paneShown, isTextReady, checkDisk, m, path]);

  const changed = useQuickDiff(m, path, ed, isTextReady && showEditor, editorTick);
  const openChanges = quickDiff()?.openChanges;
  const changes =
    changed > 0 && openChanges ? (
      <button
        className="icon"
        title={t('files.openChanges', { n: changed })}
        aria-label={t('files.openChanges', { n: changed })}
        onClick={() => openChanges(m, path)}
      >
        <FileDiff />
      </button>
    ) : null;

  const switchMdMode = useCallback(
    (next: MarkdownMode) => {
      const curMode = mdModeRef.current;
      if (curMode !== next) {
        if (curMode === 'preview' && previewRef.current) {
          const el = previewRef.current;
          if (el.scrollHeight > el.clientHeight) {
            const anchors = collectSyncAnchors(el);
            mdTopLineRef.current = previewScrollTopToLine(el.scrollTop, anchors, totalSourceLines(), el.scrollHeight, el.clientHeight);
          }
        } else if (ed.current) {
          mdTopLineRef.current = getEditorTopLine(ed.current.editor);
        }
        pendingMdSyncRef.current = {
          preview: next !== 'source',
          source: next !== 'preview',
          line: mdTopLineRef.current,
        };
        persistMd(next, false);
      }
      if (ed.current) setContent(ed.current.editor.getValue());
      setMdMode(next);
    },
    [persistMd],
  );
  /** PREVIEW_KEY: the preview, or back from it to the source as it was shown. */
  const togglePreview = useCallback(() => switchMdMode(mdModeRef.current === 'preview' ? editMode.current : 'preview'), [switchMdMode]);
  const togglePreviewRef = useRef(togglePreview);
  togglePreviewRef.current = togglePreview;

  const mdBase = useMemo(() => ({ m, dir: parentOf(path) }), [m, path]);
  const openRelative = useCallback(
    (target: string) => {
      void openEditor(m, target, { preview: true });
    },
    [m],
  );

  // ---- Markdown preview Cmd+F find (active when preview is shown; Monaco handles source mode) ----
  const [mdFinding, setMdFinding] = useState(false);
  const [mdFindQuery, setMdFindQuery] = useState('');
  const [mdFindCase, setMdFindCase] = useState(false);
  const [mdFindWord, setMdFindWord] = useState(false);
  const [mdFindRegex, setMdFindRegex] = useState(false);
  const [mdFindFocusSeq, setMdFindFocusSeq] = useState(0);
  const [mdFindTotal, setMdFindTotal] = useState(0);
  const [mdFindSelected, setMdFindSelected] = useState<number | undefined>(undefined);
  const mdMarksRef = useRef<HTMLElement[]>([]);

  const compiledMdFind = useMemo(
    () =>
      mdFinding && mdFindQuery
        ? compileFindQuery(mdFindQuery, { caseSensitive: mdFindCase, wholeWord: mdFindWord, regex: mdFindRegex })
        : {},
    [mdFinding, mdFindQuery, mdFindCase, mdFindWord, mdFindRegex],
  );

  useEffect(() => {
    if ((!showPreview || !isTextReady) && mdFinding) setMdFinding(false);
  }, [showPreview, isTextReady, mdFinding]);

  useLayoutEffect(() => {
    mdMarksRef.current = [];
    if (!showPreview || !isTextReady || !mdFinding || !mdFindQuery || !compiledMdFind.re || !previewRef.current) {
      setMdFindTotal(0);
      setMdFindSelected(undefined);
      return;
    }
    const { marks, clear } = highlightDomMatches(previewRef.current, compiledMdFind.re);
    mdMarksRef.current = marks;
    setMdFindTotal(marks.length);
    setMdFindSelected(marks.length > 0 ? 0 : undefined);
    return () => {
      mdMarksRef.current = [];
      clear();
    };
  }, [showPreview, isTextReady, mdFinding, mdFindQuery, compiledMdFind.re, deferredContent, path]);

  useEffect(() => {
    if (!mdFinding || mdFindSelected === undefined) return;
    const marks = mdMarksRef.current;
    marks.forEach((el, i) => el.classList.toggle('current', i === mdFindSelected));
    marks[mdFindSelected]?.scrollIntoView?.({ block: 'center', inline: 'nearest' });
  }, [mdFinding, mdFindSelected, mdFindTotal]);

  const openMdFind = useCallback((seed?: string) => {
    setMdFinding(true);
    setMdFindFocusSeq((n) => n + 1);
    if (seed !== undefined && seed !== '') setMdFindQuery(seed);
  }, []);

  const stepMdFind = useCallback(
    (dir: 1 | -1) => {
      if (!mdFinding || !mdFindQuery) {
        openMdFind();
        return;
      }
      if (mdFindTotal <= 0) return;
      setMdFindSelected((prev) => {
        const start = prev ?? (dir > 0 ? -1 : 0);
        return (((start + dir) % mdFindTotal) + mdFindTotal) % mdFindTotal;
      });
    },
    [mdFinding, mdFindQuery, mdFindTotal, openMdFind],
  );

  const closeMdFind = useCallback(() => {
    setMdFinding(false);
    setMdFindSelected(undefined);
    previewRef.current?.focus({ preventScroll: true });
  }, []);

  useFindTarget(
    paneFindKey(m, pane),
    mdMode === 'preview' ? rootRef : previewRef,
    {
      open: openMdFind,
      next: () => stepMdFind(1),
      previous: () => stepMdFind(-1),
      close: closeMdFind,
    },
    isTextReady && showPreview && paneShown,
  );

  const name = path.split('/').pop() || path;
  const download = canDownload(m) && (
    <button className="btn" onClick={() => startDownload(m, [path])}>
      <Download /> {t('preview.download')}
    </button>
  );
  const note = (key: Parameters<typeof t>[0]) => (
    <div className="files-editor-note muted">
      <p>{t(key, { name })}</p>
      {download}
    </div>
  );

  return (
    <div
      ref={rootRef}
      className="files-editor"
      data-autofocus
      tabIndex={-1}
      onMouseDown={() => !focused && terms.mutate(m, (l) => L.focusPane(l, pane))}
      onFocus={(e) => {
        if (e.target === e.currentTarget && showEditor) ed.current?.editor.focus();
      }}
      onKeyDown={(e) => {
        saveKeys.root(e);
        // PREVIEW_KEY outside Monaco (the preview, the toolbar), which
        // takes its own.
        if (!isMarkdown || !isTextReady || e.defaultPrevented || !isPreviewChord(e.nativeEvent)) return;
        if (e.target instanceof Element && e.target.closest('.monaco-editor, input, textarea')) return;
        e.preventDefault();
        if (!e.nativeEvent.repeat) togglePreview();
      }}
    >
      <EditorBar m={m} pane={pane} view={view}>
        {dirty && (
          <span className="files-dirty" title={t('files.unsaved')} aria-label={t('files.unsaved')}>
            ●
          </span>
        )}
        {locked && <span className="tag">{t('files.readOnly')}</span>}
        <span className="spacer" />
        {isMarkdown && isTextReady && (
          <div className="files-md-modes" role="group" aria-label={t('files.markdown.modes')}>
            <button
              type="button"
              className={`icon ${mdMode === 'preview' ? 'on' : ''}`}
              title={`${t('files.markdown.preview')} (${keyLabel(PREVIEW_KEY)})`}
              aria-label={t('files.markdown.preview')}
              aria-pressed={mdMode === 'preview'}
              onClick={() => switchMdMode('preview')}
            >
              <Eye />
            </button>
            <button
              type="button"
              className={`icon ${mdMode === 'split' ? 'on' : ''}`}
              title={t('files.markdown.split')}
              aria-label={t('files.markdown.split')}
              aria-pressed={mdMode === 'split'}
              onClick={() => switchMdMode('split')}
            >
              <Columns2 />
            </button>
            <button
              type="button"
              className={`icon ${mdMode === 'source' ? 'on' : ''}`}
              title={t('files.markdown.source')}
              aria-label={t('files.markdown.source')}
              aria-pressed={mdMode === 'source'}
              onClick={() => switchMdMode('source')}
            >
              <CodeIcon />
            </button>
          </div>
        )}
        {changes}
        {isTextReady && showEditor && (
          <button
            type="button"
            className={`icon ${wordWrap ? 'on' : ''}`}
            title={`${t('files.wordWrap')} (${keyLabel('alt+z')})`}
            aria-label={t('files.wordWrap')}
            aria-pressed={wordWrap}
            onClick={() => setWordWrap(!wordWrap)}
          >
            <WrapText />
          </button>
        )}
        <button className="icon" title={t('files.revert')} aria-label={t('files.revert')} onClick={() => void reload()}>
          <RotateCcw />
        </button>
        {!viewOnly && (
          <button
            className="icon"
            title={t('files.save')}
            aria-label={t('files.save')}
            disabled={saving || !isCurrentLoaded || status.kind !== 'ready' || !dirty || locked}
            onClick={() => void save()}
          >
            <Save />
          </button>
        )}
      </EditorBar>
      {status.kind === 'conflict' && (
        <div className="files-conflict" role="alert">
          <span>{t(status.removed ? 'files.conflict.removed' : 'files.conflict.changed', { name })}</span>
          <span className="spacer" />
          <button className="btn" onClick={() => void reload()}>
            {t('files.conflict.reload')}
          </button>
          {!locked && (
            <button className="primary danger" onClick={() => void save(true)}>
              {t('files.conflict.overwrite')}
            </button>
          )}
          <button
            className="btn"
            onClick={() => {
              dismissed.current = status.disk;
              setStatus({ kind: 'ready' });
            }}
          >
            {t('files.conflict.keep')}
          </button>
        </div>
      )}
      {mixed && isTextReady && showEditor && (
        <div className="callout eol-note" role="note">
          {t(eolMode === 'readOnly' ? 'eol.readOnly' : eolMode === 'unify' ? 'eol.unify' : 'eol.keep', { name })}
        </div>
      )}
      {(status.kind === 'binary' || status.kind === 'tooLarge') &&
        (status.sqlite ? (
          <SqliteNote m={m} pane={pane} path={path}>
            {download}
          </SqliteNote>
        ) : (
          note(status.kind === 'binary' ? 'files.binary' : 'files.tooLarge')
        ))}
      {status.kind === 'notUtf8' && note('files.notUtf8')}
      {status.kind === 'isDir' && (
        <div className="files-editor-note muted">
          <p>{t('files.isDir', { name })}</p>
          <button className="btn" onClick={() => reveal(m, path)}>
            <FolderTree /> {t('files.reveal')}
          </button>
        </div>
      )}
      {status.kind === 'error' && <div className="files-editor-note error">{status.message}</div>}
      {status.kind === 'loading' && <div className="files-editor-note muted">{t('files.loading')}</div>}
      <div className={`files-editor-body ${isMarkdown && mdMode === 'split' ? 'split' : ''}`} hidden={!isTextReady}>
        <div ref={host} className="files-editor-host" hidden={!isTextReady || !showEditor} />
        {isTextReady && showPreview && (
          <div
            ref={previewRef}
            className="files-md-preview"
            tabIndex={-1}
            onScroll={(e) => {
              const el = e.currentTarget;
              previewScrollTop.current = el.scrollTop;
              if (mdModeRef.current !== 'preview') return;
              if (nowMs() < suppressPreviewUntilRef.current) return;
              if (el.scrollHeight > el.clientHeight) {
                const anchors = collectSyncAnchors(el);
                mdTopLineRef.current = previewScrollTopToLine(el.scrollTop, anchors, totalSourceLines(), el.scrollHeight, el.clientHeight);
              }
              persistMd('preview', false);
            }}
            onContextMenu={(e) => {
              const sel = window.getSelection()?.toString() ?? '';
              const anchor = (e.target as HTMLElement | null)?.closest<HTMLAnchorElement>('a[href]');
              const rawHref = anchor?.getAttribute('href') ?? undefined;
              const webHref = rawHref ? safeLink(rawHref) : undefined;
              const entries: MenuEntry[] = [
                {
                  label: t('surface.copy'),
                  icon: <Copy />,
                  disabled: !sel,
                  run: () => void copyText(sel),
                },
              ];
              // The actions on text selected in the preview (Explain,
              // Translate), their result placed by the selection.
              const inPreview = selectionWithin(e.currentTarget);
              if (inPreview) {
                entries.push(
                  'sep',
                  ...selectionMenuItems(inPreview.text, {
                    surface: 'document',
                    anchor: rangeAnchor(inPreview.range),
                    filePath: path,
                    codeLanguage: 'markdown',
                  }),
                );
              }
              if (webHref) {
                entries.push(
                  'sep',
                  {
                    label: t('link.menuOpenUrl', { url: webHref }),
                    icon: <ExternalLink />,
                    run: () => openWebLink(webHref, m, { ask: true }),
                  },
                  { label: t('link.menuCopyUrl'), icon: <Link />, run: () => void copyText(webHref) },
                );
              }
              entries.push('sep');
              if (mdMode !== 'preview') {
                entries.push({ label: t('files.markdown.preview'), icon: <Eye />, run: () => switchMdMode('preview') });
              }
              if (mdMode !== 'split') {
                entries.push({ label: t('files.markdown.split'), icon: <Columns2 />, run: () => switchMdMode('split') });
              }
              entries.push({ label: t('files.markdown.source'), icon: <CodeIcon />, run: () => switchMdMode('source') });
              entries.push(
                'sep',
                { label: t('files.copyPath'), icon: <Copy />, run: () => void copyText(path) },
                { label: t('files.reveal'), icon: <FolderTree />, run: () => reveal(m, path) },
                ...revealEntries(m, path),
              );
              openMenu(e, entries);
            }}
          >
            <Markdown text={deferredContent} variant="document" base={mdBase} onOpenPath={openRelative} />
          </div>
        )}
        {isTextReady && showPreview && mdFinding && (
          <PaneFindBar
            query={mdFindQuery}
            onQueryChange={setMdFindQuery}
            total={mdFindTotal}
            selected={mdFindSelected}
            focusSeq={mdFindFocusSeq}
            onPrevious={() => stepMdFind(-1)}
            onNext={() => stepMdFind(1)}
            onClose={closeMdFind}
            caseSensitive={mdFindCase}
            onToggleCaseSensitive={() => setMdFindCase((v) => !v)}
            wholeWord={mdFindWord}
            onToggleWholeWord={() => setMdFindWord((v) => !v)}
            regex={mdFindRegex}
            onToggleRegex={() => setMdFindRegex((v) => !v)}
            invalid={!!compiledMdFind.error}
          />
        )}
      </div>
      <CursorStatus ed={ed} active={isTextReady && showEditor} tick={editorTick} />
    </div>
  );
}
