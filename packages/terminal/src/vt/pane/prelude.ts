// Prelude replay and scroll-position preservation helpers for TermPane.

import type { Prelude } from '../../preludes';
import { findPlace, noteScroll, takeScroll } from '../scrollMemory';
import { newFrame, type Frame, type Terminal } from '../terminal';
import { rowCols } from './types';

// What the pane writes after a prelude's bytes (replay). They are output a
// machine saved of a program, as untrusted as any program's: every state
// they may have set is brought back to the one of a new emulator
// (vt/terminal.ts makes each with libghostty-vt's defaults and grapheme
// clusters on), so that none of it reaches the live terminal, also when
// the core sends no first paint (it drops one above 4 MiB), which resets
// much of it.
const PRELUDE_RESET = [
  // A sequence the bytes cut short ends (CAN), and a hyperlink left open
  // is closed: every cell written after it would link to its target, and a
  // link is opened before the text's own.
  '\x18\x1b]8;;\x1b\\\x1b[0m',
  // The main screen, however the alternate one was entered (its content
  // is not kept), and there the same, a soft reset (margins, origin,
  // wrapping, insert, character sets, a visible cursor) and plain styles.
  '\x1b[?1049l\x1b[?1047l\x1b[?47l\x1b]8;;\x1b\\\x1b[!p\x1b[0m',
  // The alternate screen has a cursor and keyboard flags of its own: the
  // same there, while it is empty (entering it clears it).
  '\x1b[?1049h\x1b]8;;\x1b\\\x1b[!p\x1b[0m\x1b[<99u\x1b[=0;1u\x1b[?1049l',
  // Keys as a new emulator encodes them: no kitty keyboard flags (every
  // pushed set popped), no modifyOtherKeys, normal cursor and keypad keys,
  // Backspace sending DEL, Alt as an ESC prefix, the keypad following Num
  // Lock.
  '\x1b[<99u\x1b[=0;1u\x1b[>4;0m\x1b[?1l\x1b[?66l\x1b[?67l\x1b[?1035h\x1b[?1036h\x1b[?1039l',
  // Nothing reported that the live program did not ask for: the mouse in
  // any encoding, focus, pastes bracketed, the color scheme, the size in
  // band; no synchronized output held; and the wheel as arrow keys on the
  // alternate screen, as new.
  '\x1b[?9l\x1b[?1000l\x1b[?1001l\x1b[?1002l\x1b[?1003l\x1b[?1005l\x1b[?1006l\x1b[?1015l\x1b[?1016l\x1b[?1004l\x1b[?2004l' +
    '\x1b[?2031l\x1b[?2048l\x1b[?2026l\x1b[?1007h',
  // The display and the other modes: no reverse video, no slow scroll, no
  // autorepeat, no switching to 132 columns, grapheme clusters as wide as
  // Unicode has them, no local echo (SRM set), a line feed that only moves
  // down (LNM reset).
  '\x1b[?5l\x1b[?4l\x1b[?8l\x1b[?40l\x1b[?2027h\x1b[12h\x1b[20l',
  // The theme's palette, foreground, background and cursor colors, and
  // the cursor's style of the settings.
  '\x1b]104\x07\x1b]110\x07\x1b]111\x07\x1b]112\x07\x1b[0 q',
].join('');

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

/** Writes a prelude (@workspace/terminal/preludes) into a new emulator before the
 * first byte of its stream, resetting terminal state so none of the
 * prelude leaks into the live session and scrolling its content into
 * scrollback above the terminal's own history. */
export function replayPrelude(term: Terminal, p: Prelude) {
  const live = { cols: term.cols, rows: term.rows };
  if (p.cols && p.rows) term.resize(p.cols, p.rows);
  term.write(p.bytes);
  term.write(utf8.encode(PRELUDE_RESET));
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

/** The rows a frame shows, as trimmed text lines. */
export function frameText(frame: Frame): string[] {
  return frame.lines.map((r) => rowCols(r).text.trimEnd());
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
  if (!was || !term || term.altScreen) return;
  const show = (offset: number) => term.scroll(offset - term.scrollbar().offset);
  const offset = findPlace(was, {
    bar: () => term.scrollbar(),
    rowsAt: (at) => {
      show(at);
      term.update(frame);
      return frameText(frame);
    },
  });
  show(offset);
}
