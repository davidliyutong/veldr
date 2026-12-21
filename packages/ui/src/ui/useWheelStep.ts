// Wheel stepping (docs/features/52-ui-components.md): the wheel over a closed
// choice (Segmented, Tabs, Select) moves its value one option at a time, as a
// click on that option would, while the pointer rests on it.
//
// Steps are counted as the swipes count theirs (swipeSteps.ts): a stroke's
// first FIRST_STEP_PX of travel is a step and every STEP_PX after another,
// a wheel's notch counted in lines or pages is one, and a trackpad's
// momentum after a fast stroke steps nothing; a step held while the stroke
// slows down is taken after STREAM_GAP_MS when no momentum follows. Down
// the wheel (deltaY > 0) is the next option: down a list, right along a
// row. At either end it stops, never wrapping; disabled options are
// skipped.
//
// Only a vertical wheel steps: an event that goes more sideways than down
// is left alone, so a row of tabs that scrolls sideways still scrolls. One
// that steps is cancelled even at an end, so the page under the control
// does not scroll while the pointer is on it. With a modifier (a pinch is
// ctrl+wheel; the swipes hold ⌘ or Alt) the wheel is left alone, and so it
// is over a choice whose options are open (aria-expanded): it scrolls the
// list. React's onWheel is passive and cannot cancel, so the listener is
// the element's own (addEventListener, passive: false).
//
// Whether the wheel steps is the user's (appearance.wheelSteps); the kit
// cannot read settings, so the page says so (configureWheelSteps, set by
// the desktop UI's main.tsx); without it the wheel steps. On touch screens
// nothing changes: a tap opens the options.
import { useEffect, useRef } from 'react';
import { STROKE_GAP_MS, STREAM_GAP_MS, SwipeSteps, type Step } from '@workspace/input/swipeSteps';

let enabled: () => boolean = () => true;

/** What the page tells the controls: whether the wheel steps them now (the
 * desktop UI's prefs.ts wheelStepsEnabled). */
export function configureWheelSteps(config: { enabled(): boolean }): void {
  enabled = () => config.enabled();
}

export interface WheelStepOptions<V> {
  /** The options in the order drawn (top to bottom, start to end). */
  options: readonly { value: V; disabled?: boolean }[];
  /** The value chosen now; none starts from before the first option (or
   * after the last, going up). */
  value: V | undefined;
  /** Called with the option a step lands on, as a click on it would be. */
  onChange(value: V): void;
  /** The whole control cannot be changed: the wheel is left alone. */
  disabled?: boolean;
  /** The owner supplies its direction once per wheel stroke. */
  direction?: () => 1 | -1;
}

/** The option a step of dir from value lands on: the next one not
 * disabled that way, or none at the end. */
export function stepOption<V>(options: WheelStepOptions<V>['options'], value: V | undefined, dir: Step): V | undefined {
  if (!dir) return undefined;
  const at = value === undefined ? -1 : options.findIndex((o) => o.value === value);
  let i = at < 0 ? (dir > 0 ? -1 : options.length) : at;
  for (i += dir; i >= 0 && i < options.length; i += dir) {
    const o = options[i]!;
    if (!o.disabled) return o.value;
  }
  return undefined;
}

/** Steps a control's value with the wheel while the pointer is on it:
 * returns the ref for the element the wheel is turned over (its root). */
export function useWheelStep<V, T extends HTMLElement = HTMLElement>(options: WheelStepOptions<V>): (el: T | null) => void {
  const opts = useRef(options);
  opts.current = options;
  // The value a step chose, until the control draws it: the steps of one
  // frame go on from it, not from the value drawn before.
  const chosen = useRef<{ value: V } | undefined>(undefined);
  chosen.current = undefined;
  const live = useRef<{ el: T | null; off?: () => void; steps: SwipeSteps; held?: ReturnType<typeof setTimeout> }>({
    el: null,
    steps: new SwipeSteps(),
  });
  useEffect(
    () => () => {
      clearTimeout(live.current.held);
    },
    [],
  );
  const ref = useRef((el: T | null) => {
    const s = live.current;
    s.off?.();
    s.off = undefined;
    s.el = el;
    if (!el) return;
    const move = (dir: Step) => {
      const o = opts.current;
      if (!dir || o.disabled || !enabled()) return;
      const from = chosen.current ? chosen.current.value : o.value;
      const next = stepOption(o.options, from, dir);
      if (next === undefined || next === from) return;
      chosen.current = { value: next };
      o.onChange(next);
    };
    let sign = 1;
    let last = -Infinity;
    let direction = 0;
    const onWheel = (ev: WheelEvent) => {
      if (opts.current.disabled || !enabled()) return;
      if (ev.ctrlKey || ev.metaKey || ev.altKey) return;
      if (el.getAttribute('aria-expanded') === 'true') return;
      if (Math.abs(ev.deltaY) <= Math.abs(ev.deltaX)) return;
      ev.preventDefault();
      clearTimeout(s.held);
      const next = Math.sign(ev.deltaY);
      if (ev.deltaMode !== 0 || next !== direction || ev.timeStamp - last > STROKE_GAP_MS) sign = opts.current.direction?.() ?? 1;
      direction = next;
      last = ev.timeStamp;
      move(s.steps.feed(sign * ev.deltaY, ev.timeStamp, ev.deltaMode !== 0));
      // A step held while the stroke slowed down, taken when no momentum
      // follows.
      if (s.steps.holding) s.held = setTimeout(() => move(s.steps.flush()), STREAM_GAP_MS);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    s.off = () => {
      el.removeEventListener('wheel', onWheel);
      clearTimeout(s.held);
      s.steps.reset();
    };
  }).current;
  return ref;
}
