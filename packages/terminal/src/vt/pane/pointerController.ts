import { windowOf } from '@workspace/client-core/window';
// Mouse reporting, selection drag & autoscroll, wheel scrolling and the
// context menu for TermPane. What is dropped on the pane is the page's
// (TerminalView, through the kit's drop target).

import { selectedLink } from '../../links';
import type { Metrics } from '../atlas';
import { forgetProgramClipboard, programClipboard, programClipboardCopied, userInput, userRelease } from '../clipboard';
import { openVtLink, vtHost } from '../host';
import { isMac, modsOf, mouseButton, wheelLines } from '../input';
import type { Frame, Terminal } from '../terminal';
import { activeRows } from '../terminal/types';
import type { PaneHoverMathController } from './hoverMath';
import { cellAtClient, clampCellCoord, overOverlay, type PaneOptions } from './types';

export interface PanePointerHost {
  readonly host: HTMLElement;
  readonly o: PaneOptions;
  readonly hoverMath: PaneHoverMathController;
  getTerm(): Terminal | undefined;
  getFrame(): Frame;
  getMetrics(): Metrics | undefined;
  getDpr(): number;
  getScrollOffsetPx(): number;
  setScrollOffsetPx(px: number, deferComposite?: boolean): void;
  resetScrollOffset(): void;
  supportsSmoothScroll(): boolean;
  flushHistory(): void;
  focus(): void;
  send(bytes: Uint8Array, user?: boolean): void;
  paste(text: string, o?: { safeNewlines?: boolean }): void;
  copySelection(): void;
  pasteClipboard(): void;
  openFind(): void;
  selectAll(): void;
  clearHistory(): void;
  linkAt(col: number, row: number): { link: { kind: 'url' | 'path'; text: string } } | undefined;
  schedule(): void;
}

export class PanePointerController {
  /** Remainder in CSS px for discrete bypass wheelLines(). */
  private wheelAccum = 0;
  /** Remainder in device px for sub-row smooth wheel scrolling. */
  private smoothWheelAccum = 0;
  private drag?: { kind: 'mouse'; button: number; lastCol?: number; lastRow?: number } | { kind: 'select'; x: number; y: number };
  private lastMoveCell?: { col: number; row: number };
  private autoTimer?: number;

  constructor(private readonly h: PanePointerHost) {}

  install(signal: AbortSignal) {
    const host = this.h.host;
    host.addEventListener('mousedown', this.onMouseDown, { signal });
    host.addEventListener('wheel', this.onWheel, { passive: false, signal });
    host.addEventListener('contextmenu', this.onContextMenu, { signal });
    host.addEventListener('mouseleave', this.onHostLeave, { signal });
    host.addEventListener('mousemove', this.onHostMove, { signal });
    windowOf(this.h.host).addEventListener('mousemove', this.onMouseMove, { signal });
    windowOf(this.h.host).addEventListener('mouseup', this.onMouseUp, { signal });
    windowOf(this.h.host).addEventListener('keydown', this.h.hoverMath.onModifier, { signal });
    windowOf(this.h.host).addEventListener('keyup', this.h.hoverMath.onModifier, { signal });
  }

  /** Scrolls the view to a (possibly fractional) row of the scrollback (the scrollbar). */
  scrollTo(offset: number) {
    if (!Number.isFinite(offset)) return;
    this.h.flushHistory();
    this.h.hoverMath.hideMath();
    const term = this.h.getTerm();
    if (!term) return;
    const bar = term.scrollbar();
    const maxOffset = Math.max(0, bar.total - bar.len);
    const clamped = Math.max(0, Math.min(maxOffset, offset));
    const m = this.h.getMetrics();
    const reducedMotion = this.h.host.ownerDocument?.documentElement?.dataset?.motion === 'reduced';
    if (!m || reducedMotion || !this.h.supportsSmoothScroll() || term.altScreen || maxOffset === 0) {
      const intOffset = Math.round(clamped);
      this.wheelAccum = 0;
      this.smoothWheelAccum = 0;
      this.h.resetScrollOffset();
      if (intOffset !== bar.offset) {
        term.scroll(intOffset - bar.offset);
        this.h.schedule();
      }
      return;
    }
    const ch = m.ch;
    const posPx = Math.min(maxOffset * ch, Math.max(0, Math.round(clamped * ch)));
    const nextOffset = Math.min(maxOffset, Math.floor(posPx / ch));
    const nextSub = nextOffset >= maxOffset ? 0 : posPx - nextOffset * ch;
    this.wheelAccum = 0;
    this.smoothWheelAccum = 0;
    if (nextOffset !== bar.offset) {
      this.h.hoverMath.clearHover();
      this.h.setScrollOffsetPx(nextSub, true);
      term.scroll(nextOffset - bar.offset);
      this.h.schedule();
    } else {
      if (nextSub !== this.h.getScrollOffsetPx()) this.h.hoverMath.clearHover();
      this.h.setScrollOffsetPx(nextSub);
    }
  }

