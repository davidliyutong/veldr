// @vitest-environment jsdom
//
// The kit's number field (web/src/ui/NumberField.tsx): React Aria's number
// field in the kit's look; the arrow keys and its steppers step within its
// bounds; what cannot make a number is not typed, and what is typed is
// clamped when committed; the wheel steps it while the pointer rests on it
// (up is more), as the kit's other choices step, stopping at the bounds and
// leaving the page's scroll alone; a message marks it invalid; a reason
// keeps it from changing.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, useState, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { configureWheelSteps, NumberField, type NumberFieldProps } from '../ui';
import { resetOverlays } from '../ui/overlay';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  // Wheel events' times are the (fake) clock's.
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
const input = () => host.querySelector<HTMLInputElement>('.ui-number-input')!;
const group = () => host.querySelector<HTMLElement>('.ui-number-group')!;
function key(k: string, el: Element = input()) {
  const e = new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true });
  act(() => void el.dispatchEvent(e));
  return e;
}
/** A wheel event over el, `after` ms after the last. */
function wheel(el: Element, deltaY: number, init: WheelEventInit & { after?: number } = {}): WheelEvent {
  const { after = 200, ...rest } = init;
  act(() => void vi.advanceTimersByTime(after));
  const e = new WheelEvent('wheel', { deltaY, bubbles: true, cancelable: true, ...rest });
  act(() => void el.dispatchEvent(e));
  return e;
}
const notch = (el: Element, dir: 1 | -1) => wheel(el, dir * 3, { deltaMode: WheelEvent.DOM_DELTA_LINE });

/** A field that keeps its value, reporting each change. */
function Field({ changes, ...props }: Partial<NumberFieldProps> & { changes: number[] }) {
  const [value, setValue] = useState(props.defaultValue ?? 5);
  return (
    <NumberField
      aria-label="Count"
      minValue={0}
      maxValue={10}
      {...props}
      value={value}
      onChange={(v) => {
        changes.push(v);
        setValue(v);
      }}
    />
  );
}

describe('NumberField', () => {
  it('steps with the arrow keys, Home and End, within its bounds', () => {
    const changes: number[] = [];
    render(<Field changes={changes} />);
    act(() => input().focus());
    expect(group().getAttribute('role')).toBe('group');
    expect(input().value).toBe('5');
    key('ArrowUp');
    key('ArrowUp');
    key('ArrowDown');
    expect(changes).toEqual([6, 7, 6]);
    key('End');
    key('ArrowUp');
    expect(input().value).toBe('10');
    key('Home');
    expect(input().value).toBe('0');
  });

  it('keeps out what cannot make a number, and clamps what is committed', () => {
    const changes: number[] = [];
    render(<Field changes={changes} />);
    act(() => input().focus());
    const typeText = (text: string) =>
      act(() => {
        const e = new InputEvent('beforeinput', { data: text, inputType: 'insertText', bubbles: true, cancelable: true });
        input().dispatchEvent(e);
        if (!e.defaultPrevented) {
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input(), input().value + text);
          input().dispatchEvent(new Event('input', { bubbles: true }));
        }
      });
    typeText('x');
    expect(input().value).toBe('5');
    typeText('0');
    expect(input().value).toBe('50');
    act(() => input().blur());
    expect(input().value).toBe('10');
    expect(changes.at(-1)).toBe(10);
  });

  it('steps with the wheel while the pointer rests on it: up is more, stopping at the bounds', () => {
    const changes: number[] = [];
    render(<Field changes={changes} defaultValue={9} />);
    const up = notch(group(), -1);
    expect(up.defaultPrevented).toBe(true);
    expect(changes).toEqual([10]);
    // At the top: no wrap, and the page under it still does not scroll.
    const more = notch(group(), -1);
    expect(more.defaultPrevented).toBe(true);
    expect(changes).toEqual([10]);
    notch(group(), 1);
    notch(group(), 1);
    expect(changes).toEqual([10, 9, 8]);
    // A sideways stroke and a pinch are left alone.
    expect(wheel(group(), 2, { deltaX: 30 }).defaultPrevented).toBe(false);
    expect(wheel(group(), 3, { ctrlKey: true }).defaultPrevented).toBe(false);
    // Turned off in the settings: the wheel scrolls the page.
    configureWheelSteps({ enabled: () => false });
    expect(notch(group(), 1).defaultPrevented).toBe(false);
    expect(changes).toEqual([10, 9, 8]);
  });

  it('says what is wrong under it, and cannot be changed with a reason', () => {
    const changes: number[] = [];
    render(<Field changes={changes} errorMessage="Too many" label="Workers" />);
    expect(host.querySelector('label')!.textContent).toBe('Workers');
    expect(input().getAttribute('aria-invalid')).toBe('true');
    const described = input().getAttribute('aria-describedby')!.split(' ');
    expect(described.map((id) => document.getElementById(id)?.textContent)).toContain('Too many');
    act(() => root.unmount());
    root = createRoot(host);
    render(<Field changes={changes} disabledReason="viewOnly" />);
    expect(group().getAttribute('aria-disabled')).toBe('true');
    act(() => input().focus());
    key('ArrowUp');
    notch(group(), -1);
    expect(changes).toEqual([]);
  });
});
