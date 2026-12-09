// Pure bidirectional Markdown editor <-> preview scroll synchronization.
//
// Maps 1-based editor source line numbers to preview scroll offsets (and back)
// via piecewise-linear interpolation over parser-generated `[data-src-line]`
// block anchors, with an echo-suppression lock (120ms window) and rAF
// coalescing so dragging either pane smoothly drives the other without
// oscillation or jitter.

/** A measured Markdown preview block mapped to its 1-based source line span. */
export interface SyncAnchor {
  /** 1-based starting source line of this block. */
  line: number;
  /** 1-based ending source line of this block (>= line). */
  endLine: number;
  /** Vertical offset of the block top relative to the scroll container's content origin (px >= 0). */
  top: number;
  /** Vertical offset of the block bottom relative to the scroll container's content origin (px >= top). */
  bottom: number;
}

/** Control point in the piecewise-linear (line, scrollY) mapping. */
interface ControlPoint {
  line: number;
  y: number;
}

/** Default echo-suppression lock duration (ms) preventing scroll ping-pong. */
export const DEFAULT_SYNC_LOCK_MS = 120;

export type SyncDriver = 'source' | 'preview';

/** Minimal structural subset of Monaco's `IStandaloneCodeEditor` needed for line sync. */
export interface ScrollSyncEditorLike {
  getModel?(): { getLineCount?(): number } | null;
  getVisibleRanges?(): ReadonlyArray<{ startLineNumber: number }>;
  getScrollTop?(): number;
  setScrollTop?(newScrollTop: number): void;
  getTopForLineNumber?(lineNumber: number): number;
  revealLineNearTop?(lineNumber: number): void;
  revealLine?(lineNumber: number): void;
}

/** Measures `[data-src-line]` DOM block anchors inside `container`, deduplicated
 * by starting line (preferring tighter inner blocks like `<li>`/`<tr>` over outer
 * wrappers) and normalized to monotonically non-decreasing vertical offsets. */
export function collectSyncAnchors(container: HTMLElement): SyncAnchor[] {
  const containerRect = container.getBoundingClientRect();
  const baseTop = containerRect.top - container.scrollTop;
  const byLine = new Map<number, SyncAnchor>();

  const nodes = container.querySelectorAll<HTMLElement>('[data-src-line]');
  for (let i = 0; i < nodes.length; i++) {
    const el = nodes[i];
    const line = Number.parseInt(el.getAttribute('data-src-line') ?? '', 10);
    if (!Number.isInteger(line) || line < 1) continue;
    const rawEnd = Number.parseInt(el.getAttribute('data-src-line-end') ?? '', 10);
    const endLine = Number.isInteger(rawEnd) && rawEnd >= line ? rawEnd : line;
    const rect = el.getBoundingClientRect();
    if (!Number.isFinite(rect.top) || !Number.isFinite(rect.height)) continue;
    const top = Math.max(0, rect.top - baseTop);
    const bottom = Math.max(top, top + Math.max(0, rect.height));
    const existing = byLine.get(line);
    if (!existing) {
      byLine.set(line, { line, endLine, top, bottom });
    } else {
      const existingSpan = existing.endLine - existing.line;
      const nextSpan = endLine - line;
      if (nextSpan < existingSpan || (nextSpan === existingSpan && top < existing.top)) {
        byLine.set(line, { line, endLine, top, bottom });
      }
    }
  }

  const sorted = [...byLine.values()].sort((a, b) => a.line - b.line);
  let lastTop = 0;
  for (const anchor of sorted) {
    if (anchor.top < lastTop) {
      const height = Math.max(0, anchor.bottom - anchor.top);
      anchor.top = lastTop;
      anchor.bottom = lastTop + height;
    }
    lastTop = anchor.top;
  }
  return sorted;
}

