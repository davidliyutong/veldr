// Paths the explorer renamed or moved while the page runs, so that what
// showed a file goes along with it (docs/features/28-file-explorer.md): an
// editor of the old path shows the new one and takes its unsaved text
// along, and a save of text kept for an unmounted pane writes the file
// where it is now, never the old path again.
import { workingCopies } from '../../editor/workingCopy';
import { within } from '../../lib/paths';

interface Move {
  m: string;
  from: string;
  to: string;
}

/** The last moves, oldest first; enough for the panes a page has open. */
const moves: Move[] = [];
export const MAX_MOVES = 64;

/** Notes that path from (a file or a folder) of machine m is to now. */
export function noteMoved(m: string, from: string, to: string) {
  if (!from || !to || from === to) return;
  moves.push({ m, from, to });
  if (moves.length > MAX_MOVES) moves.splice(0, moves.length - MAX_MOVES);
  workingCopies.moveFilePrefix(m, from, to);
}

/** Where path of m is after the moves noted since (a file in a moved
 * folder moved with it); undefined when none moved it. */
export function movedTo(m: string, path: string): string | undefined {
  let p = path;
  for (const x of moves) {
    if (x.m !== m || !within(p, x.from)) continue;
    p = x.to + p.slice(x.from.length);
  }
  return p === path ? undefined : p;
}

/** Whether text kept for path `kept` belongs to an editor now showing path. */
export const sameFile = (m: string, kept: string, path: string) => kept === path || movedTo(m, kept) === path;

/** Forgets every move (tests). */
export function resetMoves() {
  moves.length = 0;
}