  dispose() {
    windowOf(this.h.host).clearTimeout(this.autoTimer);
    this.autoTimer = undefined;
  }

  private cellAt(clientX: number, clientY: number) {
    return cellAtClient(this.h.host, this.h.getMetrics(), this.h.getDpr(), clientX, clientY, this.h.getScrollOffsetPx());
  }

  private clampCell(c: { col: number; row: number }) {
    return clampCellCoord(c, this.h.getTerm(), activeRows(this.h.getFrame()));
  }

  /** The program gets the mouse (it asked, Shift not held, not read-only). */
  private mouseToProgram(ev: MouseEvent): boolean {
    return !!this.h.getTerm()?.mouseTracking && !ev.shiftKey;
  }

  private onMouseDown = (ev: MouseEvent) => {
    if ((ev.target as Element | null)?.closest?.('button, input, .math-popover, .find-bar, .term-scrollbar, [data-term-overlay]')) return;
    this.h.hoverMath.hideMath();
    const term = this.h.getTerm();
    if (!term) return;
    ev.preventDefault();
    this.h.focus();
    this.h.o.activate();
    const c = this.cellAt(ev.clientX, ev.clientY);
    // Cmd/Ctrl+click opens links.
    const hover = this.h.hoverMath.currentHover;
    if (hover && (ev.metaKey || ev.ctrlKey) && ev.button === 0) {
      openVtLink(hover.link, this.h.o.linkContext());
      return;
    }
    // The right button (and Ctrl+click on macOS) opens the menu (onContextMenu).
    if (ev.button === 2 || (isMac && ev.ctrlKey && ev.button === 0)) return;
    forgetProgramClipboard();
    if (this.mouseToProgram(ev)) {
      term.clearSelection();
      const button = mouseButton(ev.button);
      this.drag = { kind: 'mouse', button, lastCol: c.col, lastRow: c.row };
      userInput();
      this.h.send(term.encodeMouse({ action: 'press', button, mods: modsOf(ev), x: c.px, y: c.rawPy }), false);
      return;
    }
    if (ev.button !== 0) return;
    this.h.flushHistory();
    const cell = this.clampCell(c);
    term.selectPress(cell.col, cell.row, c.px, c.rawPy, ev.timeStamp || performance.now());
    this.drag = { kind: 'select', x: ev.clientX, y: ev.clientY };
    this.h.schedule();
  };

  private onMouseMove = (ev: MouseEvent) => {
    const d = this.drag;
    const term = this.h.getTerm();
    if (!d || !term) return;
    const c = this.cellAt(ev.clientX, ev.clientY);
    if (d.kind === 'mouse') {
      const sameCell = d.lastCol === c.col && d.lastRow === c.row;
      d.lastCol = c.col;
      d.lastRow = c.row;
      if (!sameCell || term.mode(1016)) {
        this.h.send(term.encodeMouse({ action: 'motion', button: d.button, mods: modsOf(ev), x: c.px, y: c.rawPy, held: true }), false);
      }
      return;
    }
    if (!(ev.buttons & 1)) return this.onMouseUp(ev);
    d.x = ev.clientX;
    d.y = ev.clientY;
    const cell = this.clampCell(c);
    term.selectDrag(cell.col, cell.row, c.px, c.rawPy);
    this.h.schedule();
    this.autoscroll();
  };

  /** Scrolls while a selection drag is held past the top or bottom edge. */
  private autoscroll() {
    const term = this.h.getTerm();
    if (!term || this.drag?.kind !== 'select' || !term.autoscroll) {
      windowOf(this.h.host).clearTimeout(this.autoTimer);
      this.autoTimer = undefined;
      return;
    }
    if (this.autoTimer !== undefined) return;
    this.autoTimer = windowOf(this.h.host).setTimeout(() => {
      this.autoTimer = undefined;
      const d = this.drag;
      const curTerm = this.h.getTerm();
      if (d?.kind !== 'select' || !curTerm) return;
      this.h.resetScrollOffset();
      const c = this.cellAt(d.x, d.y);
      const cell = this.clampCell(c);
      curTerm.selectAutoscroll(cell.col, cell.row, c.px, c.rawPy);
      this.h.schedule();
      this.autoscroll();
    }, 50);
  }