function buildControlPoints(
  anchors: readonly SyncAnchor[],
  totalLines: number,
  scrollHeight: number,
  clientHeight: number,
): ControlPoint[] {
  const points: ControlPoint[] = [{ line: 1, y: 0 }];
  for (const a of anchors) {
    if (!Number.isFinite(a.line) || a.line < 1 || !Number.isFinite(a.top)) continue;
    const prev = points[points.length - 1];
    if (a.line <= prev.line) continue;
    points.push({ line: a.line, y: Math.max(prev.y, Math.max(0, a.top)) });
  }
  const lastPoint = points[points.length - 1];
  const lastAnchor = anchors.length > 0 ? anchors[anchors.length - 1] : undefined;
  const maxScroll = Math.max(0, scrollHeight - clientHeight);
  const safeTotal = Math.max(1, Math.floor(totalLines));
  const tailLine = Math.max(safeTotal + 1, lastAnchor ? lastAnchor.endLine + 1 : 2);
  const tailY = Math.max(
    lastPoint.y,
    lastAnchor && Number.isFinite(lastAnchor.bottom) ? Math.max(0, lastAnchor.bottom) : 0,
    Number.isFinite(scrollHeight) ? Math.max(0, scrollHeight) : 0,
    maxScroll,
  );
  if (tailLine > lastPoint.line) {
    points.push({ line: tailLine, y: tailY });
  }
  return points;
}

/** Maps a 1-based (possibly fractional) editor top line to a preview `scrollTop`
 * offset using piecewise-linear interpolation over measured block anchors. */
export function lineToPreviewScrollTop(
  line: number,
  anchors: readonly SyncAnchor[],
  totalLines: number,
  scrollHeight: number,
  clientHeight: number,
): number {
  const maxScroll = Math.max(0, scrollHeight - clientHeight);
  if (maxScroll <= 0) return 0;
  const safeTotal = Math.max(1, Math.floor(totalLines));
  const clampedLine = Math.min(safeTotal, Math.max(1, Number.isFinite(line) ? line : 1));
  if (clampedLine <= 1) return 0;

  if (anchors.length === 0) {
    if (safeTotal <= 1) return 0;
    const ratio = (clampedLine - 1) / (safeTotal - 1);
    return Math.min(maxScroll, Math.max(0, ratio * maxScroll));
  }

  const pts = buildControlPoints(anchors, safeTotal, scrollHeight, clientHeight);
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[i];
    const p1 = pts[i + 1];
    if (clampedLine <= p1.line) {
      const dl = p1.line - p0.line;
      const t = dl > 0 ? (clampedLine - p0.line) / dl : 0;
      const y = p0.y + t * (p1.y - p0.y);
      return Math.min(maxScroll, Math.max(0, y));
    }
  }
  return maxScroll;
}

/** Maps a preview container's `scrollTop` offset back to a 1-based (fractional)
 * editor source line using the exact inverse of `lineToPreviewScrollTop`. */
export function previewScrollTopToLine(
  scrollTop: number,
  anchors: readonly SyncAnchor[],
  totalLines: number,
  scrollHeight: number,
  clientHeight: number,
): number {
  const safeTotal = Math.max(1, Math.floor(totalLines));
  const maxScroll = Math.max(0, scrollHeight - clientHeight);
  if (maxScroll <= 0 || safeTotal <= 1) return 1;
  const y = Math.min(maxScroll, Math.max(0, Number.isFinite(scrollTop) ? scrollTop : 0));
  if (y <= 0) return 1;

  if (anchors.length === 0) {
    return 1 + (y / maxScroll) * (safeTotal - 1);
  }

  const pts = buildControlPoints(anchors, safeTotal, scrollHeight, clientHeight);
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[i];
    const p1 = pts[i + 1];
    const dy = p1.y - p0.y;
    if (dy <= 0) continue;
    if (y <= p1.y) {
      const t = (y - p0.y) / dy;
      const line = p0.line + t * (p1.line - p0.line);
      return Math.min(safeTotal, Math.max(1, line));
    }
  }
  return safeTotal;
}

/** Reads the 1-based fractional top visible source line from a Monaco editor
 * (word-wrap and folding aware via `getTopForLineNumber`). */
