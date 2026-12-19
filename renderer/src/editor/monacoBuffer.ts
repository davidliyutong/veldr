// Shared Monaco text-buffer helpers (EOL detection, minimal-diff undo-preserving
// text application, BOM constant, and line-ending restoration) used by both the
// file explorer's EditorPane and the Git plugin's DiffPane so external reloads
// and hunk updates never call model.setValue() and wipe the user's Cmd+Z stack.

import type { WorkingCopy } from '../core/workingCopy';
import type { Monaco, TextModel } from './monaco';
export { restoreEols } from '../core/eol';

/** The UTF-8 byte order mark, as text. */
export const BOM = '\ufeff';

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

/** Puts text in model. Into text it showed already (preserveUndo = true),
 * applies the minimal changed range via pushEditOperations so cursor position
 * and Cmd+Z undo history stay intact, and a line-ending change as its own
 * undoable step; a brand-new model (preserveUndo = false) just takes it.
 * A model already holding the target text (normalized to its EOL) is left
 * untouched so setValue never clears its undo stack. */
export function applyText(monaco: Monaco, model: TextModel, text: string, preserveUndo: boolean): void {
  const eol = eolOf(text);
  const currentEol = typeof model.getEOL === 'function' ? model.getEOL() : '\n';
  if (preserveUndo && eol && eol !== currentEol && typeof model.pushEOL === 'function' && monaco.editor?.EndOfLineSequence) {
    model.pushStackElement?.();
    model.pushEOL(eol === '\r\n' ? monaco.editor.EndOfLineSequence.CRLF : monaco.editor.EndOfLineSequence.LF);
  }
  const activeEol = typeof model.getEOL === 'function' ? model.getEOL() : '\n';
  const want = text.replace(/\r\n|\r|\n/g, activeEol);
  const old = model.getValue();
  if (old === want) return;
  if (
    !preserveUndo ||
    typeof model.pushEditOperations !== 'function' ||
    typeof model.getPositionAt !== 'function' ||
    typeof monaco.Range !== 'function'
  ) {
    model.setValue(text);
    return;
  }
  const next = want;
  const max = Math.min(old.length, next.length);
  let a = 0;
  while (a < max && old.charCodeAt(a) === next.charCodeAt(a)) a++;
  let b = 0;
  while (b < max - a && old.charCodeAt(old.length - 1 - b) === next.charCodeAt(next.length - 1 - b)) b++;
  // Never split a UTF-16 surrogate pair or a CRLF pair.
  const high = (c: number) => c >= 0xd800 && c <= 0xdbff;
  if (a > 0 && (high(old.charCodeAt(a - 1)) || old[a - 1] === '\r')) a--;
  const end = old.length - b;
  if (b > 0 && (high(old.charCodeAt(end - 1)) || (old[end] === '\n' && old[end - 1] === '\r'))) b--;
  const from = model.getPositionAt(a);
  const to = model.getPositionAt(old.length - b);
  model.pushStackElement?.();
  model.pushEditOperations(
    [],
    [{ range: new monaco.Range(from.lineNumber, from.column, to.lineNumber, to.column), text: next.slice(a, next.length - b) }],
    () => null,
  );
  model.pushStackElement?.();
}

// A Monaco URI stays fixed for the lifetime of a model, even when a
// move changes the document's path. Only the working copy knows whether
// a model is ours. An old address can be occupied by a different draft.
export function attachTextModel(copy: WorkingCopy, monaco: Monaco, resource: { scheme: string; path: string; query: string }): TextModel {
  if (copy.model && !copy.model.isDisposed?.()) return copy.model as TextModel;
  let uri = monaco.Uri.from(resource);
  if (monaco.editor.getModel(uri)) {
    uri = monaco.Uri.from({ ...resource, query: resource.query + '&model=' + crypto.randomUUID() });
  }
  const model = monaco.editor.createModel(copy.raw, undefined, uri);
  copy.attachModel(model, copy.dirty ? copy.savedAt : model.getAlternativeVersionId(), (text) => applyText(monaco, model, text, true));
  return model;
}
