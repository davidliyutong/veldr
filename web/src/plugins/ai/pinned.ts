// Explain and Translate results pinned as panes (Pin as Pane on the result
// card): the pane's leaf names only what it is ({task, lang}); the result
// itself is kept in this browser's storage by machine and pane, as a
// scratchpad's text is, since a layout goes to every client on each change
// and a result may be tens of kilobytes. A result goes once its pane leaves
// its machine's layout (closed, its tab or workspace closed) or the machine
// is removed, and at most MAX_PINNED are kept (the oldest go first).
import { storage } from '../../brand';
import { useStore } from '../../state/store';
import { useTerms, type MachineTerms } from '../../state/terms';
import * as L from '../../workbench/layout';
import type { OverlayState } from './state';

export { AI_PLUGIN, RESULT_VIEW } from './resultView';
const KEY = 'ai.pinned';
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

type Kept = Record<string, PinnedResult>;
const keyOf = (m: string, id: string) => `${m}\n${id}`;

function read(): Kept {
  try {
    const v: unknown = JSON.parse(storage.get(KEY) ?? '{}');
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Kept) : {};
  } catch {
    return {};
  }
}

function write(kept: Kept) {
  if (Object.keys(kept).length) storage.set(KEY, JSON.stringify(kept));
  else storage.remove(KEY);
}

/** The result pinned as pane id of machine m; undefined when this browser
 * does not have it (pinned in another, or forgotten). */
export function pinnedResult(m: string, id: string): PinnedResult | undefined {
  const v = read()[keyOf(m, id)];
  return v && typeof v.result === 'string' ? v : undefined;
}

/** Keeps a result for pane id of machine m, forgetting the oldest beyond
 * MAX_PINNED. */
export function keepPinned(m: string, id: string, result: PinnedResult) {
  const kept = read();
  kept[keyOf(m, id)] = result;
  const keys = Object.keys(kept).sort((a, b) => (kept[a]!.at ?? 0) - (kept[b]!.at ?? 0));
  for (const k of keys.slice(0, Math.max(0, keys.length - MAX_PINNED))) delete kept[k];
  write(kept);
}

/** Forgets the results of panes gone: of machines removed, and of panes a
 * machine's layout (when it is read) no longer has. A machine whose layout
 * is not read keeps them. */
export function dropGonePinned(machines: Record<string, MachineTerms> = useTerms.getState().machines) {
  const kept = read();
  const known = useStore.getState().machines;
  let changed = false;
  for (const k of Object.keys(kept)) {
    const [m, id] = k.split('\n');
    const layout = machines[m!]?.layout;
    const removed = Object.keys(known).length > 0 && !known[m!];
    if (removed || (layout && !L.findLeaf(layout, L.viewKey(id!)))) {
      delete kept[k];
      changed = true;
    }
  }
  if (changed) write(kept);
}

/** Follows the layouts, forgetting the results of panes gone; returns a
 * function that stops it. */
export function followPinned(): () => void {
  dropGonePinned();
  let last: unknown;
  return useTerms.subscribe((s) => {
    if (s.machines === last) return;
    last = s.machines;
    dropGonePinned(s.machines);
  });
}