export function getEditorTopLine(editor: ScrollSyncEditorLike): number {
  const totalLines = Math.max(1, editor.getModel?.()?.getLineCount?.() ?? 1);
  const ranges = editor.getVisibleRanges?.();
  if (ranges && ranges.length > 0) {
    const firstLine = Math.min(totalLines, Math.max(1, Math.floor(ranges[0].startLineNumber)));
    if (typeof editor.getScrollTop === 'function' && typeof editor.getTopForLineNumber === 'function') {
      const scrollTop = editor.getScrollTop();
      const lineTop = editor.getTopForLineNumber(firstLine);
      const nextTop = firstLine < totalLines ? editor.getTopForLineNumber(firstLine + 1) : lineTop;
      const span = nextTop - lineTop;
      if (span > 0 && scrollTop >= lineTop) {
        return firstLine + Math.min(0.999, Math.max(0, (scrollTop - lineTop) / span));
      }
    }
    return firstLine;
  }

  if (typeof editor.getScrollTop === 'function' && typeof editor.getTopForLineNumber === 'function') {
    const scrollTop = Math.max(0, editor.getScrollTop());
    let lo = 1;
    let hi = totalLines;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (editor.getTopForLineNumber(mid) <= scrollTop) lo = mid;
      else hi = mid - 1;
    }
    const lineTop = editor.getTopForLineNumber(lo);
    const nextTop = lo < totalLines ? editor.getTopForLineNumber(lo + 1) : lineTop;
    const span = nextTop - lineTop;
    if (span > 0 && scrollTop >= lineTop) {
      return lo + Math.min(0.999, Math.max(0, (scrollTop - lineTop) / span));
    }
    return lo;
  }

  return 1;
}

/** Scrolls a Monaco editor smoothly so 1-based fractional `line` aligns with
 * the top edge of the viewport. */
export function setEditorTopLine(editor: ScrollSyncEditorLike, line: number): void {
  const totalLines = Math.max(1, editor.getModel?.()?.getLineCount?.() ?? 1);
  const clamped = Math.min(totalLines, Math.max(1, Number.isFinite(line) ? line : 1));
  const baseLine = Math.floor(clamped);
  const frac = clamped - baseLine;
  if (typeof editor.setScrollTop === 'function' && typeof editor.getTopForLineNumber === 'function') {
    const top = editor.getTopForLineNumber(baseLine);
    const nextTop = baseLine < totalLines ? editor.getTopForLineNumber(baseLine + 1) : top;
    const span = Math.max(0, nextTop - top);
    const target = Math.max(0, Math.round(top + frac * span));
    editor.setScrollTop(target);
    return;
  }
  if (typeof editor.revealLineNearTop === 'function') editor.revealLineNearTop(baseLine);
  else editor.revealLine?.(baseLine);
}

export interface ScrollSyncAdapter {
  getSourceTopLine(): number;
  setSourceTopLine(line: number): void;
  getTotalLines(): number;
  getPreviewMetrics(): { scrollTop: number; scrollHeight: number; clientHeight: number };
  setPreviewScrollTop(scrollTop: number): void;
  getAnchors(): SyncAnchor[];
}

export interface MarkdownScrollSyncOptions {
  /** Echo-suppression lock window in ms (default: 120). */
  lockMs?: number;
  /** Optional notification invoked whenever a non-suppressed sync applies a line. */
  onSync?: (driver: SyncDriver, line: number) => void;
  /** Injectable clock for deterministic unit tests. */
  now?: () => number;
  /** Injectable requestAnimationFrame for deterministic unit tests. */
  scheduleFrame?: (cb: () => void) => number;
  /** Injectable cancelAnimationFrame for deterministic unit tests. */
  cancelFrame?: (id: number) => void;
}

export interface MarkdownScrollSync {
  /** Called on source editor scroll; coalesces into one rAF and suppresses preview echoes. */
  onSourceScroll(): void;
  /** Called on preview container scroll; coalesces into one rAF and suppresses source echoes. */
  onPreviewScroll(): void;
  /** Immediately aligns preview scroll to `line` (1-based) while suppressing preview echoes. */
  syncPreviewToLine(line: number): number;
  /** Immediately aligns source editor scroll to `line` (1-based) while suppressing source echoes. */
  syncSourceToLine(line: number): void;
  /** Computes the current 1-based top visible source line of the preview container. */
  readPreviewTopLine(): number;
  /** Whether scroll events from the opposite of `driver` are currently suppressed. */
  isLockedBy(driver: SyncDriver): boolean;
  /** Cancels any pending rAF and clears lock state. */
  dispose(): void;
}

const defaultNow = () => (typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now());
const defaultScheduleFrame = (cb: () => void): number =>
  typeof requestAnimationFrame === 'function' ? requestAnimationFrame(cb) : (setTimeout(cb, 16) as unknown as number);
