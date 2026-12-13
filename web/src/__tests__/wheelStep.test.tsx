// @vitest-environment jsdom
//
// Wheel stepping (web/src/ui/useWheelStep.ts) on the kit's choices
// (Segmented, Tabs, Select): a trackpad's stroke steps after its first 24 px
// and every 40 px after, a notch in lines one step, momentum after a fast
// stroke nothing; a step held while the stroke slows is taken when no
// momentum follows; the ends stop it and disabled options are skipped; a
// sideways wheel, a modifier, open options, a disabled control or the
// setting turned off leave the wheel alone; a wheel that steps is cancelled,
// so the page under the control does not scroll.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, useState, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { configureWheelSteps, Segmented, Select, stepOption, Tabs, type SegmentOption } from '../ui';
import { resetOverlays } from '../ui/overlay';
import { STREAM_GAP_MS } from '../commands/swipeSteps';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  // Event times are the (fake) clock's.
  vi.useFakeTimers();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  resetOverlays();
  configureWheelSteps({ enabled: () => true });
  vi.useRealTimers();
});

const render = (el: ReactElement) => act(() => root.render(el));
const q = (sel: string) => document.querySelector<HTMLElement>(sel)!;

/** A wheel event over el, `after` ms after the last. */
function wheel(el: Element, deltaY: number, init: WheelEventInit & { after?: number } = {}): WheelEvent {
  const { after = 16, ...rest } = init;
  act(() => void vi.advanceTimersByTime(after));
  const e = new WheelEvent('wheel', { deltaY, bubbles: true, cancelable: true, ...rest });
  act(() => void el.dispatchEvent(e));
  return e;
}
/** A trackpad's events at 60 Hz, one per size. */
const frames = (el: Element, sizes: number[], dir = 1) => sizes.map((size) => wheel(el, dir * size));

const letters = 'abcdefghij'.split('');
const opts = (n: number, disabled: string[] = []): SegmentOption[] =>
  letters.slice(0, n).map((v) => ({ value: v, label: v.toUpperCase(), disabled: disabled.includes(v) }));

/** A Segmented that keeps its value, reporting each change. */
function Seg({
  n = 5,
  start = 'a',
  disabled,
  off = [],
  onChange,
}: {
  n?: number;
  start?: string;
  disabled?: boolean;
  off?: string[];
  onChange?(v: string): void;
}) {
  const [value, setValue] = useState(start);
  return (
    <Segmented
      options={opts(n, off)}
      value={value}
      disabled={disabled}
      data-seg=""
      onChange={(v) => {
        onChange?.(v);
        setValue(v);
      }}
    />
  );
}
const seg = () => q('[data-seg]');
const segValue = () => seg().querySelector('[aria-checked="true"]')?.getAttribute('data-value');

