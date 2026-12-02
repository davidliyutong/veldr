// The boards this browser opened lately, for the whiteboard tab's landing:
// board ids and when each was last shown in a pane, newest first, at most
// WHITEBOARD_RECENT_MAX, in this browser's storage (no titles, no scenes).
// Storage is per origin and each hub's UI is on an origin of its own (the
// desktop app's remote hubs too), so the list is the hub's. A deletion this
// page makes or hears of (the hub's broadcast) drops the board at once; ids
// the hub no longer has otherwise are not listed (the landing lists the
// hub's boards) and fall off the end as others are opened.
import { storage } from '../../brand';

/** The storage key (brand.ts prefixes it with the product's slug). */
export const WHITEBOARD_RECENT_KEY = 'whiteboard.recent';
/** How many opened boards are remembered. */
export const WHITEBOARD_RECENT_MAX = 30;

export interface RecentBoard {
  id: string;
  /** When the board was last shown in a pane (ms). */
  at: number;
}

/** What is kept, newest first; [] when nothing is or storage is unavailable. */
export function readRecent(): RecentBoard[] {
  try {
    const v: unknown = JSON.parse(storage.get(WHITEBOARD_RECENT_KEY) ?? '[]');
    if (!Array.isArray(v)) return [];
    return v
      .filter(
        (x): x is RecentBoard =>
          !!x && typeof x === 'object' && typeof x.id === 'string' && !!x.id && typeof x.at === 'number' && Number.isFinite(x.at),
      )
      .slice(0, WHITEBOARD_RECENT_MAX);
  } catch {
    return [];
  }
}

function write(list: readonly RecentBoard[]): RecentBoard[] {
  const kept = list.slice(0, WHITEBOARD_RECENT_MAX);
  try {
    if (kept.length) storage.set(WHITEBOARD_RECENT_KEY, JSON.stringify(kept));
    else storage.remove(WHITEBOARD_RECENT_KEY);
  } catch {
    /* storage unavailable: the list lasts as long as the page */
  }
  return kept;
}

/** Notes that board `id` was shown at `at`; returns the list now. */
export function rememberOpened(id: string, at = Date.now()): RecentBoard[] {
  return write([{ id, at }, ...readRecent().filter((r) => r.id !== id)]);
}

/** Drops boards from the list (deleted ones); returns the list now. */
export function forgetRecent(ids: ReadonlySet<string>): RecentBoard[] {
  const list = readRecent();
  const kept = list.filter((r) => !ids.has(r.id));
  return kept.length === list.length ? list : write(kept);
}