const defaultCancelFrame = (id: number): void => {
  if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(id);
  else clearTimeout(id);
};

/** Creates a bidirectional Markdown scroll-sync coordinator with echo-suppression
 * locking (`source -> preview` and `preview -> source`, 120ms default) and rAF
 * coalescing. */
export function createMarkdownScrollSync(adapter: ScrollSyncAdapter, options: MarkdownScrollSyncOptions = {}): MarkdownScrollSync {
  const lockMs = Math.max(0, options.lockMs ?? DEFAULT_SYNC_LOCK_MS);
  const now = options.now ?? defaultNow;
  const scheduleFrame = options.scheduleFrame ?? defaultScheduleFrame;
  const cancelFrame = options.cancelFrame ?? defaultCancelFrame;

  let activeDriver: SyncDriver | null = null;
  let lockUntil = 0;
  let pendingDriver: SyncDriver | null = null;
  let pendingFrame: number | null = null;
  let disposed = false;

  const clearPending = () => {
    if (pendingFrame !== null) {
      cancelFrame(pendingFrame);
      pendingFrame = null;
    }
    pendingDriver = null;
  };

  const isLockedBy = (driver: SyncDriver): boolean => activeDriver === driver && now() < lockUntil;

  const lockFor = (driver: SyncDriver) => {
    activeDriver = driver;
    lockUntil = now() + lockMs;
  };

  const applySourceToPreview = () => {
    const line = adapter.getSourceTopLine();
    const metrics = adapter.getPreviewMetrics();
    const targetTop = lineToPreviewScrollTop(
      line,
      adapter.getAnchors(),
      adapter.getTotalLines(),
      metrics.scrollHeight,
      metrics.clientHeight,
    );
    lockFor('source');
    if (Math.abs(metrics.scrollTop - targetTop) > 0.5) {
      adapter.setPreviewScrollTop(targetTop);
    }
    options.onSync?.('source', line);
  };

  const applyPreviewToSource = () => {
    const metrics = adapter.getPreviewMetrics();
    const line = previewScrollTopToLine(
      metrics.scrollTop,
      adapter.getAnchors(),
      adapter.getTotalLines(),
      metrics.scrollHeight,
      metrics.clientHeight,
    );
    const currentLine = adapter.getSourceTopLine();
    lockFor('preview');
    if (Math.abs(currentLine - line) > 0.01) {
      adapter.setSourceTopLine(line);
    }
    options.onSync?.('preview', line);
  };

  const schedule = (driver: SyncDriver) => {
    if (disposed) return;
    if (pendingDriver === driver && pendingFrame !== null) return;
    clearPending();
    pendingDriver = driver;
    pendingFrame = scheduleFrame(() => {
      pendingFrame = null;
      const runDriver = pendingDriver;
      pendingDriver = null;
      if (disposed || !runDriver) return;
      if (runDriver === 'source') applySourceToPreview();
      else applyPreviewToSource();
    });
  };

  return {
    onSourceScroll(): void {
      if (disposed || isLockedBy('preview')) return;
      lockFor('source');
      schedule('source');
    },

    onPreviewScroll(): void {
      if (disposed || isLockedBy('source')) return;
      lockFor('preview');
      schedule('preview');
    },

    syncPreviewToLine(line: number): number {
      if (disposed) return 0;
      clearPending();
      const metrics = adapter.getPreviewMetrics();
      const targetTop = lineToPreviewScrollTop(
        line,
        adapter.getAnchors(),
        adapter.getTotalLines(),
        metrics.scrollHeight,
        metrics.clientHeight,
      );
      lockFor('source');
      adapter.setPreviewScrollTop(targetTop);
      return targetTop;
    },

    syncSourceToLine(line: number): void {
      if (disposed) return;
      clearPending();
      lockFor('preview');
      adapter.setSourceTopLine(line);
    },

    readPreviewTopLine(): number {
      const metrics = adapter.getPreviewMetrics();
      return previewScrollTopToLine(
        metrics.scrollTop,
        adapter.getAnchors(),
        adapter.getTotalLines(),
        metrics.scrollHeight,
        metrics.clientHeight,
      );
    },

    isLockedBy,

    dispose(): void {
      disposed = true;
      clearPending();
      activeDriver = null;
      lockUntil = 0;
    },
  };
}
