// Monaco editors as places dictation writes to: each editable editor of a
// file, a working tree diff's right side or a scratchpad registers here
// (through the editors' hook, monacoHooks.ts) with the time it last had the
// keyboard. Dictated text goes in at the cursor (the end of a selection,
// which stays) as one step of the editor's own undo; taking it back works
// while the model is still as the dictation left it (its alternative
// version), so later edits are never undone; polished text goes in place
// of dictated text while it is still there. A read-only editor takes
// nothing, checked again at each insert.
import { create } from 'zustand';
import type * as MonacoNs from 'monaco-editor';
import { t } from '../../i18n';
import type { AnchorRect } from '../../components/anchoredFloat';
import type { MonacoEditorMount, MonacoSurface } from '../monacoHooks';

type CodeEditor = MonacoNs.editor.ICodeEditor;
type Position = { lineNumber: number; column: number };

/** A dictation written into an editor. */
export interface EditorInsert {
  /** The model it went into. */
  model: string;
  /** Its offset in the model. */
  start: number;
  text: string;
  /** The selection it replaced. */
  previousText: string;
  /** The model's alternative version right after it. */
  version: number;
}

export interface EditorDictationTarget {
  id: string;
  surface: MonacoSurface;
  /** The file's name (or "Scratchpad"). */
  readonly label: string;
  /** The editor's element: the keyboard is in it while it has focus. */
  el: HTMLElement | null;
  focusedAt: number;
  readOnly(): boolean;
  /** The cursor, in the window. */
  cursorRect(): AnchorRect | undefined;
  /** Calls back when the cursor moves on the screen; returns how to stop. */
  watch(changed: () => void): () => void;
  insert(text: string): EditorInsert | undefined;
  /** Whether the model is still as ins left it. */
  canUndo(ins: EditorInsert): boolean;
  undo(ins: EditorInsert): boolean;
  /** text in place of what ins wrote, as one step from before it. */
  replace(ins: EditorInsert, text: string): EditorInsert | undefined;
  /** text in place of expected at start of the model the editor shows
   * (model), as one step; undefined when expected is not there. */
  replaceText(model: string, start: number, expected: string, text: string): EditorInsert | undefined;
  /** The text of the model the editor shows, and its key; undefined above
   * MAX_EDITOR_TEXT. */
  text(): { model: string; value: string } | undefined;
  focus(): void;
}

/** The largest text an editor's whole value is read of (to tell what a
 * dictation's text became). */
export const MAX_EDITOR_TEXT = 1 << 20;

interface EditorTargetsState {
  targets: Record<string, EditorDictationTarget>;
}

export const useEditorDictationTargets = create<EditorTargetsState>(() => ({ targets: {} }));

/** The surfaces dictation writes to (a diff's left side is the old text). */
export const DICTATION_SURFACES: ReadonlySet<MonacoSurface> = new Set<MonacoSurface>(['file', 'diff-right', 'scratch']);

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(v, hi));

/** A position of the editor's text in the window (kept within the editor
 * when scrolled out of it). */
