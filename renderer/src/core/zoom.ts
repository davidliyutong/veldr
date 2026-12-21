import { isDomElement, commandWindow } from '@workspace/ui/window';
// The desktop app's zoom: the setting window.zoom (percent) is the one place
// it is kept, and the app's shell zooms its windows to it whenever it changes
// (desktop/src/main.ts), as it applies the theme. The commands (View › Zoom
// In, Zoom Out, Reset Zoom) step the setting through Chromium's levels; a
// window without the shell's zoom port does not run them.
//
// A pane's own zoom: a pinch on a trackpad over a terminal, an editor, a
// preview or a PDF zooms that pane's content alone, in the pane's own steps
// (a terminal's or an editor's font by 1 px between the font setting's
// bounds, a preview through the levels above, a PDF through its viewer's).
// Chromium sends a pinch as wheel events with ctrlKey set, the same events
// as Ctrl held with the wheel, so both zoom alike. A pane offers it with
// usePaneZoom; anywhere else a pinch does nothing, and never zooms the
// window. Reset Zoom resets the focused pane's own zoom when it has one,
// else the window's (commands.ts). The zoom lasts while the pane is open and
// is not saved. While a pane is zoomed its header shows how much, and
// pressing that resets it (PaneHeader.tsx): Ctrl held with the wheel zooms
// too, so a pane may be zoomed without the user meaning to.

import { paneKey } from './paneKey';
import { useEffect, useRef, useSyncExternalStore, type RefObject } from 'react';
import { hostCaps } from '../host';
import { resetSetting, setSetting, settingValue, useSettings } from './settings';

export const ZOOM_KEY = 'window.zoom';

/** The zoom levels the commands step through, in percent (Chromium's). */
export const ZOOM_LEVELS = [50, 67, 75, 80, 90, 100, 110, 125, 150, 175, 200, 250, 300] as const;

/** The next level above (1) or below (-1) a zoom; a zoom between levels goes
 * to the nearest one that way, and the ends stay where they are. */
export function zoomStep(current: number, dir: 1 | -1): number {
  const levels: readonly number[] = ZOOM_LEVELS;
  if (dir > 0) return levels.find((l) => l > current + 0.5) ?? Math.max(current, levels[levels.length - 1]);
  return [...levels].reverse().find((l) => l < current - 0.5) ?? Math.min(current, levels[0]);
}

/** The current zoom in percent. */
export function currentZoom(): number {
  const v = Number(settingValue(ZOOM_KEY));
  return Number.isFinite(v) && v > 0 ? v : 100;
}

/** Zooms in (1), out (-1) or back to 100% (0). */
export function zoom(dir: 1 | -1 | 0) {
  if (!hostCaps().zoom) return;
  if (dir === 0) {
    if (currentZoom() !== 100) void resetSetting(ZOOM_KEY);
    return;
  }
  const next = zoomStep(currentZoom(), dir);
  if (next !== currentZoom()) void setSetting(ZOOM_KEY, next);
}

// ---- a pane's own zoom ----

/** What a pane's content offers to a pinch. */
export interface PaneZoom {
  /** One step bigger (1) or smaller (-1); nothing past its bounds. */
  step(dir: 1 | -1): void;
  /** Whether it is zoomed away from its default. */
  zoomed(): boolean;
  /** Its zoom in percent of its default, which the pane's header shows
   * while it is zoomed; none from a content that shows its zoom itself (a
   * PDF's toolbar). */
  percent?(): number | undefined;
  /** Back to its default. */
  reset(): void;
}

/** A pinch's travel (CSS pixels of deltaY) for each step. Chromium makes a
 * pinch's deltaY -100·ln(scale), so a step is about a tenth bigger or
 * smaller. */
export const PINCH_STEP_PX = 10;
/** A wheel event this large is a mouse's notch (Ctrl held with the wheel):
 * one step, whatever its size. */
