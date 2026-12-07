// Mouse reporting, selection drag & autoscroll, wheel scrolling, context menu,
// and file/explorer drag-and-drop controller for TermPane.

import { carriesFiles } from '../../lib/drag';
import { carriesPaths } from '../../pathsDrag';
import { selectedLink } from '../../terminal/links';
import type { Metrics } from '../atlas';
import { forgetProgramClipboard, programClipboard, programClipboardCopied, userInput, userRelease } from '../clipboard';
import { openVtLink, vtHost } from '../host';
import { isMac, modsOf, mouseButton, wheelLines } from '../input';
import type { Frame, Terminal } from '../terminal';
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
  private wheelAccum = 0;
  private drag?: { kind: 'mouse'; button: number } | { kind: 'select'; x: number; y: number };
  private autoTimer?: number;

  constructor(private readonly h: PanePointerHost) {}

  install(signal: AbortSignal) {
    const host = this.h.host;
    host.addEventListener('mousedown', this.onMouseDown, { signal });
    host.addEventListener('wheel', this.onWheel, { passive: false, signal });
    host.addEventListener('contextmenu', this.onContextMenu, { signal });
    host.addEventListener('dragover', this.onDragOver, { signal });
    host.addEventListener('dragleave', this.onDragLeave, { signal });
    host.addEventListener('drop', this.onDrop, { signal });
    host.addEventListener('mouseleave', this.h.hoverMath.onMouseLeave, { signal });
    host.addEventListener('mousemove', this.onHostMove, { signal });
    window.addEventListener('mousemove', this.onMouseMove, { signal });
    window.addEventListener('mouseup', this.onMouseUp, { signal });
    window.addEventListener('keydown', this.h.hoverMath.onModifier, { signal });
    window.addEventListener('keyup', this.h.hoverMath.onModifier, { signal });
  }

  /** Scrolls the view to a row of the scrollback (the scrollbar). */
  scrollTo(offset: number) {
    const term = this.h.getTerm();
    if (!term) return;
    term.scroll(offset - term.scrollbar().offset);
    this.h.schedule();
  }

  dispose() {
    window.clearTimeout(this.autoTimer);
    this.autoTimer = undefined;
  }

  private cellAt(clientX: number, clientY: number) {
    return cellAtClient(this.h.host, this.h.getMetrics(), this.h.getDpr(), clientX, clientY);
  }

  private clampCell(c: { col: number; row: number }) {
    return clampCellCoord(c, this.h.getTerm());
  }

  /** The program gets the mouse (it asked, Shift not held, not read-only). */
  private mouseToProgram(ev: MouseEvent): boolean {
    return !!this.h.getTerm()?.mouseTracking && !ev.shiftKey && !this.h.o.viewOnly();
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
      this.drag = { kind: 'mouse', button };
      userInput();
      this.h.send(term.encodeMouse({ action: 'press', button, mods: modsOf(ev), x: c.px, y: c.py }), false);
      return;
    }
    if (ev.button !== 0) return;
    const cell = this.clampCell(c);
    term.selectPress(cell.col, cell.row, c.px, c.py, ev.timeStamp || performance.now());
    this.drag = { kind: 'select', x: ev.clientX, y: ev.clientY };
    this.h.schedule();
  };

  private onMouseMove = (ev: MouseEvent) => {
    const d = this.drag;
    const term = this.h.getTerm();
    if (!d || !term) return;
    const c = this.cellAt(ev.clientX, ev.clientY);
    if (d.kind === 'mouse') {
      this.h.send(term.encodeMouse({ action: 'motion', button: d.button, mods: modsOf(ev), x: c.px, y: c.py, held: true }), false);
      return;
    }
    if (!(ev.buttons & 1)) return this.onMouseUp(ev);
    d.x = ev.clientX;
    d.y = ev.clientY;
    const cell = this.clampCell(c);
    term.selectDrag(cell.col, cell.row, c.px, c.py);
    this.h.schedule();
    this.autoscroll();
  };

  /** Scrolls while a selection drag is held past the top or bottom edge. */
  private autoscroll() {
    const term = this.h.getTerm();
    if (!term || this.drag?.kind !== 'select' || !term.autoscroll) {
      window.clearTimeout(this.autoTimer);
      this.autoTimer = undefined;
      return;
    }
    if (this.autoTimer !== undefined) return;
    this.autoTimer = window.setTimeout(() => {
      this.autoTimer = undefined;
      const d = this.drag;
      const curTerm = this.h.getTerm();
      if (d?.kind !== 'select' || !curTerm) return;
      const c = this.cellAt(d.x, d.y);
      const cell = this.clampCell(c);
      curTerm.selectAutoscroll(cell.col, cell.row, c.px, c.py);
      this.h.schedule();
      this.autoscroll();
    }, 50);
  }

  private onMouseUp = (ev: MouseEvent) => {
    const d = this.drag;
    const term = this.h.getTerm();
    if (!d || !term) return;
    this.drag = undefined;
    window.clearTimeout(this.autoTimer);
    this.autoTimer = undefined;
    const c = this.cellAt(ev.clientX, ev.clientY);
    if (d.kind === 'mouse') {
      // The program may answer the release with a copy of what was dragged
      // over: the automatic gate counts from here, not from the press.
      userRelease();
      this.h.send(term.encodeMouse({ action: 'release', button: d.button, mods: modsOf(ev), x: c.px, y: c.py }), false);
      return;
    }
    const cell = this.clampCell(c);
    term.selectRelease(cell.col, cell.row);
    if (this.h.o.copyOnSelect()) this.h.copySelection();
  };

  /** Moves over the terminal without a button: programs tracking every
   * motion get it; links and formulas follow the pointer. */
  private onHostMove = (ev: MouseEvent) => {
    if (this.drag || overOverlay(ev.target)) return;
    this.h.hoverMath.updateHover(ev);
    this.h.hoverMath.updateMath(ev);
    const term = this.h.getTerm();
    if (term && this.mouseToProgram(ev) && term.mode(1003)) {
      const c = this.cellAt(ev.clientX, ev.clientY);
      this.h.send(term.encodeMouse({ action: 'motion', button: 0, mods: modsOf(ev), x: c.px, y: c.py }), false);
    }
  };

  private onWheel = (ev: WheelEvent) => {
    const term = this.h.getTerm();
    const m = this.h.getMetrics();
    if (!term || !m || overOverlay(ev.target)) return;
    ev.preventDefault();
    this.h.hoverMath.hideMath();
    const step = wheelLines(ev, m.ch / this.h.getDpr(), term.rows, this.wheelAccum);
    this.wheelAccum = step.accum;
    this.wheel(step.lines, ev.clientX, ev.clientY, modsOf(ev), ev.shiftKey);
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
    if (!!term.mouseTracking && !shift && !this.h.o.viewOnly()) {
      const c = this.cellAt(clientX, clientY);
      const button = lines < 0 ? 4 : 5;
      for (let i = 0; i < n; i++) this.h.send(term.encodeMouse({ action: 'press', button, mods, x: c.px, y: c.py }), false);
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
      forgetProgramClipboard();
      term.selectPress(cell.col, cell.row, c.px, c.py, performance.now());
    } else if (phase === 'drag') term.selectDrag(cell.col, cell.row, c.px, c.py);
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
      paste: this.h.o.viewOnly() || !navigator.clipboard?.readText ? undefined : () => this.h.pasteClipboard(),
      find: () => this.h.openFind(),
      selectAll: () => this.h.selectAll(),
      clear: term.altScreen ? undefined : () => this.h.clearHistory(),
      selection: selected || undefined,
    });
  };

  /** What a drop of this drag would paste: the explorer's paths (checked
   * first: they are on the machine already), files from outside the page,
   * or nothing. */
  private dropKind(ev: DragEvent): 'files' | 'paths' | undefined {
    const dt = ev.dataTransfer;
    if (!dt || this.h.o.viewOnly()) return undefined;
    if (carriesPaths(dt)) return this.h.o.onDropPaths && this.h.o.takesPaths?.(dt) ? 'paths' : undefined;
    return this.h.o.onDropFiles && carriesFiles(dt) ? 'files' : undefined;
  }

  private onDragOver = (ev: DragEvent) => {
    const kind = this.dropKind(ev);
    this.h.o.onDropTarget?.(kind);
    if (!kind) return;
    ev.preventDefault();
    ev.dataTransfer!.dropEffect = 'copy';
  };

  private onDragLeave = (ev: DragEvent) => {
    if (!this.h.host.contains(ev.relatedTarget as Node | null)) this.h.o.onDropTarget?.(undefined);
  };

  private onDrop = (ev: DragEvent) => {
    this.h.o.onDropTarget?.(undefined);
    const kind = this.dropKind(ev);
    if (!kind) return;
    ev.preventDefault();
    const dt = ev.dataTransfer!;
    if (kind === 'paths') {
      // Rows of another machine (a drag from another window) paste nothing.
      const text = this.h.o.onDropPaths!(dt);
      if (!text) return;
      this.h.o.activate();
      this.h.focus();
      this.h.paste(text);
      return;
    }
    this.h.o.activate();
    this.h.focus();
    void this.h.o.onDropFiles!(dt.items).then((text) => text && this.h.paste(text));
  };
}
