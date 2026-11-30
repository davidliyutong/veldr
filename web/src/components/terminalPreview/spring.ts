// Spring physics, magnetic edge snapping, and prefers-reduced-motion handling
// for the Terminal Advanced Preview Roll-Down Curtain.
import { clampSplitRatio, CURTAIN_MAX_SPLIT, CURTAIN_MIN_SPLIT, type CurtainMode } from './state';

/** Magnetic snap thresholds (fraction of terminal height). */
export const SNAP_CLOSE_THRESHOLD = 0.14;
export const SNAP_FULL_THRESHOLD = 0.84;
/** Flick velocity threshold (fraction/second) that snaps toward motion direction. */
export const FLICK_VELOCITY_PER_SEC = 1.6;

/** Returns true when the user or OS requests reduced motion. */
export function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  try {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch {
    return false;
  }
}

/** Resolves the target mode & target fraction when a pointer drag is released.
 * Supports both magnetic edge snapping and directional flick gestures. */
export function resolveSnapTarget(
  fraction: number,
  velocityFractionPerSec: number,
): { mode: CurtainMode; targetFraction: number; splitRatio?: number } {
  const f = Math.min(Math.max(fraction, 0), 1);

  // Fast upward flick collapses cleanly (fullscreen -> split -> cli).
  if (velocityFractionPerSec <= -FLICK_VELOCITY_PER_SEC) {
    if (f < 0.6) return { mode: 'cli', targetFraction: 0 };
    const ratio = clampSplitRatio(0.5);
    return { mode: 'split', targetFraction: ratio, splitRatio: ratio };
  }

  // Fast downward flick expands cleanly (cli -> split -> fullscreen).
  if (velocityFractionPerSec >= FLICK_VELOCITY_PER_SEC) {
    if (f > 0.55) return { mode: 'fullscreen', targetFraction: 1 };
    const ratio = clampSplitRatio(Math.max(f, 0.5));
    return { mode: 'split', targetFraction: ratio, splitRatio: ratio };
  }

  // Magnetic snap at top and bottom edges.
  if (f <= SNAP_CLOSE_THRESHOLD) return { mode: 'cli', targetFraction: 0 };
  if (f >= SNAP_FULL_THRESHOLD) return { mode: 'fullscreen', targetFraction: 1 };

  const ratio = clampSplitRatio(Math.min(Math.max(f, CURTAIN_MIN_SPLIT), CURTAIN_MAX_SPLIT));
  return { mode: 'split', targetFraction: ratio, splitRatio: ratio };
}

export interface SpringOptions {
  from: number;
  to: number;
  /** Initial velocity in units per second (fraction / s). */
  velocity?: number;
  /** Spring stiffness constant (higher = snappier). */
  stiffness?: number;
  /** Spring damping constant (higher = less overshoot). */
  damping?: number;
  onUpdate(value: number): void;
  onComplete?(): void;
}

/** Animates a normalized value [0..1] from `from` to `to` using critically-tuned
 * spring physics on `requestAnimationFrame`. When `prefers-reduced-motion` is
 * enabled (or `from === to`), snaps immediately without animation frames.
 * Returns a cancellation function. */
export function animateSpring(opts: SpringOptions): () => void {
  const { from, to, velocity = 0, stiffness = 360, damping = 32, onUpdate, onComplete } = opts;

  if (Math.abs(to - from) < 0.001 || prefersReducedMotion() || typeof requestAnimationFrame !== 'function') {
    onUpdate(to);
    onComplete?.();
    return () => {};
  }

  let cancelled = false;
  let rafId = 0;
  let pos = from;
  let vel = velocity;
  let lastTime = typeof performance !== 'undefined' ? performance.now() : Date.now();

  const step = (now: number) => {
    if (cancelled) return;
    const dt = Math.min(Math.max((now - lastTime) / 1000, 0.001), 0.032);
    lastTime = now;

    // Semi-implicit Euler integration of Hooke's law + viscous damping.
    const force = -stiffness * (pos - to) - damping * vel;
    vel += force * dt;
    pos += vel * dt;

    // Clamp overshoots outside [0, 1] so overlay never clips out of bounds.
    if (pos < 0) {
      pos = 0;
      if (vel < 0) vel = 0;
    } else if (pos > 1) {
      pos = 1;
      if (vel > 0) vel = 0;
    }

    if (Math.abs(to - pos) < 0.002 && Math.abs(vel) < 0.01) {
      onUpdate(to);
      onComplete?.();
      return;
    }

    onUpdate(pos);
    rafId = requestAnimationFrame(step);
  };

  rafId = requestAnimationFrame(step);
  return () => {
    cancelled = true;
    if (rafId && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId);
  };
}