const NOTCH_PX = 50;
/** A pause this long (ms) ends a pinch: the next starts afresh. */
const PINCH_GAP_MS = 250;

const zooms = new Map<Element, { current: PaneZoom }>();
const watchers = new Set<() => void>();
const changed = () => {
  for (const fn of [...watchers]) fn();
};

/** Calls fn after a pane's own zoom changed, or a pane with one came or
 * went (the desktop app's Reset Zoom item and the panes' headers follow
 * it); returns the stop. */
export function watchPaneZooms(fn: () => void): () => void {
  watchers.add(fn);
  return () => void watchers.delete(fn);
}

/** The pinch under way: where, its travel since its last step, and when. */
let pinch: { at: Element | null; travel: number; last: number } = { at: null, travel: 0, last: -Infinity };

/** The step a pinch's wheel event over el makes: 1 bigger, -1 smaller, 0
 * none yet. */
function pinchStep(el: Element, ev: WheelEvent): 1 | -1 | 0 {
  const sign = ev.deltaY < 0 ? 1 : ev.deltaY > 0 ? -1 : 0;
  if (ev.deltaMode !== 0 || Math.abs(ev.deltaY) >= NOTCH_PX) {
    pinch = { at: null, travel: 0, last: -Infinity };
    return sign;
  }
  if (pinch.at !== el || ev.timeStamp - pinch.last > PINCH_GAP_MS) pinch = { at: el, travel: 0, last: ev.timeStamp };
  pinch.last = ev.timeStamp;
  pinch.travel -= ev.deltaY;
  if (Math.abs(pinch.travel) < PINCH_STEP_PX) return 0;
  const dir = pinch.travel > 0 ? 1 : -1;
  pinch.travel -= dir * PINCH_STEP_PX;
  return dir;
}

/** Takes a wheel event that is a pinch (ctrlKey, not the swipes' keys):
 * the pane under it zooms, and nothing else gets it; elsewhere it is only
 * cancelled, so the window never zooms. True when it was a pinch. */
export function onPinchWheel(ev: WheelEvent): boolean {
  if (!ev.ctrlKey || ev.metaKey || ev.altKey) return false;
  ev.preventDefault();
  const el = isDomElement(ev.target) ? ev.target.closest('[data-pane-zoom]') : null;
  const zoom = el ? zooms.get(el)?.current : undefined;
  if (!el || !zoom) return true;
  ev.stopPropagation();
  const dir = pinchStep(el, ev);
  if (!dir) return true;
  zoom.step(dir);
  changed();
  return true;
}

const followed = new Map<Window, { count: number; off(): void }>();

/** Follows a window's pinches, before panes, editors and lists get their
 * wheel events, while called more often than its stop. */
export function followPinch(win: Window | null = typeof commandWindow() === 'undefined' ? null : commandWindow()): () => void {
  if (!win) return () => {};
  const had = followed.get(win);
  if (had) had.count++;
  else {
    const onWheel = (ev: WheelEvent) => void onPinchWheel(ev);
    win.addEventListener('wheel', onWheel, { capture: true, passive: false });
    followed.set(win, { count: 1, off: () => win.removeEventListener('wheel', onWheel, { capture: true }) });
  }
  return () => {
    const entry = followed.get(win);
    if (!entry || --entry.count > 0) return;
    entry.off();
    followed.delete(win);
  };
}

/** Offers el's content to pinches over it; returns the stop. */
export function registerPaneZoom(el: HTMLElement, zoom: PaneZoom): () => void {
  const entry = { current: zoom };
  zooms.set(el, entry);
  el.setAttribute('data-pane-zoom', '');
  const off = followPinch(el.ownerDocument.defaultView);
  // A view mounted again may come with the zoom its pane kept.
  changed();
  return () => {
    off();
    if (zooms.get(el) !== entry) return;
    zooms.delete(el);
    el.removeAttribute('data-pane-zoom');
    changed();
  };
}

/** registerPaneZoom for ref's element while mounted, with the zoom of the
 * last render. */
