// Explain and Translate results pinned as panes (Pin as Pane on the result
// card): the pane's leaf names only what it is ({task, lang}); the result
// itself is kept in this browser's storage by machine and pane, as a
// scratchpad's text is, since a layout goes to every client on each change
// and a result may be tens of kilobytes. A result goes once its pane leaves
// its machine's layout (closed, its tab or workspace closed) or the machine
// is removed, and at most MAX_PINNED are kept (the oldest go first).
import { paneRecords } from '@host/documents';
import type { OverlayState } from './state';

export { AI_PLUGIN, RESULT_VIEW } from './resultView';
/** The most results kept; pinning another forgets the oldest. */
export const MAX_PINNED = 20;

/** A result as it was pinned. */
export interface PinnedResult {
  task: OverlayState['task'];
  /** A translation's target language. */
  lang?: string;
  result: string;
  /** It reads as Markdown (resultIsMarkdown). */
  markdown: boolean;
  provider?: string;
  model?: string;
  /** When it was pinned (ms since the epoch). */
  at: number;
}

function isResult(value: unknown): value is PinnedResult {
  if (!value || typeof value !== 'object') return false;
  const { task, result, markdown, at, lang, provider, model } = value as Partial<PinnedResult>;
  return (
    (task === 'translate' || task === 'explain') &&
    typeof result === 'string' &&
    typeof markdown === 'boolean' &&
    Number.isFinite(at) &&
    [lang, provider, model].every((field) => field === undefined || typeof field === 'string')
  );
}

const records = paneRecords('ai.pinned', isResult, { newest: { count: MAX_PINNED, at: (result) => result.at } });
export const pinnedResult = records.get;
export const followPinned = records.follow;
export function keepPinned(m: string, id: string, result: PinnedResult) {
  return records.set(m, id, result);
}
