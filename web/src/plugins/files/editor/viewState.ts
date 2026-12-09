// Where the editor's views of a file were left (lib/docViewState.ts): the
// code editor's scroll and cursor, with Monaco's whole view state while the
// pane is there, and a Markdown file's mode and the source line at its top.
import { defineDocViewKind, isNonNegFinite, isPosInt, roundNonNeg } from '../../../lib/docViewState';
import type { EditorViewState } from '../../monaco';

/** How a Markdown file is shown in the editor pane. */
export type MarkdownMode = 'preview' | 'split' | 'source';

export interface CodeDocViewState {
  kind: 'code';
  scrollTop: number;
  scrollLeft: number;
  line?: number;
  col?: number;
  /** Monaco's view state: kept by pane in memory, never stored. */
  viewState?: EditorViewState;
}

export interface MarkdownDocViewState {
  kind: 'markdown';
  mode: MarkdownMode;
  /** The source line at the top of the view, from 1, fractional. */
  topLine: number;
  scrollTop?: number;
  previewScrollTop?: number;
}

export const codeDocView = defineDocViewKind<CodeDocViewState>({
  kind: 'code',
  valid: (o, stored) =>
    isNonNegFinite(o.scrollTop) &&
    isNonNegFinite(o.scrollLeft) &&
    (o.line === undefined || isPosInt(o.line)) &&
    (o.col === undefined || isPosInt(o.col)) &&
    (o.viewState === undefined || (!stored && typeof o.viewState === 'object' && o.viewState !== null)),
  isDefault: (s) => s.viewState === undefined && s.scrollTop <= 0 && s.scrollLeft <= 0 && (s.line ?? 1) <= 1 && (s.col ?? 1) <= 1,
  stored: (s) => ({
    kind: 'code',
    scrollTop: roundNonNeg(s.scrollTop),
    scrollLeft: roundNonNeg(s.scrollLeft),
    ...(s.line !== undefined && Number.isFinite(s.line) && s.line >= 1 ? { line: Math.floor(s.line) } : {}),
    ...(s.col !== undefined && Number.isFinite(s.col) && s.col >= 1 ? { col: Math.floor(s.col) } : {}),
  }),
});

export const markdownDocView = defineDocViewKind<MarkdownDocViewState>({
  kind: 'markdown',
  valid: (o) =>
    (o.mode === 'preview' || o.mode === 'split' || o.mode === 'source') &&
    typeof o.topLine === 'number' &&
    Number.isFinite(o.topLine) &&
    o.topLine >= 1 &&
    (o.scrollTop === undefined || isNonNegFinite(o.scrollTop)) &&
    (o.previewScrollTop === undefined || isNonNegFinite(o.previewScrollTop)),
  isDefault: (s) => s.mode === 'preview' && s.topLine <= 1 && (s.scrollTop ?? 0) <= 0 && (s.previewScrollTop ?? 0) <= 0,
  stored: (s) => ({
    kind: 'markdown',
    mode: s.mode,
    topLine: Number.isFinite(s.topLine) && s.topLine >= 1 ? Math.round(s.topLine * 1000) / 1000 : 1,
    ...(s.scrollTop !== undefined ? { scrollTop: roundNonNeg(s.scrollTop) } : {}),
    ...(s.previewScrollTop !== undefined ? { previewScrollTop: roundNonNeg(s.previewScrollTop) } : {}),
  }),
});
