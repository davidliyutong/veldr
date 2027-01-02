// The cursor and the selection of an editor pane at its bottom right, as
// VS Code's status bar shows them: the cursor's line and column (a tab
// counting to its next stop), what one selection holds (characters, and its
// lines when it spans several), the number of cursors. It follows the
// editor's selection, model and option events, works at most once a frame
// and draws again only when its text changes. A click opens Go to Line.

import { useEffect, useState, type RefObject } from 'react';
import { t } from '@host/i18n';
import { Tooltip } from '@workspace/ui';
import type { CodeEditor } from '@host/editor';

/** The column VS Code's status bar shows for a (1-based) column of line:
 * every code point before it counts one, a tab up to the next multiple of
 * tabSize. */
export function statusColumn(line: string, column: number, tabSize: number): number {
  const end = Math.min(Math.max(column - 1, 0), line.length);
  const tab = Math.max(1, tabSize);
  let col = 0;
  for (let i = 0; i < end; i++) {
    const c = line.charCodeAt(i);
    if (c === 9) col += tab - (col % tab);
    else {
      col++;
      // A surrogate pair is one code point.
      if (c >= 0xd800 && c <= 0xdbff && i + 1 < end) i++;
    }
  }
  return col + 1;
}

/** A selection as Monaco gives it: its range, and where its cursor is. */
export interface SelectionLike {
  startLineNumber: number;
  startColumn: number;
  endLineNumber: number;
  endColumn: number;
  positionLineNumber: number;
  positionColumn: number;
}

/** What the status needs of a model. */
export interface ModelLike {
  getLineContent(line: number): string;
  getCharacterCountInRange(range: SelectionLike): number;
  getOptions?(): { tabSize: number };
}

/** What the status shows: the primary cursor's line and column, the
 * number of cursors, and the characters and lines the selections hold. */
export interface CursorInfo {
  line: number;
  col: number;
  cursors: number;
  chars: number;
  lines: number;
}

/** The lines a selection takes: one that ends at the start of a line does
 * not count that line (whole lines selected with Shift+Down). */
function linesOf(s: SelectionLike): number {
  const n = s.endLineNumber - s.startLineNumber + 1;
  return s.endColumn === 1 && s.endLineNumber > s.startLineNumber ? n - 1 : n;
}

const empty = (s: SelectionLike) => s.startLineNumber === s.endLineNumber && s.startColumn === s.endColumn;

/** The status of an editor's selections (the primary one first). */
export function cursorInfo(model: ModelLike, selections: readonly SelectionLike[]): CursorInfo | undefined {
  const primary = selections[0];
  if (!primary) return undefined;
  const tabSize = model.getOptions?.().tabSize ?? 4;
  let chars = 0;
  let lines = 0;
  for (const s of selections) {
    if (empty(s)) continue;
    chars += model.getCharacterCountInRange(s);
    lines += linesOf(s);
  }
  return {
    line: primary.positionLineNumber,
    col: statusColumn(model.getLineContent(primary.positionLineNumber), primary.positionColumn, tabSize),
    cursors: selections.length,
    chars,
    lines,
  };
}

/** The status's text: VS Code's, with a selection's lines when it spans
 * several. */
export function cursorLabel(c: CursorInfo): string {
  const v = { line: c.line, col: c.col, n: c.cursors, chars: c.chars, lines: c.lines };
  if (c.cursors > 1) {
    if (c.chars === 0) return t('files.cursor.cursors', v);
    return t(c.lines > 1 ? 'files.cursor.cursorsLines' : 'files.cursor.cursorsSelected', v);
  }
  if (c.chars === 0) return t('files.cursor.position', v);
  return t(c.lines > 1 ? 'files.cursor.selectedLines' : 'files.cursor.selected', v);
}

/** The status of editor now; empty without a model or a cursor. */
function labelOf(editor: CodeEditor): string {
  const model = editor.getModel?.();
  const selections = editor.getSelections?.();
  if (!model || !selections) return '';
  const info = cursorInfo(model, selections);
  return info ? cursorLabel(info) : '';
}

/** The status of the editor in ed while active, following it; tick changes
 * when another editor is in ed. While `!shown`, Monaco listeners detach while
 * keeping the last label intact (zero flicker), refreshing once on show. */
export function useCursorLabel(ed: RefObject<{ editor: CodeEditor } | undefined>, active: boolean, tick: number, shown = true): string {
  const [label, setLabel] = useState('');
  useEffect(() => {
    const editor = active ? ed.current?.editor : undefined;
    if (!editor) {
      setLabel('');
      return;
    }
    if (!shown) return;
    let frame = 0;
    const update = () => {
      frame = 0;
      setLabel(labelOf(editor));
    };
    // Cursor events come with every key and every move of a drag: one
    // count a frame.
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(update);
    };
    update();
    const subs = [
      editor.onDidChangeCursorSelection?.(schedule),
      editor.onDidChangeModel?.(schedule),
      editor.onDidChangeModelOptions?.(schedule),
    ];
    return () => {
      if (frame) cancelAnimationFrame(frame);
      for (const s of subs) s?.dispose();
    };
  }, [ed, active, tick, shown]);
  return label;
}

/** The status row under an editor; while active, also before the editor is
 * there, so the editor keeps its height when it comes. */
export function CursorStatus({
  ed,
  active,
  tick,
  shown = true,
}: {
  ed: RefObject<{ editor: CodeEditor } | undefined>;
  active: boolean;
  tick: number;
  shown?: boolean;
}) {
  const label = useCursorLabel(ed, active, tick, shown);
  if (!active) return null;
  return (
    <div className="files-editor-status">
      {label && (
        <Tooltip content={t('files.cursor.goTo')}>
          <button
            type="button"
            className="files-cursor"
            onClick={() => {
              const editor = ed.current?.editor;
              editor?.focus();
              editor?.trigger?.('status', 'editor.action.gotoLine', null);
            }}
          >
            {label}
          </button>
        </Tooltip>
      )}
    </div>
  );
}
