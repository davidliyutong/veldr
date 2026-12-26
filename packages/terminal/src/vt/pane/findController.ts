// Find-in-terminal controller for TermPane: tracks the shared useFind store,
// runs time-bounded incremental scrollback scans on rAF, and pushes match
// highlight ranges back to the pane's overlay.

import { findResult, useFind } from '../find';
import type { Overlay } from '../renderer';
import type { Terminal } from '../terminal';

export interface PaneFindHost {
  readonly m: string;
  readonly address: string;
  getTerm(): Terminal | undefined;
  isDisposed(): boolean;
  isHidden(): boolean;
  flushHistory(): void;
  resetScrollOffset(): void;
  onFind(text?: string): void;
  setOverlayMatches(matches: Overlay['matches'], schedule: boolean): void;
  schedule(): void;
}

export class PaneFindController {
  private findRaf?: number;
  private findPendingSelect = false;
  private findQuery = '';
  private offFind: () => void = () => {};

  constructor(private readonly h: PaneFindHost) {}

  start() {
    this.offFind = useFind.subscribe((st, prev) => this.findChanged(st, prev));
  }

  /** Opens find with the selection as the query when it is one short line. */
  openFind() {
    const text = this.h.getTerm()?.selectionText()?.trim();
    this.h.onFind(text && !text.includes('\n') && text.length <= 200 ? text : undefined);
  }

  cancelRaf() {
    if (this.findRaf !== undefined) {
      cancelAnimationFrame(this.findRaf);
      this.findRaf = undefined;
    }
  }

  scheduleTick() {
    if (this.findRaf !== undefined || this.h.isDisposed() || this.h.isHidden()) return;
    this.findRaf = requestAnimationFrame(() => {
      this.findRaf = undefined;
      this.stepFind();
    });
  }

  /** Resumes an incomplete search when a kept pane becomes visible again. */
  onShown() {
    const term = this.h.getTerm();
    if (this.findQuery && term && !term.findComplete()) this.scheduleTick();
  }

  /** Feeds newly written terminal output into an active search during draw(). */
  onTerminalChanged() {
    const term = this.h.getTerm();
    if (!term || !this.findQuery) return;
    const st = useFind.getState();
    if (st.terminal !== this.h.address || st.m !== this.h.m) return;
    const done = term.findFeed(4);
    this.matchesChanged(false);
    if (!done) this.scheduleTick();
  }

  /** Runs one time-bounded incremental search slice, continuing on rAF until complete. */
  private stepFind() {
    const term = this.h.getTerm();
    if (this.h.isDisposed() || !term || !this.findQuery) return;
    const done = term.findTick(4);
    let stepped = false;
    if (this.findPendingSelect && term.findState().total > 0) {
      stepped = term.findStep(1);
      if (stepped) this.h.resetScrollOffset();
      this.findPendingSelect = false;
    }
    this.matchesChanged();
    if (stepped) this.h.schedule();
    if (!done && !this.h.isHidden()) this.scheduleTick();
  }

  private findChanged(st: ReturnType<typeof useFind.getState>, prev: ReturnType<typeof useFind.getState>) {
    const term = this.h.getTerm();
    const mine = st.m === this.h.m && st.terminal === this.h.address;
    const was = prev.m === this.h.m && prev.terminal === this.h.address;
    if (!term) return;
    if (!mine) {
      if (was) {
        this.cancelRaf();
        this.findPendingSelect = false;
        this.findQuery = '';
        term.findStart('');
        this.matchesChanged();
      }
      return;
    }
    if (st.query !== this.findQuery || !was) {
      this.cancelRaf();
      this.findQuery = st.query;
      if (st.query) this.h.flushHistory();
      term.findStart(st.query);
      if (!st.query) {
        this.findPendingSelect = false;
        this.matchesChanged();
      } else {
        // Scan incrementally (4ms budget per frame); small buffers finish immediately.
        this.findPendingSelect = true;
        this.stepFind();
      }
    } else if (st.stepSeq !== prev.stepSeq) {
      let stepped = term.findStep(st.step);
      if (!stepped && !term.findComplete()) {
        term.findTick(8);
        stepped = term.findStep(st.step);
      }
      if (stepped) this.h.resetScrollOffset();
      this.findPendingSelect = false;
      this.matchesChanged();
      this.h.schedule();
    }
  }

  private matchesChanged(schedule = true) {
    const term = this.h.getTerm();
    if (!term) return;
    const matches = this.findQuery ? term.findMatches() : [];
    const st = this.findQuery ? term.findState() : { total: 0, selected: undefined };
    const s = useFind.getState();
    if (s.m === this.h.m && s.terminal === this.h.address && (s.total !== st.total || s.selected !== st.selected))
      findResult(st.total, st.selected);
    this.h.setOverlayMatches(matches, schedule);
  }

  dispose() {
    this.offFind();
    this.cancelRaf();
  }
}
