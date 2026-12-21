import { windowOf } from '@workspace/client-core/window';
// Link detection (OSC 8 hyperlinks and wrapped URLs/paths), Cmd/Ctrl hover
// underlines, and LaTeX math formula popover state machine for TermPane.

import { linksAround, linkTitle, safeUrl } from '../../links';
import { mathAt } from '../../math';
import { renderMath } from '../../mathRender';
import type { Cells } from '../renderer';
import { WIDE_HEAD, type Frame, type Row, type Terminal } from '../terminal';
import {
  MATH_APPROACH_MS,
  MATH_LEAVE_MS,
  MATH_SHOW_MS,
  cellsKey,
  inTriangle,
  overPopover,
  rowCols,
  type PaneLink,
  type PaneOptions,
  type ShownMath,
} from './types';

/** The link at a cell: an OSC 8 hyperlink (web links only), or a URL or
 * path in the text, also one wrapped over several rows. */
export function linkAtCell(frame: Frame, term: Terminal | undefined, col: number, row: number): PaneLink | undefined {
  const r = frame.lines[row];
  if (!r || col < 0 || col >= r.codes.length) return;
  if (r.link[col]) {
    const target = term?.hyperlinkAt(col, row);
    if (target && safeUrl(target)) {
      const spanOf = (y: number, seed: number): Cells | undefined => {
        const line = frame.lines[y];
        if (!line || !line.link[seed] || term?.hyperlinkAt(seed, y) !== target) return undefined;
        let a = seed;
        let b = seed + 1;
        while (a > 0 && line.link[a - 1] && term?.hyperlinkAt(a - 1, y) === target) a--;
        while (b < line.codes.length && line.link[b] && term?.hyperlinkAt(b, y) === target) b++;
        return { y, from: a, to: b };
      };
      const rowLinkEnd = (line: Row | undefined): number => {
        if (!line) return 0;
        let end = line.codes.length;
        while (end > 0 && line.wide[end - 1] === WIDE_HEAD) end--;
        return end;
      };
      const cur = spanOf(row, col)!;
      const cells: Cells[] = [cur];
      // Extend wrapped OSC 8 hyperlinks upward and downward across rows
      // (skipping trailing WIDE_HEAD spacer cells left when a wide char wraps).
      for (let y = row - 1; y >= 0 && cells[0].from === 0; y--) {
        const lastCol = rowLinkEnd(frame.lines[y]) - 1;
        const up = lastCol >= 0 ? spanOf(y, lastCol) : undefined;
        if (!up) break;
        cells.unshift(up);
      }
      for (let y = row + 1; y < frame.rows; y++) {
        const prevEnd = rowLinkEnd(frame.lines[y - 1]);
        if (prevEnd <= 0 || cells[cells.length - 1].to < prevEnd) break;
        const down = spanOf(y, 0);
        if (!down) break;
        cells.push(down);
      }
      return { cells, link: { kind: 'url', text: target } };
    }
  }
  const rowText = (y: number) => rowCols(frame.lines[y]);
  for (const l of linksAround(row, 0, frame.rows, rowText))
    if (l.cells.some((c) => c.y === row && col >= c.from && col < c.to)) return { cells: l.cells, link: { kind: l.kind, text: l.text } };
}

export interface PaneHoverMathHost {
  readonly host: HTMLElement;
  readonly o: PaneOptions;
  getFrame(): Frame;
  getTerm(): Terminal | undefined;
  isDisposed(): boolean;
  cellAt(clientX: number, clientY: number): { col: number; row: number; px: number; py: number };
  setHoverOverlay(cells: Cells[] | undefined): void;
  setMathOverlay(cells: Cells[] | undefined): void;
}

export class PaneHoverMathController {
  private hover?: PaneLink;
  private math?: ShownMath;
  private mathWant?: { cells: Cells[]; tex: string; display: boolean };
  private mathTimer?: number;
  private mathFrom?: { x: number; y: number };
  private lastPointer?: { x: number; y: number; popover?: boolean };

  constructor(private readonly h: PaneHoverMathHost) {}

  get currentHover(): PaneLink | undefined {
    return this.hover;
  }

  linkAt(col: number, row: number): PaneLink | undefined {
    return linkAtCell(this.h.getFrame(), this.h.getTerm(), col, row);
  }

  onModifier = (ev: KeyboardEvent) => {
    if (ev.key !== 'Meta' && ev.key !== 'Control') return;
    const p = this.lastPointer;
    if (!p) return;
    const at = { clientX: p.x, clientY: p.y, metaKey: ev.metaKey, ctrlKey: ev.ctrlKey };
    this.updateHover(at);
    if (!p.popover) this.updateMath(at);
  };

