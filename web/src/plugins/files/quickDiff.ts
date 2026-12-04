// The editor's quick diff, as VS Code's: bars in the gutter where the text
// differs from what version control has (lines added, changed, removed).
// A plugin (Git) provides the text a file is compared with via QuickDiffService;
// the editor diffs it with its own text, unsaved changes included, by lines.

import {
  hasBinaryNul,
  isDiffSafeText,
  lineChanges,
  matchLines,
  MAX_DIFF_BYTES,
  MAX_DIFF_LINE_LENGTH,
  MAX_DIFF_LINES,
  MAX_EDITS,
  type LineChange,
} from '../../lib/lineDiff';
import { QuickDiffService, serviceRegistry, type QuickDiffApi, type QuickDiffProvider } from '../platform';
import { refreshDecorations } from './decorations';

export { hasBinaryNul, isDiffSafeText, lineChanges, matchLines, MAX_DIFF_BYTES, MAX_DIFF_LINE_LENGTH, MAX_DIFF_LINES, MAX_EDITS };
export type { LineChange, QuickDiffProvider };

let provider: QuickDiffProvider | undefined;

/** Sets the provider; returns the function that removes it. */
export function registerQuickDiff(p: QuickDiffProvider): () => void {
  provider = p;
  refreshDecorations();
  return () => {
    if (provider === p) provider = undefined;
    refreshDecorations();
  };
}

export const quickDiff = () => provider;

export const quickDiffApi: QuickDiffApi = {
  registerProvider: registerQuickDiff,
  lineChanges,
  quickDiff,
  matchLines,
  hasBinaryNul,
  isDiffSafeText,
  maxDiffBytes: MAX_DIFF_BYTES,
};

serviceRegistry.provide(QuickDiffService, quickDiffApi);
