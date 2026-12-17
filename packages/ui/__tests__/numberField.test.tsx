// @vitest-environment jsdom

import { dispatchInput } from '@workspace/ui/testing/input';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, useState } from 'react';
import { withTestRoot } from '@workspace/ui/testing/teardown';
import { key as keyDown, wheelEvent } from '@workspace/ui/testing';

import { configureWheelSteps, NumberField, type NumberFieldProps } from '@workspace/ui';
import { resetOverlays } from '@workspace/ui/overlay';

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  resetOverlays();
  configureWheelSteps({ enabled: () => true });
  vi.useRealTimers();
});

const ui = withTestRoot();
const { render, unmount } = ui;
const input = () => ui.host.querySelector<HTMLInputElement>('.ui-number-input')!;
const group = () => ui.host.querySelector<HTMLElement>('.ui-number-group')!;
const key = (k: string) => keyDown(k, {}, input());
function wheel(deltaY: number, init: WheelEventInit = {}) {
  act(() => void vi.advanceTimersByTime(200));
  return wheelEvent(group(), deltaY, init);
}
const notch = (dir: 1 | -1) => wheel(dir * 3, { deltaMode: WheelEvent.DOM_DELTA_LINE });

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
          dispatchInput(input(), input().value + text);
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
    // A further step at the top still keeps the page from scrolling.
    for (let i = 0; i < 2; i++) {
      expect(notch(-1).defaultPrevented).toBe(true);
      expect(changes).toEqual([10]);
    }
    notch(1);
    notch(1);
    expect(changes).toEqual([10, 9, 8]);
    // A sideways stroke and a pinch are left alone.
    expect(wheel(2, { deltaX: 30 }).defaultPrevented).toBe(false);
    expect(wheel(3, { ctrlKey: true }).defaultPrevented).toBe(false);
    // Turned off in the settings: the wheel scrolls the page.
    configureWheelSteps({ enabled: () => false });
    expect(notch(1).defaultPrevented).toBe(false);
    expect(changes).toEqual([10, 9, 8]);
  });

  it('says what is wrong under it, and cannot be changed with a reason', () => {
    const changes: number[] = [];
    render(<Field changes={changes} errorMessage="Too many" label="Workers" />);
    expect(ui.host.querySelector('label')!.textContent).toBe('Workers');
    expect(input().getAttribute('aria-invalid')).toBe('true');
    const described = input().getAttribute('aria-describedby')!.split(' ');
    expect(described.map((id) => document.getElementById(id)?.textContent)).toContain('Too many');
    unmount();
    render(<Field changes={changes} disabledReason="viewOnly" />);
    expect(group().getAttribute('aria-disabled')).toBe('true');
    act(() => input().focus());
    key('ArrowUp');
    notch(-1);
    expect(changes).toEqual([]);
  });
});
