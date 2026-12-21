// @vitest-environment jsdom
//
// A color (ui/ColorField.tsx): a button with the swatch and the hex value
// opening a popover with the saturation-and-brightness area, the hue slider
// and the hex field, in place of the browser's <input type="color">; a
// change applies when it is done (the field committed, a key stepped) as
// "#rrggbb" in lower case; a field that cannot change says why and opens
// nothing.

import { dispatchInput } from '@workspace/ui/testing/input';
import { describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { withTestRoot } from '@workspace/ui/testing/teardown';
import { t } from '@workspace/ui/kit';
import { ColorField, hexColor } from '@workspace/ui';

describe('ColorField', () => {
  const ui = withTestRoot();

  const button = () => ui.host.querySelector<HTMLButtonElement>('.ui-color-field')!;
  const field = () => document.querySelector<HTMLInputElement>('[data-color-hex]');

  it('shows the color and its value, and is no native color input', () => {
    ui.render(createElement(ColorField, { value: '#FF8800', onChange: () => {}, 'aria-label': 'Cursor' }));
    expect(ui.host.querySelector('input[type="color"]')).toBeNull();
    expect(button().textContent).toBe('#ff8800');
    expect(button().getAttribute('aria-label')).toBe(t('ui.color.label', { name: 'Cursor', value: '#ff8800' }));
    expect(button().getAttribute('aria-haspopup')).toBe('dialog');
    expect(ui.host.querySelector<HTMLElement>('.ui-color-swatch')!.style.background).not.toBe('');
  });

  it('opens the area, the hue and the hex field; the field commits a color in lower case', () => {
    const onChange = vi.fn();
    ui.render(createElement(ColorField, { value: '#336699', onChange, 'aria-label': 'Cursor' }));
    act(() => button().click());
    expect(button().getAttribute('aria-expanded')).toBe('true');
    expect(document.querySelector('[data-color-area]')).not.toBeNull();
    expect(document.querySelector('[data-color-hue] input[type="range"]')).not.toBeNull();
    const input = field()!;
    expect(input.getAttribute('aria-label')).toBe(t('ui.color.hex', { name: 'Cursor' }));
    act(() => {
      input.focus();
      dispatchInput(input, '#00FF00');
    });
    act(() => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
    expect(onChange).toHaveBeenLastCalledWith('#00ff00');
  });

  it('applies a step of the hue from the keyboard', () => {
    const onChange = vi.fn();
    ui.render(createElement(ColorField, { value: '#ff0000', onChange, 'aria-label': 'Red' }));
    act(() => button().click());
    const hue = document.querySelector<HTMLInputElement>('[data-color-hue] input[type="range"]')!;
    act(() => hue.focus());
    act(() => hue.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })));
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange.mock.calls[0]![0]).toMatch(/^#[0-9a-f]{6}$/);
    expect(onChange.mock.calls[0]![0]).not.toBe('#ff0000');
  });

  it('cannot open while it cannot change, and says why', () => {
    ui.render(createElement(ColorField, { value: '#123456', onChange: () => {}, 'aria-label': 'Cursor', disabledReason: 'viewOnly' }));
    expect(button().getAttribute('aria-disabled')).toBe('true');
    act(() => button().click());
    expect(button().getAttribute('aria-expanded')).toBe('false');
    expect(field()).toBeNull();
  });

  it('reads any CSS color as #rrggbb', () => {
    expect(hexColor('#ABCDEF')).toBe('#abcdef');
    expect(hexColor('not a color')).toBe('#000000');
  });
});
