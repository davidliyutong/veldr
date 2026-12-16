// The editor's quick diff, as VS Code's: bars in the gutter where the text
// differs from what version control has (lines added, changed, removed).
// A plugin (Git) provides the text a file is compared with via QuickDiffService;
// the editor diffs it with its own text, unsaved changes included, by lines.

import { isDiffSafeText, lineEdits, splitLines } from '@workspace/text/diff';
import type { QuickDiffApi, QuickDiffProvider } from '@host/services';
import { refreshDecorations } from './decorations';

export type { QuickDiffProvider };
export type LineChange = { kind: 'added' | 'modified'; start: number; end: number } | { kind: 'deleted'; after: number };

export function lineChanges(base: string, text: string): LineChange[] {
  if (base === text || !isDiffSafeText(base) || !isDiffSafeText(text)) return [];
  return lineEdits(splitLines(base), splitLines(text)).changes.map(({ after, removed, added }) =>
    added ? { kind: removed ? 'modified' : 'added', start: after + 1, end: after + added } : { kind: 'deleted', after },
  );
}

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

export const quickDiffApi: QuickDiffApi = { registerProvider: registerQuickDiff };