  /** Underlines the link under the pointer while Cmd/Ctrl is held. */
  updateHover(ev: { clientX: number; clientY: number; metaKey: boolean; ctrlKey: boolean; target?: EventTarget | null }) {
    this.lastPointer = { x: ev.clientX, y: ev.clientY, popover: overPopover(ev.target) };
    const c = this.h.cellAt(ev.clientX, ev.clientY);
    const next = ev.metaKey || ev.ctrlKey ? this.linkAt(c.col, c.row) : undefined;
    if (cellsKey(next?.cells) === cellsKey(this.hover?.cells)) return;
    this.hover = next;
    this.h.host.style.cursor = next ? 'pointer' : '';
    this.h.o.setTitle(next ? linkTitle(next.link) : '', next?.cells);
    this.h.setHoverOverlay(next?.cells);
  }

  /** Shows the formula under the pointer, rendered, once the pointer rests
   * on it; not while Cmd/Ctrl shows links. Over the popover the formula
   * stays; moving off it hides it after MATH_LEAVE_MS. */
  updateMath(ev: { clientX: number; clientY: number; metaKey?: boolean; ctrlKey?: boolean; target?: EventTarget | null }) {
    if (!this.h.o.onMath) return;
    const from = this.mathFrom;
    this.mathFrom = { x: ev.clientX, y: ev.clientY };
    if (overPopover(ev.target)) {
      windowOf(this.h.host).clearTimeout(this.mathTimer);
      this.mathWant = this.math;
      return;
    }
    // On the way to the popover the pointer crosses rows of other formulas:
    // the one shown stays, as long as the pointer keeps heading for it.
    if (this.math && from && this.towardPopover(from, ev.clientX, ev.clientY)) {
      windowOf(this.h.host).clearTimeout(this.mathTimer);
      this.mathWant = this.math;
      this.mathTimer = windowOf(this.h.host).setTimeout(() => this.hideMath(), MATH_APPROACH_MS);
      return;
    }
    const frame = this.h.getFrame();
    const c = this.h.cellAt(ev.clientX, ev.clientY);
    const want = !ev.metaKey && !ev.ctrlKey && this.h.o.mathHover() && c.row >= 0 && c.row < frame.rows;
    const found = want ? mathAt(c.col, c.row, 0, frame.rows, (y) => rowCols(frame.lines[y])) : undefined;
    const next = found && { cells: found.cells, tex: found.tex, display: found.display };
    const key = (x?: { cells: Cells[]; tex: string }) => (x ? `${cellsKey(x.cells)} ${x.tex}` : '');
    if (key(next) === key(this.mathWant)) return;
    if (!next) return this.leaveMath();
    this.mathWant = next;
    windowOf(this.h.host).clearTimeout(this.mathTimer);
    if (key(next) === key(this.math)) return;
    this.mathTimer = windowOf(this.h.host).setTimeout(() => void this.showMath(next), this.math ? 0 : MATH_SHOW_MS);
  }

  /** Typing, clicking and scrolling move on from a formula. */
  hideMath() {
    windowOf(this.h.host).clearTimeout(this.mathTimer);
    this.mathWant = undefined;
    this.setMath(undefined);
  }

  onMouseLeave = (ev: MouseEvent) => {
    if (!overPopover(ev.relatedTarget)) this.leaveMath();
  };

  dispose() {
    windowOf(this.h.host).clearTimeout(this.mathTimer);
  }

  private towardPopover(from: { x: number; y: number }, x: number, y: number): boolean {
    // The card lies over the page (plugins/terminals/ui/MathPopover.tsx), one open at a time.
    const el = this.h.host.ownerDocument.querySelector('.math-popover[data-state="open"]');
    if (!el) return false;
    const r = el.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) return false;
    let a: [number, number];
    let b: [number, number];
    if (from.y < r.top)
      [a, b] = [
        [r.left, r.top],
        [r.right, r.top],
      ];
    else if (from.y > r.bottom)
      [a, b] = [
        [r.left, r.bottom],
        [r.right, r.bottom],
      ];
    else if (from.x < r.left)
      [a, b] = [
        [r.left, r.top],
        [r.left, r.bottom],
      ];
    else
      [a, b] = [
        [r.right, r.top],
        [r.right, r.bottom],
      ];
    return inTriangle(x, y, [from.x, from.y], a, b);
  }

  private leaveMath() {
    this.mathWant = undefined;
    windowOf(this.h.host).clearTimeout(this.mathTimer);
    if (this.math) this.mathTimer = windowOf(this.h.host).setTimeout(() => this.setMath(undefined), MATH_LEAVE_MS);
  }

  private async showMath(want: { cells: Cells[]; tex: string; display: boolean }) {
    const html = await renderMath(want.tex, want.display);
    if (this.h.isDisposed() || this.mathWant !== want) return;
    this.setMath(html ? { ...want, html } : undefined);
  }

  private setMath(m: ShownMath | undefined) {
    if (m === this.math) return;
    this.math = m;
    this.h.o.onMath?.(m);
    this.h.setMathOverlay(m?.cells);
  }
}
