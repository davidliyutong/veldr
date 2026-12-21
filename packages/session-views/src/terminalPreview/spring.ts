import { commandWindow } from '@workspace/ui/window';
// Spring physics, magnetic edge snapping, and reduced motion handling for the
// Terminal Advanced Preview Roll-Down Curtain.
import { clampSplitRatio, CURTAIN_MAX_SPLIT, CURTAIN_MIN_SPLIT, CurtainMode } from './state';

/** Magnetic snap thresholds (fraction of terminal height). */
export const SNAP_CLOSE_THRESHOLD = 0.14;
export const SNAP_FULL_THRESHOLD = 0.84;
/** Flick velocity threshold (fraction/second) that snaps toward motion direction. */
export const FLICK_VELOCITY_PER_SEC = 1.6;

/** Whether motion is reduced: the root's data-motion, which the motion
 * setting sets (its "system" value following the system's reduced motion;
 * renderer/src/appearance.ts, the Mobile PWA's appearance.ts). */
export function prefersReducedMotion(): boolean {
  return typeof commandWindow()?.document !== 'undefined' && commandWindow()?.document.documentElement.dataset.motion === 'reduced';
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
    if (f < 0.6) return { mode: CurtainMode.Cli, targetFraction: 0 };
    const ratio = clampSplitRatio(0.5);
    return { mode: CurtainMode.Split, targetFraction: ratio, splitRatio: ratio };
  }

  // Fast downward flick expands cleanly (cli -> split -> fullscreen).
  if (velocityFractionPerSec >= FLICK_VELOCITY_PER_SEC) {
    if (f > 0.55) return { mode: CurtainMode.Fullscreen, targetFraction: 1 };
    const ratio = clampSplitRatio(Math.max(f, 0.5));
    return { mode: CurtainMode.Split, targetFraction: ratio, splitRatio: ratio };
  }

  // Magnetic snap at top and bottom edges.
  if (f <= SNAP_CLOSE_THRESHOLD) return { mode: CurtainMode.Cli, targetFraction: 0 };
  if (f >= SNAP_FULL_THRESHOLD) return { mode: CurtainMode.Fullscreen, targetFraction: 1 };

  const ratio = clampSplitRatio(Math.min(Math.max(f, CURTAIN_MIN_SPLIT), CURTAIN_MAX_SPLIT));
  return { mode: CurtainMode.Split, targetFraction: ratio, splitRatio: ratio };
}

export interface SpringOptions {
  from: number;
  to: number;
  /** Initial velocity in units per second (fraction / s): a released drag's,
   * or that of the spring it interrupts, so the motion goes on without a
   * kink. */
  velocity?: number;
  /** Spring stiffness constant (higher = snappier). */
  stiffness?: number;
  /** Spring damping constant (higher = less overshoot); 2 * sqrt(stiffness)
   * is critical: no bounce. */
  damping?: number;
  /** Each frame's value and velocity (units / s; 0 once settled). */
  onUpdate(value: number, velocity: number): void;
  onComplete?(): void;
}

/** The curtain's spring: critically damped (damping = 2 * sqrt(stiffness)),
 * so it settles in about 0.3 s without a bounce, about as quick as the
 * app's other transitions (0.12 to 0.25 s) while it carries a flick's
 * speed. */
export const SPRING_STIFFNESS = 400;
export const SPRING_DAMPING = 40;

/** The most time one frame advances the spring: a late frame (a busy main
 * thread) moves it no further than two frames would. */
const MAX_FRAME_S = 1 / 30;

/** Animates a normalized value [0..1] from `from` to `to` with spring
 * physics on `requestAnimationFrame`, independent of the frame rate. When
 * motion is reduced (or it is there and still), snaps
 * immediately without animation frames. Returns a cancellation function: a
 * spring started where a cancelled one was, with its velocity, takes over
 * from it smoothly. */
export function animateSpring(opts: SpringOptions): () => void {
  const { from, to, velocity = 0, stiffness = SPRING_STIFFNESS, damping = SPRING_DAMPING, onUpdate, onComplete } = opts;

  if ((Math.abs(to - from) < 0.001 && Math.abs(velocity) < 0.01) || prefersReducedMotion() || typeof requestAnimationFrame !== 'function') {
    onUpdate(to, 0);
    onComplete?.();
    return () => {};
  }

  let cancelled = false;
  let rafId = 0;
  let pos = from;
  let vel = velocity;
  // The first frame advances one frame's time: its timestamp is when the
  // frame began, which may be before the spring was made (no stall, no jump).
  let lastTime: number | undefined;

  const step = (now: number) => {
    if (cancelled) return;
    const dt = lastTime === undefined ? 1 / 60 : Math.min(Math.max((now - lastTime) / 1000, 0.001), MAX_FRAME_S);
    lastTime = now;

    // Semi-implicit Euler integration of Hooke's law + viscous damping, in
    // steps of at most 1/120 s so that a long frame stays as smooth.
    const n = Math.ceil(dt * 120);
    const h = dt / n;
    for (let i = 0; i < n; i++) {
      const force = -stiffness * (pos - to) - damping * vel;
      vel += force * h;
      pos += vel * h;
    }

    // Clamp overshoots outside [0, 1] so overlay never clips out of bounds.
    if (pos < 0) {
      pos = 0;
      if (vel < 0) vel = 0;
    } else if (pos > 1) {
      pos = 1;
      if (vel > 0) vel = 0;
    }

    // Settled: within half a pixel of a 1000 px pane, and nearly still.
    if (Math.abs(to - pos) < 0.0005 && Math.abs(vel) < 0.01) {
      onUpdate(to, 0);
      onComplete?.();
      return;
    }

    onUpdate(pos, vel);
    rafId = requestAnimationFrame(step);
  };

  rafId = requestAnimationFrame(step);
  return () => {
    cancelled = true;
    if (rafId && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId);
  };
}
