// @vitest-environment jsdom
//
// A color (ui/ColorField.tsx): a button with the swatch and the hex value
// opening a popover with the saturation-and-brightness area, the hue slider
// and the hex field, in place of the browser's <input type="color">; a
// change applies when it is done (the field committed, a key stepped) as
// "#rrggbb" in lower case; a field that cannot change says why and opens
// nothing.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { t } from '../i18n';
import { ColorField, hexColor } from '../ui';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('ColorField', () => {
  let host: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  const button = () => host.querySelector<HTMLButtonElement>('.ui-color-field')!;
  const field = () => document.querySelector<HTMLInputElement>('[data-color-hex]');

  it('shows the color and its value, and is no native color input', () => {
    act(() => root.render(createElement(ColorField, { value: '#FF8800', onChange: () => {}, 'aria-label': 'Cursor' })));
    expect(host.querySelector('input[type="color"]')).toBeNull();
    expect(button().textContent).toBe('#ff8800');
    expect(button().getAttribute('aria-label')).toBe(t('ui.color.label', { name: 'Cursor', value: '#ff8800' }));
    expect(button().getAttribute('aria-haspopup')).toBe('dialog');
    expect(host.querySelector<HTMLElement>('.ui-color-swatch')!.style.background).not.toBe('');
  });

  it('opens the area, the hue and the hex field; the field commits a color in lower case', () => {
    const onChange = vi.fn();
    act(() => root.render(createElement(ColorField, { value: '#336699', onChange, 'aria-label': 'Cursor' })));
    act(() => button().click());
    expect(button().getAttribute('aria-expanded')).toBe('true');
    expect(document.querySelector('[data-color-area]')).not.toBeNull();
    expect(document.querySelector('[data-color-hue] input[type="range"]')).not.toBeNull();
    const input = field()!;
    expect(input.getAttribute('aria-label')).toBe(t('ui.color.hex', { name: 'Cursor' }));
    act(() => {
      input.focus();
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      set.call(input, '#00FF00');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    act(() => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
    expect(onChange).toHaveBeenLastCalledWith('#00ff00');
  });

  it('applies a step of the hue from the keyboard', () => {
    const onChange = vi.fn();
    act(() => root.render(createElement(ColorField, { value: '#ff0000', onChange, 'aria-label': 'Red' })));
    act(() => button().click());
    const hue = document.querySelector<HTMLInputElement>('[data-color-hue] input[type="range"]')!;
    act(() => hue.focus());
    act(() => hue.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })));
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange.mock.calls[0]![0]).toMatch(/^#[0-9a-f]{6}$/);
    expect(onChange.mock.calls[0]![0]).not.toBe('#ff0000');
  });

  it('cannot open while it cannot change, and says why', () => {
    act(() =>
      root.render(createElement(ColorField, { value: '#123456', onChange: () => {}, 'aria-label': 'Cursor', disabledReason: 'viewOnly' })),
    );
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