describe('wheel stepping', () => {
  it("steps a trackpad's slow stroke after its first 24 px, then every 40 px, and back the other way", () => {
    render(<Seg n={10} />);
    // 4 px a frame: too slow to coast.
    const first = frames(seg(), [4, 4, 4, 4, 4]);
    expect(segValue()).toBe('a');
    // A stroke that steps is cancelled, even before its first step.
    expect(first.every((e) => e.defaultPrevented)).toBe(true);
    frames(seg(), [4]);
    expect(segValue()).toBe('b');
    frames(seg(), Array(9).fill(4));
    expect(segValue()).toBe('b');
    frames(seg(), [4]);
    expect(segValue()).toBe('c');
    // Turned the other way: a new stroke.
    frames(seg(), Array(6).fill(4), -1);
    expect(segValue()).toBe('b');
  });

  it("steps a notch in lines or pages once, and a mouse's notches in pixels once each", () => {
    render(<Seg n={10} />);
    wheel(seg(), 3, { deltaMode: WheelEvent.DOM_DELTA_LINE });
    expect(segValue()).toBe('b');
    wheel(seg(), 3, { deltaMode: WheelEvent.DOM_DELTA_LINE, after: 1 });
    expect(segValue()).toBe('c');
    wheel(seg(), 1, { deltaMode: WheelEvent.DOM_DELTA_PAGE, after: 1 });
    expect(segValue()).toBe('d');
    wheel(seg(), -3, { deltaMode: WheelEvent.DOM_DELTA_LINE });
    expect(segValue()).toBe('c');
    // A mouse whose notches come in pixels: one size, a step each.
    for (const after of [200, 40, 20, 25]) wheel(seg(), 100, { after });
    expect(segValue()).toBe('g');
  });

  it("does not step on a flick's momentum", () => {
    const onChange = vi.fn();
    render(<Seg n={10} onChange={onChange} />);
    // The fingers speed up to 30 px a frame and leave; momentum decays.
    const momentum = Array.from({ length: 60 }, (_, i) => 30 * 0.93 ** (i + 1));
    const events = frames(seg(), [3, 8, 15, 24, 30, 30, ...momentum]);
    act(() => void vi.advanceTimersByTime(STREAM_GAP_MS * 2));
    expect(onChange.mock.calls.map((c) => c[0])).toEqual(['b', 'c']);
    // Still the control's: the page under it does not coast either.
    expect(events.every((e) => e.defaultPrevented)).toBe(true);
  });

  it('takes a step held while the stroke slowed down when no momentum follows', () => {
    render(<Seg n={10} />);
    frames(seg(), [20, 25, 30, 26]);
    expect(segValue()).toBe('b');
    act(() => void vi.advanceTimersByTime(STREAM_GAP_MS - 1));
    expect(segValue()).toBe('b');
    act(() => void vi.advanceTimersByTime(1));
    expect(segValue()).toBe('c');
  });

  it('stops at either end, still keeping the wheel from the page', () => {
    const onChange = vi.fn();
    render(<Seg n={3} start="c" onChange={onChange} />);
    const e = wheel(seg(), 3, { deltaMode: 1 });
    expect(onChange).not.toHaveBeenCalled();
    expect(e.defaultPrevented).toBe(true);
    wheel(seg(), -3, { deltaMode: 1 });
    wheel(seg(), -3, { deltaMode: 1 });
    wheel(seg(), -3, { deltaMode: 1 });
    expect(onChange.mock.calls.map((c) => c[0])).toEqual(['b', 'a']);
    expect(segValue()).toBe('a');
  });

  it('skips disabled options', () => {
    render(<Seg n={4} off={['b', 'c']} />);
    wheel(seg(), 3, { deltaMode: 1 });
    expect(segValue()).toBe('d');
    wheel(seg(), -3, { deltaMode: 1 });
    expect(segValue()).toBe('a');
  });

  it('leaves a sideways wheel, a modified one and a disabled control alone', () => {
    const onChange = vi.fn();
    render(<Seg onChange={onChange} />);
    // A row that scrolls sideways still scrolls.
    const sideways = wheel(seg(), 5, { deltaX: 30 });
    // A pinch (ctrl), and the swipes' keys.
    const pinch = wheel(seg(), 30, { ctrlKey: true });
    const swipe = wheel(seg(), 30, { metaKey: true });
    for (const e of [sideways, pinch, swipe]) expect(e.defaultPrevented).toBe(false);
    expect(onChange).not.toHaveBeenCalled();

    render(<Seg disabled onChange={onChange} />);
    const e = wheel(seg(), 3, { deltaMode: 1 });
    expect(e.defaultPrevented).toBe(false);
    expect(onChange).not.toHaveBeenCalled();
  });

  it('does nothing when the setting turns it off', () => {
    let on = false;
    configureWheelSteps({ enabled: () => on });
    const onChange = vi.fn();
    render(<Seg onChange={onChange} />);
    const e = wheel(seg(), 3, { deltaMode: 1 });
    expect(e.defaultPrevented).toBe(false);
    expect(onChange).not.toHaveBeenCalled();
    // Read at each event: turned on again, it steps.
    on = true;
    wheel(seg(), 3, { deltaMode: 1 });
    expect(onChange).toHaveBeenCalledWith('b');
  });

  it('goes on from the value it chose before the control draws it', () => {
    // A parent that takes the value a frame later: two notches in a row
    // still make two steps.
    const onChange = vi.fn();
    render(<Segmented options={opts(5)} value="a" onChange={onChange} data-seg="" />);
    act(() => {
      seg().dispatchEvent(new WheelEvent('wheel', { deltaY: 3, deltaMode: 1, cancelable: true }));
      seg().dispatchEvent(new WheelEvent('wheel', { deltaY: 3, deltaMode: 1, cancelable: true }));
    });
    expect(onChange.mock.calls.map((c) => c[0])).toEqual(['b', 'c']);
  });
});