export function editorPointRect(editor: CodeEditor, pos: Position): AnchorRect | undefined {
  const dom = editor.getDomNode?.();
  if (!dom || !dom.isConnected) return undefined;
  const r = dom.getBoundingClientRect();
  if (r.width <= 0 && r.height <= 0) return undefined;
  const vis = editor.getScrolledVisiblePosition?.(pos);
  if (!vis) return { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
  const top = clamp(r.top + vis.top, r.top, r.bottom);
  const left = clamp(r.left + vis.left, r.left, r.right);
  return { left, top, right: left + 1, bottom: clamp(top + vis.height, top, r.bottom) };
}

/** Calls back when what the editor shows moves (scrolling, its size, the
 * cursor). */
export function watchEditor(editor: CodeEditor, changed: () => void): () => void {
  const subs = [editor.onDidScrollChange?.(changed), editor.onDidLayoutChange?.(changed), editor.onDidChangeCursorPosition?.(changed)];
  return () => {
    for (const s of subs) s?.dispose();
  };
}

let nextId = 0;

export interface EditorDictationHandle {
  target: EditorDictationTarget;
  dispose(): void;
}

/** Registers an editor (the monaco hook's mount) of a surface dictation
 * writes to as a target; undefined for others. */
export function attachEditorDictation(mount: MonacoEditorMount): EditorDictationHandle | undefined {
  if (!DICTATION_SURFACES.has(mount.surface)) return undefined;
  const { monaco, editor } = mount;
  const id = `editor-${++nextId}`;

  const readOnly = () => {
    const opt = monaco.editor?.EditorOption?.readOnly;
    return !editor.getModel() || (opt !== undefined && Boolean(editor.getOption(opt)));
  };
  const modelKey = (m: MonacoNs.editor.ITextModel) => m.id ?? String(m.uri);
  /** text over range as one step of the editor's undo; false when the
   * editor took nothing (it turned read-only). */
  const edit = (range: MonacoNs.IRange, text: string): boolean => {
    editor.pushUndoStop();
    const ok = editor.executeEdits('ai-dictation', [{ range, text, forceMoveMarkers: true }]);
    editor.pushUndoStop();
    return ok !== false;
  };
  const place = (model: MonacoNs.editor.ITextModel, start: number, text: string): EditorInsert['version'] => {
    const end = model.getPositionAt(start + text.length);
    editor.setPosition(end);
    editor.revealPositionInCenterIfOutsideViewport?.(end);
    // The keyboard back where the text went (a press on the HUD took it).
    editor.focus();
    return model.getAlternativeVersionId();
  };
  const rangeAt = (model: MonacoNs.editor.ITextModel, start: number, length: number): MonacoNs.IRange => {
    const a = model.getPositionAt(start);
    const b = model.getPositionAt(start + length);
    return { startLineNumber: a.lineNumber, startColumn: a.column, endLineNumber: b.lineNumber, endColumn: b.column };
  };

  const target: EditorDictationTarget = {
    id,
    surface: mount.surface,
    get label() {
      if (mount.surface === 'scratch') return t('ai.speech.target.scratch');
      const path = editor.getModel()?.uri?.path ?? '';
      return path.split('/').filter(Boolean).pop() || t('ai.speech.target.editor');
    },
    el: editor.getDomNode?.() ?? null,
    focusedAt: editor.hasTextFocus?.() ? Date.now() : 0,
    readOnly,
    cursorRect() {
      const pos = editor.getPosition();
      return pos ? editorPointRect(editor, pos) : undefined;
    },
    watch: (changed) => watchEditor(editor, changed),
    insert(text) {
      const model = editor.getModel();
      if (!model || readOnly() || !text) return undefined;
      // At the end of a selection, which is kept: dictation adds, never
      // replaces.
      const sel = editor.getSelection();
      const pos = sel ? { lineNumber: sel.endLineNumber, column: sel.endColumn } : editor.getPosition();
      if (!pos) return undefined;
      const range: MonacoNs.IRange = {
        startLineNumber: pos.lineNumber,
        startColumn: pos.column,
        endLineNumber: pos.lineNumber,
        endColumn: pos.column,
      };
      const previousText = model.getValueInRange(range);
      const start = model.getOffsetAt({ lineNumber: range.startLineNumber, column: range.startColumn });
      const ok = edit(range, text);
      return ok ? { model: modelKey(model), start, text, previousText, version: place(model, start, text) } : undefined;
    },
    canUndo(ins) {
      const model = editor.getModel();
      return !!model && modelKey(model) === ins.model && model.getAlternativeVersionId() === ins.version && !readOnly();
    },
    undo(ins) {
      const model = editor.getModel();
      if (!model || !target.canUndo(ins)) return false;
      void model.undo();
      return true;
    },
    replace(ins, text) {
      const model = editor.getModel();
      if (!model || !target.canUndo(ins) || !text) return undefined;
      // Back to before the dictation, then the new text over the same
      // selection: one step of undo from there, as the first was.
      void model.undo();
      const ok = edit(rangeAt(model, ins.start, ins.previousText.length), text);
      return ok ? { ...ins, text, version: place(model, ins.start, text) } : undefined;
    },
    replaceText(key, start, expected, text) {
      const model = editor.getModel();
      if (!model || modelKey(model) !== key || readOnly()) return undefined;
      if (start < 0 || start + expected.length > model.getValueLength()) return undefined;
      const range = rangeAt(model, start, expected.length);
      if (model.getValueInRange(range) !== expected) return undefined;
      const ok = edit(range, text);
      return ok ? { model: key, start, text, previousText: expected, version: place(model, start, text) } : undefined;
    },
    text() {
      const model = editor.getModel();
      if (!model || model.getValueLength() > MAX_EDITOR_TEXT) return undefined;
      return { model: modelKey(model), value: model.getValue() };
    },
    focus: () => editor.focus(),
  };

  const subs = [
    editor.onDidFocusEditorText?.(() => {
      target.focusedAt = Date.now();
    }),
  ];

  useEditorDictationTargets.setState((s) => ({ targets: { ...s.targets, [id]: target } }));
  return {
    target,
    dispose() {
      for (const s of subs) s?.dispose();
      useEditorDictationTargets.setState((s) => {
        if (s.targets[id] !== target) return s;
        const next = { ...s.targets };
        delete next[id];
        return { targets: next };
      });
    },
  };
}
