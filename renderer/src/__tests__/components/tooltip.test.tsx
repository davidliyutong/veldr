// @vitest-environment jsdom
// Desktop native-view placement integration with @workspace/ui Tooltip.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement as h, type ReactElement } from 'react';
import { withTestRoot } from '@test/teardown';
import { pointer } from '@workspace/ui/testing';
import { Tooltip, TOOLTIP_TIMING, type TooltipProps } from '@workspace/ui';
import { nativeViewsFor, resetNativeViews } from '../../lib/nativeViews';
import tokens from '../../../../spec/tokens.json';

const EXIT = tokens.motion.exit;
const ui = withTestRoot();

beforeEach(() => {
  vi.useFakeTimers();
  document.documentElement.style.setProperty('--ds-motion-exit', `${EXIT}ms`);
});

afterEach(() => {
  ui.unmount();
  act(() => void vi.advanceTimersByTime(TOOLTIP_TIMING.cooldown + EXIT + 1));
  vi.useRealTimers();
  resetNativeViews();
  vi.restoreAllMocks();
  document.documentElement.style.removeProperty('--ds-motion-exit');
});

const q = (sel: string) => ui.host.querySelector<HTMLElement>(sel)!;
const wait = (ms: number) => act(() => void vi.advanceTimersByTime(ms));
const tip = () => document.querySelector<HTMLElement>('[role=tooltip]')!;
function enter(el: Element) {
  pointer(el, 'pointermove');
  pointer(el, 'pointerover', { relatedTarget: null });
}
function leave(el: Element) {
  pointer(el, 'pointerout', { relatedTarget: document.body });
  pointer(document.body, 'pointerover', { relatedTarget: el });
  pointer(document.body, 'pointermove');
}
const tt = (props: Omit<TooltipProps, 'children'>, trigger: ReactElement) => h(Tooltip, { ...props, children: trigger });
const button = (label: string) => h('button', { type: 'button', 'data-b': label }, label);
const b = (label: string) => q(`[data-b="${label}"]`);

describe('Tooltip beside a native view', () => {
  it('keeps the accessible description when no space fits and restores the hint when the view leaves', () => {
    ui.render(tt({ content: 'Help' }, button('help')));
    const row = b('help');
    enter(row);
    wait(TOOLTIP_TIMING.delay);
    const hint = tip();
    hint.getBoundingClientRect = () => new DOMRect(12, 30, 100, 24);
    row.getBoundingClientRect = () => new DOMRect(12, 0, 80, 24);
    const coord = nativeViewsFor();
    const slot = document.createElement('div');
    document.body.append(slot);
    try {
      slot.getBoundingClientRect = () => new DOMRect(0, 24, window.innerWidth, 600);
      const handle = coord.register('browser:chat', slot, vi.fn());
      coord.flushNow();
      expect(hint.style.visibility).toBe('hidden');
      expect(row.getAttribute('aria-describedby')).toBe(hint.id);
      handle.dispose();
      coord.flushNow();
      expect(hint.style.visibility).toBe('');
    } finally {
      slot.remove();
    }
  });

  it('wraps a sidebar hint above its row without hiding or resizing the page, even during exit', () => {
    const coord = nativeViewsFor();
    const place = vi.fn();
    const slot = document.createElement('div');
    document.body.append(slot);
    slot.getBoundingClientRect = () => new DOMRect(200, 50, 600, 500);
    coord.register('browser:chat', slot, place);
    coord.flushNow();
    expect(place).toHaveBeenCalledWith({ x: 200, y: 50, width: 600, height: 500 });

    ui.render(tt({ content: 'An app and its long address', placement: 'right' }, button('app')));
    try {
      const row = b('app');
      row.getBoundingClientRect = () => new DOMRect(8, 450, 185, 24);
      vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
        if (this.classList.contains('ui-tooltip')) {
          return new DOMRect(199, 450, parseFloat(this.style.maxWidth) || 280, 40);
        }
        return new DOMRect();
      });
      enter(row);
      wait(TOOLTIP_TIMING.delay);
      coord.flushNow();
      expect(tip().style.maxWidth).toBe('186px');
      expect(tip().style.translate).toBe('-191px -46px');
      expect(tip().style.visibility).toBe('');
      leave(row);
      coord.flushNow();
      wait(EXIT);
      coord.flushNow();
      expect(place).toHaveBeenCalledTimes(1);
    } finally {
      slot.remove();
    }
  });
});
