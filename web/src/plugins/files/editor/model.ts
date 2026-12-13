// Core state, file loading, EOL/text model helpers, word-wrap preference, and
// view-state persistence for the file explorer's editor pane (EditorPane.tsx).

import { create as createStore } from 'zustand';
import { workingCopies } from '../../../editor/workingCopy';
import { plainFailure } from '../../../lib/api';
import { docViewState, resetDocViewState } from '../../../lib/docViewState';
import { FileCode, fileUrl, versionOf } from '../../../lib/files';
import { hasSqliteHeader, sniffSqliteFile } from '../../../lib/sqliteSniff';
import { t } from '../../../i18n';
import { isMac } from '../../../commands/keys';
import { useSettings } from '../../../settings';
import { loadPref, savePref, useStore } from '../../../state/store';
import { useTerms } from '../../../state/terms';
import * as L from '../../../workbench/layout';
import type { KeptEdit } from '../../../workbench/unsaved';
import type { CodeEditor, EditorViewState, Monaco, TextModel } from '../../monaco';
import { applyText, BOM, eolOf } from '../../monacoBuffer';
import { errorText, type Entry } from '../api';
import { dedupLoad, dropInflightFile, resetFileCache } from '../fileCache';
import { noteFile } from '../gone';
import { codeDocView, markdownDocView, type CodeDocViewState, type MarkdownDocViewState, type MarkdownMode } from './viewState';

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

export function useWordWrap(): boolean {
  const override = useWordWrapPref((s) => s.override);
  const setting = useSettings((s) => s.values['files.wordWrap']?.value === true);
  return override ?? setting;
}

/** The largest file the editor opens (matches the hub's streaming 32 MiB write limit). */
export const MAX_SIZE = 32 << 20;
/** How often an open file is checked for changes on disk. */
export const CHECK_MS = 5000;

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

export { applyText, BOM, eolOf };

/** A file's state on disk as a key: what Keep Editing dismissed. */
export const diskKey = (e: Pick<Entry, 'exists' | 'size' | 'mtime'>) => (e.exists ? `${e.size}:${e.mtime}` : 'gone');

/** Monotonic timestamp in milliseconds for scroll-sync suppression windows. */
export const nowMs = () => (typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now());

/** Mounted Monaco editor instance and its API namespace. */
export interface EditorInstance {
  editor: CodeEditor;
  monaco: Monaco;
}

/** Pending Markdown scroll-sync request across mode switches or document restore. */
export interface PendingMdSync {
  preview?: boolean;
  source?: boolean;
  line: number;
  fallbackPreviewScrollTop?: number;
  fallbackSourceScrollTop?: number;
}

/** Why a file could not be read, from the status of /file and its code
 * (404 is a file not there yet, not a failure). */
function readFailure(r: Response): string {
  if (r.status === 403) return t('files.error.denied');
  if (r.status === 502 || r.status === 504) return t('files.error.transport');
  return t('files.readFailed', { error: errorText(plainFailure(r)) });
}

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

export function acquireLoad(m: string, path: string): { promise: Promise<Loaded>; release: () => void } {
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
export function noteLoaded(m: string, path: string, r: Loaded) {
  if (r.kind === 'missing') noteFile(m, path, false);
  else if (r.kind !== 'error') noteFile(m, path, true);
}

export type EditorStatus =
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

/** An editor's unsaved text while its pane's component is not mounted. */
export interface KeptText extends KeptEdit {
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

export function paneGone(m: string, pane: string, machines = useTerms.getState().machines): boolean {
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

export function readLiveCodeState(editor: CodeEditor): CodeDocViewState {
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
  return docViewState.getTier1(m, pane, path, codeDocView)?.viewState;
}

export function takeViewState(m: string, pane: string, path: string): EditorViewState | undefined {
  const entry = docViewState.takeTier1(m, pane, path, codeDocView);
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

export function keepMarkdownState(m: string, pane: string, path: string, state: Omit<MarkdownDocViewState, 'kind'>, flush = false) {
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
  return docViewState.get({ m, pane, path }, markdownDocView)?.mode;
}

export function keptMarkdownState(m: string, pane: string, path: string): MarkdownDocViewState | undefined {
  return docViewState.get({ m, pane, path }, markdownDocView);
}

export function dropGoneViewStates(machines = useTerms.getState().machines) {
  if (docViewState.prunePanes((m, pane) => paneGone(m, pane, machines))) syncViewWatch();
}

export function resetViewStates() {
  for (const entry of activeLoads.values()) entry.ac.abort();
  activeLoads.clear();
  resetDocViewState();
  resetFileCache();
  workingCopies.reset();
  syncViewWatch();
}

export function defaultMdMode(m: string, pane: string, path: string, hasLine: boolean, hasKept: boolean): MarkdownMode {
  if (hasLine) return 'source';
  const saved = keptMarkdownMode(m, pane, path);
  if (hasKept) return saved === 'split' ? 'split' : 'source';
  return saved ?? 'preview';
}
