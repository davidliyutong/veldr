// Prelude replay and scroll-position preservation helpers for TermPane.

import type { Prelude } from '../../preludes';
import { findPlace, noteScroll, takeScroll, type Place } from '../scrollMemory';
import { newFrame, type Frame, Terminal } from '../terminal';
import type { Vt } from '../runtime';
import { rowCols } from './types';

// Saved output runs only in an isolated terminal. Finish a truncated
// sequence and return to its primary screen to scroll the last rows and
// the note into history. No parser state or effects cross into the viewer.
const END_SAVED_OUTPUT = '\x18\x1b[?1049l\x1b[?1047l\x1b[?47l\x1b]8;;\x1b\\\x1b[!p\x1b[0m';

const utf8 = new TextEncoder();

/** The last row of the screen with something on it (a character, or a
 * background color), -1 for none. Uses a scratch frame sized to term's
 * current grid so replaying a prelude at its saved size never mutates
 * the pane's live frame. */
export function lastContentRow(term: Terminal): number {
  const frame = newFrame(term.cols, term.rows);
  term.update(frame);
  for (let y = frame.rows - 1; y >= 0; y--) {
    const r = frame.lines[y];
    for (let x = 0; x < r.codes.length; x++) if ((r.codes[x] !== 0 && r.codes[x] !== 32) || r.bg[x] !== -1) return y;
  }
  return -1;
}

export function prependPrelude(vt: Vt, dest: Terminal, p: Prelude, lines: number) {
  const saved = new Terminal(vt, dest.cols, dest.rows);
  try {
    saved.setScrollback(lines);
    replayPrelude(saved, p);
    dest.prependHistory(saved);
  } finally {
    saved.dispose();
  }
}

function replayPrelude(term: Terminal, p: Prelude) {
  const live = { cols: term.cols, rows: term.rows };
  if (p.cols && p.rows) term.resize(p.cols, p.rows);
  term.write(p.bytes);
  term.write(utf8.encode(END_SAVED_OUTPUT));
  const rows = term.rows;
  let last = lastContentRow(term);
  let tail = '';
  if (p.note) {
    tail = last + 1 < rows ? `\x1b[${last + 2};1H\x1b[2K` : `\x1b[${rows};1H\r\n`;
    tail += `\x1b[2m${p.note}\x1b[0m`;
    last = Math.min(last + 1, rows - 1);
  } else if (last >= 0) tail = `\x1b[${last + 1};1H`;
  // From row `last`, rows - 1 - last newlines reach the bottom and the
  // others scroll rows 0 to last away.
  if (last >= 0) tail += '\n'.repeat(rows);
  term.write(utf8.encode(`${tail}\x1b[H`));
  term.resize(live.cols, live.rows);
}

/** The visible rows a frame shows (excluding any below-overscan row), as trimmed text lines. */
export function frameText(frame: Frame): string[] {
  return frame.lines.slice(0, frame.rows).map((r) => rowCols(r).text.trimEnd());
}

/** Notes where the view is before its emulator goes (scrollMemory.ts). */
export function savePaneScroll(m: string, address: string, term: Terminal | undefined, viewed: boolean, frame: Frame, scope?: string) {
  // An emulator before its first paint shows nothing of where the view was.
  if (!term || !viewed) return;
  if (term.altScreen || term.atBottom) return noteScroll(m, address, undefined, scope);
  // A pane not shown has not read its rows since.
  term.update(frame);
  noteScroll(m, address, { ...term.scrollbar(), rows: frameText(frame) }, scope);
}

/** Scrolls a new emulator, its first paint in, where the view was left. */
export function restorePaneScroll(m: string, address: string, term: Terminal | undefined, frame: Frame) {
  const was = takeScroll(m, address);
  if (was && term) restorePlace(was, term, frame);
}

export function restorePlace(was: Place, term: Terminal, frame: Frame) {
  if (term.altScreen) return;
  const show = (offset: number) => term.scroll(offset - term.scrollbar().offset);
  const offset = findPlace(was, {
    bar: () => term.scrollbar(),
    rowsAt: (at) => {
      show(at);
      term.update(frame);
      return frameText(frame);
    },
    sliceRows: (startY, count) => term.screenRowsText(startY, count),
    searchRows: (needle) => term.searchScreenRows(needle),
  });
  show(offset);
}
