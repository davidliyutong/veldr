// A finger on the terminal (the page's own handling of touches; a mouse's
// stays the pane's, packages/terminal/src/vt/pane/pointerController.ts):
//
//   - a tap gives the terminal the keyboard (or ends a selection);
//   - a drag moves the view over a terminal larger than the screen and
//     then, up and down, turns the terminal's wheel: its scrollback, or what
//     a program on the alternate screen takes for it (the mouse's wheel, the
//     arrow keys), as the pane's wheel does; a flick goes on and slows;
//   - a touch held still selects text from there as the finger moves, and
//     the page offers to copy it when the finger lifts;
//   - two fingers zoom the terminal's text and move the view.

/** How far a finger moves before it drags rather than taps (CSS pixels). */
export const TAP_SLOP_PX = 8;
/** How long a still finger is held before it selects. */
export const LONG_PRESS_MS = 450;
/** A flick goes on while faster than this (CSS pixels a millisecond)… */
const FLING_MIN = 0.05;
/** …slowing by this much a frame. */
const FLING_DECAY = 0.94;

export interface GestureHost {
  /** The element the terminal moves in (scrolled to move the view). */
  readonly viewport: HTMLElement;
  /** The height of a row, CSS pixels. */
  rowHeight(): number;
  /** Turns the terminal's wheel by lines (negative: back) at a client position. */
  wheel(lines: number, clientX: number, clientY: number): void;
  select(phase: 'press' | 'drag' | 'release', clientX: number, clientY: number): void;
  hasSelection(): boolean;
  clearSelection(): void;
  /** A tap: the terminal takes the keyboard. */
  tap(): void;
  /** Two fingers: start, then the scale since the start and the point
   * between them, then end. */
  zoom(phase: 'start' | 'move' | 'end', scale: number, clientX: number, clientY: number): void;
  /** A selection was made (the finger lifted). */
  selected?(): void;
  /** The fingers moved the view (a drag, a flick, a pinch). */
  moved?(): void;
}

interface Finger {
  x: number;
  y: number;
}

type Mode = 'pending' | 'drag' | 'select' | 'pinch' | 'done';