  private onMouseUp = (ev: MouseEvent) => {
    const d = this.drag;
    const term = this.h.getTerm();
    if (!d || !term) return;
    this.drag = undefined;
    windowOf(this.h.host).clearTimeout(this.autoTimer);
    this.autoTimer = undefined;
    const c = this.cellAt(ev.clientX, ev.clientY);
    if (d.kind === 'mouse') {
      // The program may answer the release with a copy of what was dragged
      // over: the automatic gate counts from here, not from the press.
      userRelease();
      this.h.send(term.encodeMouse({ action: 'release', button: d.button, mods: modsOf(ev), x: c.px, y: c.rawPy }), false);
      return;
    }
    const cell = this.clampCell(c);
    term.selectRelease(cell.col, cell.row);
    if (this.h.o.copyOnSelect()) this.h.copySelection();
  };

  private onHostLeave = (ev: MouseEvent) => {
    this.lastMoveCell = undefined;
    this.h.hoverMath.onMouseLeave(ev);
  };

  /** Moves over the terminal without a button: programs tracking every
   * motion get it; links and formulas follow the pointer. */
  private onHostMove = (ev: MouseEvent) => {
    if (this.drag || overOverlay(ev.target)) return;
    const term = this.h.getTerm();
    const sendMouse = !!(term && this.mouseToProgram(ev) && term.mode(1003));
    const needCell = ev.metaKey || ev.ctrlKey || sendMouse;
    if (needCell) {
      const cell = this.cellAt(ev.clientX, ev.clientY);
      const sameCell = !!this.lastMoveCell && this.lastMoveCell.col === cell.col && this.lastMoveCell.row === cell.row;
      this.lastMoveCell = { col: cell.col, row: cell.row };
      this.h.hoverMath.updateHover(ev, cell);
      this.h.hoverMath.updateMath(ev, cell);
      if (sendMouse && (!sameCell || term.mode(1016))) {
        this.h.send(term.encodeMouse({ action: 'motion', button: 0, mods: modsOf(ev), x: cell.px, y: cell.rawPy }), false);
      }
      return;
    }
    this.lastMoveCell = undefined;
    this.h.hoverMath.updateHover(ev);
    this.h.hoverMath.updateMath(ev);
  };

  private onWheel = (ev: WheelEvent) => {
    const term = this.h.getTerm();
    const m = this.h.getMetrics();
    if (!term || !m || overOverlay(ev.target)) return;
    ev.preventDefault();
    this.h.hoverMath.hideMath();
    const dpr = this.h.getDpr();
    const lineHeightCss = m.ch / dpr;
    const reducedMotion = this.h.host.ownerDocument?.documentElement?.dataset?.motion === 'reduced';
    const bypass =
      (term.mouseTracking && !ev.shiftKey) || (term.altScreen && !ev.shiftKey) || reducedMotion || !this.h.supportsSmoothScroll();
    if (bypass) {
      this.smoothWheelAccum = 0;
      this.h.resetScrollOffset();
      const step = wheelLines(ev, lineHeightCss, term.rows, this.wheelAccum);
      this.wheelAccum = step.accum;
      this.wheel(step.lines, ev.clientX, ev.clientY, modsOf(ev), ev.shiftKey);
      return;
    }
    this.wheelAccum = 0;
    this.h.flushHistory();
    const bar = term.scrollbar();
    const maxOffset = Math.max(0, bar.total - bar.len);
    if (maxOffset === 0) {
      this.smoothWheelAccum = 0;
      this.h.resetScrollOffset();
      return;
    }
    let deltaCss = ev.deltaY;
    if (ev.deltaMode === 1) deltaCss *= lineHeightCss;
    else if (ev.deltaMode === 2) deltaCss *= lineHeightCss * term.rows;
    const deltaPx = deltaCss * dpr;
    const ch = m.ch;
    const curSub = this.h.getScrollOffsetPx();
    const maxPos = maxOffset * ch;
    const rawPos = bar.offset * ch + curSub + this.smoothWheelAccum + deltaPx;
    const clampedPos = Math.max(0, Math.min(maxPos, rawPos));
    const snappedPos = Math.min(maxPos, Math.max(0, Math.round(clampedPos)));
    this.smoothWheelAccum = rawPos <= 0 || rawPos >= maxPos ? 0 : clampedPos - snappedPos;
    const nextOffset = Math.min(maxOffset, Math.floor(snappedPos / ch));
    const nextSub = nextOffset >= maxOffset ? 0 : snappedPos - nextOffset * ch;
    if (nextOffset !== bar.offset) {
      this.h.hoverMath.clearHover();
      this.h.setScrollOffsetPx(nextSub, true);
      term.scroll(nextOffset - bar.offset);
      this.h.schedule();
    } else if (nextSub !== curSub) {
      this.h.hoverMath.clearHover();
      this.h.setScrollOffsetPx(nextSub);
    }
  };

