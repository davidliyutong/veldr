// The sizes of a terminal on the phone. One another client sizes is shown
// at the largest text size at which its columns fit the screen's width (at
// most the phone's terminal text size), but never below a readable size
// (READABLE_FONT_PX): a terminal wider than that is wider than the screen,
// and the view follows its cursor (ui/TerminalScreen.tsx). Two fingers zoom
// between the size that shows it whole across the width and a size whose
// surface the GPU still takes. One the phone sizes ("Fit to phone") takes
// the phone's text size and as many columns and rows as fit the space it
// has. The first paint brings the history that fills the phone's screen,
// and scrolling to its top asks for more (HISTORY_STEPS).
import { measureCell, type Metrics } from '../../../web/src/vt/atlas.ts';
import type { Appearance } from '../../../web/src/vt/appearance.ts';

/** The smallest text a terminal is drawn at, CSS pixels. */
export const MIN_FONT_PX = 2;
/** The smallest text a terminal another client sizes is shown at until the
 * user zooms out, CSS pixels (at most the phone's terminal text size): about
 * a phone's smallest caption. At 390 px across, some 65 columns. */
export const READABLE_FONT_PX = 10;
/** Text sizes are quarter pixels: a pinch steps through few of them. */
export const FONT_STEP_PX = 0.25;
/** The largest terminal surface in device pixels a side: every phone's GPU
 * takes a texture this large. */
export const MAX_SURFACE_PX = 4096;
/** Zooming in goes up to this many times the phone's terminal text size. */
export const MAX_ZOOM = 3;

/** The history a first paint asks for: what fills the phone's screen (its
 * height in rows of the terminal's text), at most HISTORY_MAX_LINES; the
 * terminal's own rows come with the screen. */
export const HISTORY_MAX_LINES = 120;
/** The history asked for each time the user reaches the top of what came. */
export const HISTORY_STEPS: readonly number[] = [1000, 5000];
/** The height of a terminal row on the phone for attachHistoryLines, CSS pixels. */
const ROW_PX = 14;

export function attachHistoryLines(viewportHeight: number = typeof window === 'undefined' ? 0 : window.innerHeight): number {
  const rows = Math.ceil(Math.max(0, viewportHeight) / ROW_PX);
  return Math.max(0, Math.min(HISTORY_MAX_LINES, rows));
}

/** The history to ask for after `now` lines came and the user wants more;
 * undefined when none is. */
export function moreHistory(now: number): number | undefined {
  return HISTORY_STEPS.find((n) => n > now);
}

type MeasureContext = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
let ctx: MeasureContext | null | undefined;

function measureContext(): MeasureContext | null {
  if (ctx === undefined) {
    const c = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(8, 8) : document.createElement('canvas');
    ctx = (c.getContext('2d') as MeasureContext | null) ?? null;
  }
  return ctx;
}

/** The cell of a text size, as the terminal's pane measures it. */
export function cellAt(a: Appearance, fontSize: number, dpr: number): Metrics | undefined {
  const c = measureContext();
  return c ? measureCell(c, { ...a, fontSize }, dpr) : undefined;
}

const quarter = (px: number) => Math.floor(px / FONT_STEP_PX) * FONT_STEP_PX;

/** The largest text size (a quarter pixel, at most max) at which cols
 * columns fit width CSS pixels. */
export function fitWidthFont(a: Appearance, cols: number, width: number, dpr: number, max: number): number {
  if (cols <= 0 || width <= 0) return max;
  const room = Math.floor(width * dpr);
  let f = Math.max(MIN_FONT_PX, Math.min(max, quarter(width / cols / 0.55)));
  for (let i = 0; i < 200 && f > MIN_FONT_PX; i++) {
    const m = cellAt(a, f, dpr);
    if (!m || cols * m.cw <= room) return f;
    f = Math.max(MIN_FONT_PX, f - FONT_STEP_PX);
  }
  return MIN_FONT_PX;
}

/** The largest text size a cols × rows terminal is zoomed to: MAX_ZOOM
 * times base, and no surface side past MAX_SURFACE_PX. */
export function maxZoomFont(a: Appearance, cols: number, rows: number, dpr: number, base: number): number {
  let f = quarter(base * MAX_ZOOM);
  for (let i = 0; i < 400 && f > MIN_FONT_PX; i++) {
    const m = cellAt(a, f, dpr);
    if (!m || (cols * m.cw <= MAX_SURFACE_PX && rows * m.ch <= MAX_SURFACE_PX)) return f;
    f = Math.max(MIN_FONT_PX, f - 0.5);
  }
  return MIN_FONT_PX;
}

/** A text size kept between lo and hi, on a quarter pixel. */
export function clampFont(f: number, lo: number, hi: number): number {
  return Math.min(Math.max(quarter(f), lo), Math.max(lo, hi));
}