/** Follows the fingers on host.viewport; returns the stop. */
export function installGestures(h: GestureHost): () => void {
  const el = h.viewport;
  const ctl = new AbortController();
  const fingers = new Map<number, Finger>();
  let mode: Mode = 'done';
  let start: Finger & { t: number } = { x: 0, y: 0, t: 0 };
  let last: Finger = { x: 0, y: 0 };
  let pressTimer: ReturnType<typeof setTimeout> | undefined;
  let wheelRest = 0;
  let pinch = { d0: 1 };
  /** Recent moves (time, dy), for a flick's speed. */
  let moves: { t: number; dx: number; dy: number }[] = [];
  let fling: number | undefined;
  let tapped = false;

  const stopFling = () => {
    if (fling !== undefined) cancelAnimationFrame(fling);
    fling = undefined;
  };
  const cancelPress = () => {
    if (pressTimer !== undefined) clearTimeout(pressTimer);
    pressTimer = undefined;
  };

  /** Moves the view by dx, dy (the finger's motion); what the view cannot
   * move vertically turns the wheel. */
  const drag = (dx: number, dy: number, x: number, y: number) => {
    h.moved?.();
    el.scrollLeft -= dx;
    const before = el.scrollTop;
    el.scrollTop = before - dy;
    const rest = dy - (before - el.scrollTop);
    if (!rest) return;
    const row = Math.max(1, h.rowHeight());
    wheelRest += rest;
    const lines = Math.trunc(wheelRest / row);
    if (!lines) return;
    wheelRest -= lines * row;
    // A finger moving down brings what is above into view: the wheel back.
    h.wheel(-lines, x, y);
  };

  const flingFrom = (vx: number, vy: number, x: number, y: number) => {
    let t = performance.now();
    const step = () => {
      const now = performance.now();
      const dt = Math.min(48, now - t);
      t = now;
      drag(vx * dt, vy * dt, x, y);
      vx *= FLING_DECAY;
      vy *= FLING_DECAY;
      fling = Math.abs(vx) < FLING_MIN && Math.abs(vy) < FLING_MIN ? undefined : requestAnimationFrame(step);
    };
    fling = requestAnimationFrame(step);
  };

  const two = (): [Finger, Finger] => {
    const [a, b] = [...fingers.values()];
    return [a!, b!];
  };
  const distance = () => {
    const [a, b] = two();
    return Math.hypot(a.x - b.x, a.y - b.y) || 1;
  };
  const middle = (): Finger => {
    const [a, b] = two();
    return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
  };

  const onDown = (ev: PointerEvent) => {
    // A mouse is the pane's; a view laid over the terminal takes its own.
    if (ev.pointerType === 'mouse' || (ev.target as Element | null)?.closest?.('[data-term-overlay], button')) return;
    // Keeps the browser's own handling (the compatibility mouse events the
    // pane would take as a mouse) away; the page does it all.
    ev.preventDefault();
    stopFling();
    fingers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
    if (fingers.size === 1) {
      mode = 'pending';
      tapped = false;
      start = { x: ev.clientX, y: ev.clientY, t: performance.now() };
      last = { x: ev.clientX, y: ev.clientY };
      wheelRest = 0;
      moves = [];
      cancelPress();
      pressTimer = setTimeout(() => {
        pressTimer = undefined;
        if (mode !== 'pending') return;
        mode = 'select';
        h.select('press', last.x, last.y);
      }, LONG_PRESS_MS);
      return;
    }
    if (fingers.size === 2) {
      cancelPress();
      if (mode === 'select') h.select('release', last.x, last.y);
      mode = 'pinch';
      pinch = { d0: distance() };
      const m = middle();
      last = m;
      h.zoom('start', 1, m.x, m.y);
    }
  };

  const onMove = (ev: PointerEvent) => {
    const f = fingers.get(ev.pointerId);
    if (!f) return;
    ev.preventDefault();
    f.x = ev.clientX;
    f.y = ev.clientY;
    if (mode === 'pinch') {
      if (fingers.size < 2) return;
      const m = middle();
      h.moved?.();
      h.zoom('move', distance() / pinch.d0, m.x, m.y);
      last = m;
      return;
    }
    if (mode === 'select') {
      last = { x: f.x, y: f.y };
      h.select('drag', f.x, f.y);
      return;
    }
    if (mode === 'pending') {
      if (Math.hypot(f.x - start.x, f.y - start.y) < TAP_SLOP_PX) return;
      cancelPress();
      mode = 'drag';
    }
    if (mode !== 'drag') return;
    const dx = f.x - last.x;
    const dy = f.y - last.y;
    last = { x: f.x, y: f.y };
    const now = performance.now();
    moves.push({ t: now, dx, dy });
    while (moves.length && now - moves[0]!.t > 80) moves.shift();
    drag(dx, dy, f.x, f.y);
  };

  const onUp = (ev: PointerEvent) => {
    const f = fingers.get(ev.pointerId);
    if (!f) return;
    fingers.delete(ev.pointerId);
    const cancelled = ev.type === 'pointercancel';
    if (mode === 'pinch') {
      if (fingers.size === 1) h.zoom('end', 1, last.x, last.y);
      // The finger left does nothing until it lifts too.
      mode = 'done';
      return;
    }
    if (fingers.size) return;
    cancelPress();
    if (mode === 'select') {
      h.select('release', f.x, f.y);
      if (h.hasSelection()) h.selected?.();
    } else if (mode === 'pending' && !cancelled) {
      if (h.hasSelection()) h.clearSelection();
      else {
        tapped = true;
        h.tap();
      }
    } else if (mode === 'drag' && !cancelled && moves.length) {
      const span = Math.max(16, performance.now() - moves[0]!.t);
      const vx = moves.reduce((s, m) => s + m.dx, 0) / span;
      const vy = moves.reduce((s, m) => s + m.dy, 0) / span;
      if (Math.abs(vx) > FLING_MIN * 4 || Math.abs(vy) > FLING_MIN * 4) flingFrom(vx, vy, f.x, f.y);
    }
    mode = 'done';
  };

  // iOS opens its keyboard for a focus in a touch's own handlers: the tap
  // focuses again when its touch ends.
  const onTouchEnd = () => {
    if (!tapped) return;
    tapped = false;
    h.tap();
  };

  el.addEventListener('pointerdown', onDown, { signal: ctl.signal });
  el.addEventListener('pointermove', onMove, { signal: ctl.signal });
  el.addEventListener('pointerup', onUp, { signal: ctl.signal });
  el.addEventListener('pointercancel', onUp, { signal: ctl.signal });
  el.addEventListener('touchend', onTouchEnd, { signal: ctl.signal });
  return () => {
    ctl.abort();
    cancelPress();
    stopFling();
  };
}
