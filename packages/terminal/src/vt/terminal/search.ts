// Incremental and synchronous scrollback search backed by libghostty-vt.

import { OUT_OF_SPACE, SUCCESS, type Vt } from '../runtime';
import { viewportOf } from './gridRef';
import type { FindMatch } from './types';

export class TerminalSearch {
  private search = 0;

  constructor(
    private readonly vt: Vt,
    private readonly t: number,
    private readonly scratch: number,
  ) {}

  dispose() {
    if (this.search) this.vt.fn('ghostty_search_free')(this.search);
    this.search = 0;
  }

  /** Starts a search for text (ASCII letters ignore case) without running a
   * blocking full-scrollback scan; advance with tick() or feed().
   * An empty needle ends the search. */
  start(needle: string) {
    const vt = this.vt;
    const x = (n: string) => vt.fn(n);
    if (!needle) {
      if (this.search) x('ghostty_search_free')(this.search);
      this.search = 0;
      return;
    }
    if (!this.search) {
      this.search = vt.handle((s) => x('ghostty_search_new')(0, s, this.t));
      const sc = this.scratch;
      vt.dv().setInt32(sc, vt.enumValue('GhosttySearchScroll', 'IF_NEEDED'), true);
      x('ghostty_search_set')(this.search, vt.enumValue('GhosttySearchOption', 'SELECT_SCROLL'), sc);
    }
    const bytes = vt.encode(needle);
    const p = vt.copyIn(bytes);
    try {
      const S = this.scratch + 16;
      vt.dv().setUint32(S + vt.off('GhosttyString', 'ptr'), p, true);
      vt.dv().setUint32(S + vt.off('GhosttyString', 'len'), bytes.length, true);
      x('ghostty_search_set')(this.search, vt.enumValue('GhosttySearchOption', 'NEEDLE'), S);
    } finally {
      vt.free(p, Math.max(1, bytes.length));
    }
  }

  /** Whether the active search has finished scanning all scrollback pages. */
  complete(): boolean {
    if (!this.search) return true;
    const vt = this.vt;
    const p = this.scratch;
    vt.fn('ghostty_search_get')(this.search, vt.enumValue('GhosttySearchData', 'STATUS'), p);
    return vt.dv().getInt32(p, true) === vt.enumValue('GhosttySearchStatus', 'COMPLETE');
  }

  /** Advances an incremental search within `budgetMs` (and at least one step,
   * up to `maxPages` scrollback pages per call). Returns true when complete. */
  tick(budgetMs = 4, maxPages = 8): boolean {
    if (!this.search) return true;
    const vt = this.vt;
    const x = (n: string) => vt.fn(n);
    const get = x('ghostty_search_get');
    const feed = x('ghostty_search_feed');
    const tick = x('ghostty_search_tick');
    const stData = vt.enumValue('GhosttySearchData', 'STATUS');
    const stFeed = vt.enumValue('GhosttySearchStatus', 'FEED_REQUIRED');
    const stComplete = vt.enumValue('GhosttySearchStatus', 'COMPLETE');
    const p = this.scratch;
    const status = () => {
      get(this.search, stData, p);
      return vt.dv().getInt32(p, true);
    };
    const deadline = performance.now() + budgetMs;
    let pages = 0;
    while (pages < maxPages) {
      let st = status();
      if (st === stComplete) return true;
      if (st === stFeed) {
        feed(this.search);
        st = status();
        if (st === stComplete) return true;
      }
      tick(this.search, 64);
      pages++;
      if (performance.now() >= deadline) break;
    }
    return status() === stComplete;
  }

  /** Incrementally feeds newly written terminal output into the active search
   * and advances within `budgetMs`. Returns true when complete. */
  feed(budgetMs = 4, maxPages = 4): boolean {
    if (!this.search) return true;
    this.vt.fn('ghostty_search_feed')(this.search);
    return this.tick(budgetMs, maxPages);
  }

  /** Looks for text synchronously; an empty needle ends the search. */
  find(needle: string) {
    this.start(needle);
    if (this.search) this.vt.fn('ghostty_search_run')(this.search);
  }

  /** Brings the search up to date with new output. */
  refresh() {
    if (this.search) this.vt.fn('ghostty_search_run')(this.search);
  }

  /** Selects the next older (1) or newer (-1) match, scrolling to it. */
  step(dir: 1 | -1): boolean {
    if (!this.search) return false;
    return this.vt.fn(dir > 0 ? 'ghostty_search_select_next' : 'ghostty_search_select_prev')(this.search) === SUCCESS;
  }

  /** How many matches there are and which one is selected (0 is the newest). */
  state(): { total: number; selected: number | undefined } {
    if (!this.search) return { total: 0, selected: undefined };
    const vt = this.vt;
    const p = this.scratch;
    const data = (n: string) => vt.enumValue('GhosttySearchData', n);
    vt.fn('ghostty_search_get')(this.search, data('TOTAL_MATCHES'), p);
    const total = vt.dv().getUint32(p, true);
    const r = vt.fn('ghostty_search_get')(this.search, data('SELECTED_INDEX'), p);
    return { total, selected: r === SUCCESS ? vt.dv().getUint32(p, true) : undefined };
  }

  /** The matches on the screen as cells per row, and which is the selected one. */
  matches(cols: number, rows: number): FindMatch[] {
    if (!this.search) return [];
    const vt = this.vt;
    const x = (n: string) => vt.fn(n);
    const data = (n: string) => vt.enumValue('GhosttySearchData', n);
    const B = 'GhosttySelectionBuffer';
    const S = 'GhosttySelection';
    const buf = this.scratch + 704;
    vt.u8().fill(0, buf, buf + vt.size(B));
    if (x('ghostty_search_get')(this.search, data('VIEWPORT_MATCHES'), buf) !== OUT_OF_SPACE) return [];
    const n = vt.dv().getUint32(buf + vt.off(B, 'len'), true);
    if (!n) return [];
    const size = n * vt.size(S);
    const arr = vt.alloc(size);
    const out: FindMatch[] = [];
    try {
      const d = vt.dv();
      d.setUint32(buf + vt.off(B, 'ptr'), arr, true);
      d.setUint32(buf + vt.off(B, 'cap'), n, true);
      if (x('ghostty_search_get')(this.search, data('VIEWPORT_MATCHES'), buf) !== SUCCESS) return [];
      const cur = this.scratch + 768;
      const hasCur = x('ghostty_search_get')(this.search, data('SELECTED_MATCH'), cur) === SUCCESS;
      const curStart = hasCur ? viewportOf(vt, this.t, this.scratch, cur + vt.off(S, 'start')) : null;
      const count = vt.dv().getUint32(buf + vt.off(B, 'len'), true);
      for (let i = 0; i < count; i++) {
        const s = arr + i * vt.size(S);
        const a = viewportOf(vt, this.t, this.scratch, s + vt.off(S, 'start'));
        const b = viewportOf(vt, this.t, this.scratch, s + vt.off(S, 'end'));
        if (!a && !b) continue;
        const start = a ?? { x: 0, y: 0 };
        const end = b ?? { x: cols - 1, y: rows - 1 };
        const current = !!curStart && !!a && curStart.x === a.x && curStart.y === a.y;
        for (let y = start.y; y <= end.y && y < rows; y++)
          out.push({ y, from: y === start.y ? start.x : 0, to: (y === end.y ? end.x : cols - 1) + 1, current });
      }
    } finally {
      vt.free(arr, size);
    }
    return out;
  }
}