  /** Turns the wheel by whole lines (negative: up) at a client position:
   * the program gets the wheel when it tracks the mouse, the arrow keys on
   * the alternate screen when it asked for those (less, man), else the view
   * scrolls through the scrollback. Shift keeps the wheel for the view. */
  wheel(lines: number, clientX: number, clientY: number, mods = 0, shift = false) {
    const term = this.h.getTerm();
    if (!term || !lines) return;
    this.h.hoverMath.hideMath();
    const n = Math.min(Math.abs(lines), 50);
    if (!!term.mouseTracking && !shift) {
      const c = this.cellAt(clientX, clientY);
      const button = lines < 0 ? 4 : 5;
      for (let i = 0; i < n; i++) this.h.send(term.encodeMouse({ action: 'press', button, mods, x: c.px, y: c.rawPy }), false);
      return;
    }
    // On the alternate screen without the mouse (less, man), the wheel is
    // the arrow keys (alternate scroll mode), as in Ghostty.
    if (term.altScreen && term.mode(1007) && !shift) {
      const code = lines < 0 ? 'ArrowUp' : 'ArrowDown';
      const key = term.encodeKey({ action: 'press', code, mods: 0 });
      for (let i = 0; i < n; i++) this.h.send(key, false);
      return;
    }
    this.h.flushHistory();
    this.h.resetScrollOffset();
    term.scroll(lines);
    this.h.schedule();
  }

  /** Selects text from a client position as a press, a drag and a release
   * of the mouse would (a touch held on the terminal, then moved). */
  select(phase: 'press' | 'drag' | 'release', clientX: number, clientY: number) {
    const term = this.h.getTerm();
    if (!term) return;
    const c = this.cellAt(clientX, clientY);
    const cell = this.clampCell(c);
    if (phase === 'press') {
      this.h.flushHistory();
      forgetProgramClipboard();
      term.selectPress(cell.col, cell.row, c.px, c.rawPy, performance.now());
    } else if (phase === 'drag') term.selectDrag(cell.col, cell.row, c.px, c.rawPy);
    else term.selectRelease(cell.col, cell.row);
    this.h.schedule();
  }

  /** Ends the selection. */
  clearSelection() {
    const term = this.h.getTerm();
    if (!term?.hasSelection) return;
    term.clearSelection();
    this.h.schedule();
  }

  private onContextMenu = (ev: MouseEvent) => {
    if ((ev.target as Element | null)?.closest?.('button, input, .find-bar, [data-term-overlay]')) return;
    const term = this.h.getTerm();
    // A client without a menu of its own leaves the browser's.
    if (!term || !vtHost.contextMenu) return;
    // Ctrl+click on macOS is a right click too, except the one opening a link.
    if (ev.ctrlKey && ev.button === 0 && this.h.hoverMath.currentHover) {
      ev.preventDefault();
      return;
    }
    const c = this.clampCell(this.cellAt(ev.clientX, ev.clientY));
    const selected = term.selectionText();
    const program = selected ? undefined : programClipboard(this.h.o.m);
    const fromSel = selected ? selectedLink(selected) : undefined;
    const atPointer = this.h.linkAt(c.col, c.row)?.link;
    const sel = this.h.getFrame().lines[c.row]?.sel;
    const inSel = !!sel && c.col >= sel[0] && c.col <= sel[1];
    const link = inSel ? (fromSel ?? atPointer) : (atPointer ?? fromSel);
    vtHost.contextMenu(ev, {
      ctx: this.h.o.linkContext(),
      link,
      copy: selected
        ? () => this.h.copySelection()
        : program
          ? () => {
              void navigator.clipboard?.writeText(program).catch(() => {});
              programClipboardCopied(program);
            }
          : undefined,
      paste: !navigator.clipboard?.readText ? undefined : () => this.h.pasteClipboard(),
      find: () => this.h.openFind(),
      selectAll: () => this.h.selectAll(),
      clear: term.altScreen ? undefined : () => this.h.clearHistory(),
      selection: selected || undefined,
    });
  };
}