describe('the steps between options', () => {
  const o = [{ value: 'a' }, { value: 'b', disabled: true }, { value: 'c' }];
  it('lands on the next option not disabled, none past the ends', () => {
    expect(stepOption(o, 'a', 1)).toBe('c');
    expect(stepOption(o, 'c', -1)).toBe('a');
    expect(stepOption(o, 'c', 1)).toBeUndefined();
    expect(stepOption(o, 'a', -1)).toBeUndefined();
    expect(stepOption(o, 'a', 0)).toBeUndefined();
  });
  it('starts at an end with no value', () => {
    expect(stepOption(o, undefined, 1)).toBe('a');
    expect(stepOption(o, undefined, -1)).toBe('c');
    expect(stepOption(o, 'gone', 1)).toBe('a');
  });
});

describe("the kit's choices", () => {
  it('Tabs switch as a click would', () => {
    function T() {
      const [v, setV] = useState('one');
      return (
        <Tabs
          idBase="t"
          tabs={[
            { value: 'one', label: 'One' },
            { value: 'two', label: 'Two', disabled: true },
            { value: 'three', label: 'Three' },
          ]}
          value={v}
          onChange={setV}
          data-tabs=""
        />
      );
    }
    render(<T />);
    const tabs = q('[data-tabs]');
    wheel(tabs, 3, { deltaMode: 1 });
    expect(tabs.querySelector('[aria-selected="true"]')?.getAttribute('data-value')).toBe('three');
    // At the end: no wrap.
    wheel(tabs, 3, { deltaMode: 1 });
    expect(tabs.querySelector('[aria-selected="true"]')?.getAttribute('data-value')).toBe('three');
  });

  it('Select steps its items in the order its list draws them, not while they are open', () => {
    const onChange = vi.fn();
    function S() {
      const [v, setV] = useState('x1');
      return (
        <Select
          aria-label="Pick"
          items={[
            { value: 'x1', label: 'X1', group: 'X' },
            { value: 'y1', label: 'Y1', group: 'Y' },
            { value: 'x2', label: 'X2', group: 'X' },
            { value: 'y2', label: 'Y2', group: 'Y', disabled: true },
            { value: 'y3', label: 'Y3', group: 'Y' },
          ]}
          value={v}
          onChange={(next) => {
            onChange(next);
            setV(next);
          }}
        />
      );
    }
    render(<S />);
    const button = q('.picker-button');
    // Drawn: X1, X2 under X, then Y1, (Y2), Y3 under Y.
    for (let i = 0; i < 4; i++) wheel(button, 3, { deltaMode: 1 });
    expect(onChange.mock.calls.map((c) => c[0])).toEqual(['x2', 'y1', 'y3']);
    expect(button.textContent).toContain('Y3');
    // Open: the wheel scrolls the list, the value stays.
    act(() => button.click());
    expect(button.getAttribute('aria-expanded')).toBe('true');
    const e = wheel(button, -3, { deltaMode: 1 });
    expect(e.defaultPrevented).toBe(false);
    expect(onChange).toHaveBeenCalledTimes(3);
  });
});