export function usePaneZoom(ref: RefObject<HTMLElement | null>, zoom: PaneZoom): void {
  const latest = useRef(zoom);
  latest.current = zoom;
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    return registerPaneZoom(el, {
      step: (dir) => latest.current.step(dir),
      zoomed: () => latest.current.zoomed(),
      percent: () => latest.current.percent?.(),
      reset: () => latest.current.reset(),
    });
  }, [ref]);
  // A step that is state shows in a later render, as does a change of the
  // setting the zoom is relative to: the header follows what it shows.
  const percent = zoom.percent?.();
  useEffect(() => changed(), [percent]);
}

const zoomsIn = (pane: Element | null | undefined): PaneZoom[] =>
  pane ? [...zooms].filter(([el]) => pane.contains(el)).map(([, z]) => z.current) : [];

/** Whether the content of a pane (its element) is zoomed on its own. */
export function paneZoomed(pane: Element | null | undefined): boolean {
  return zoomsIn(pane).some((z) => z.zoomed());
}

/** The own zoom of a pane's content its header shows, in percent;
 * undefined at its default and from a content that shows it itself. */
export function paneZoomPercent(pane: Element | null | undefined): number | undefined {
  for (const z of zoomsIn(pane)) {
    const percent = z.zoomed() ? z.percent?.() : undefined;
    if (percent !== undefined) return percent;
  }
  return undefined;
}

/** paneZoomPercent of the pane pane() gives, following its changes. */
export function usePaneZoomPercent(pane: () => Element | null | undefined): number | undefined {
  return useSyncExternalStore(watchPaneZooms, () => paneZoomPercent(pane()));
}

/** Resets the own zoom of a pane's content; false when it had none. */
export function resetPaneZoom(pane: Element | null | undefined): boolean {
  const zoomed = zoomsIn(pane).filter((z) => z.zoomed());
  for (const z of zoomed) z.reset();
  if (zoomed.length) changed();
  return zoomed.length > 0;
}

/** Panes' zooms kept while their views are not mounted (a terminal out of
 * the kept ones), by machine and pane; at most KEPT, the oldest dropped. */
const kept = new Map<string, number>();
const KEPT = 256;

/** The zoom a pane's view left, if any. */
export function keptPaneZoom(m: string, pane: string): number | undefined {
  return kept.get(paneKey(m, pane));
}

/** Keeps a pane's zoom for its next view; undefined forgets it (its
 * default, or the pane closed). */
export function keepPaneZoom(m: string, pane: string, value: number | undefined) {
  const k = paneKey(m, pane);
  kept.delete(k);
  if (value === undefined) return;
  kept.set(k, value);
  for (const old of kept.keys()) {
    if (kept.size <= KEPT) break;
    kept.delete(old);
  }
}

const TERM_FONT = 'terminal.fontSize';

/** A font size steps of 1 px from base, within the terminal font setting's
 * bounds (the editors' font is the terminal's). */
export function zoomedFont(base: number, steps: number): number {
  const def = useSettings.getState().defs.find((d) => d.key === TERM_FONT);
  const lo = typeof def?.min === 'number' ? def.min : 6;
  const hi = typeof def?.max === 'number' ? def.max : 40;
  return Math.min(hi, Math.max(lo, base + steps));
}

/** A font zoomed by steps from base, in percent of base. */
export function fontZoomPercent(base: number, steps: number): number {
  return base > 0 ? Math.round((zoomedFont(base, steps) / base) * 100) : 100;
}

/** A font zoom's steps after one more step dir from base, kept within the
 * bounds: unchanged at either. */
export function stepFont(base: number, steps: number, dir: 1 | -1): number {
  const at = zoomedFont(base, steps) - base;
  return zoomedFont(base, at + dir) - base;
}

/** Forgets the pinch under way and the zooms kept (tests). */
export function resetPaneZooms() {
  pinch = { at: null, travel: 0, last: -Infinity };
  kept.clear();
}
