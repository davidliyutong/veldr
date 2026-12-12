// @vitest-environment jsdom
//
// The formula under the pointer in a terminal (components/MathPopover.tsx):
// the kit's hover card anchored to the formula's box (not a popover of its
// own inside the terminal), opening once the card's rest has passed, with
// Copy; it closes when the terminal says the pointer moved on, and when it
// closes by itself (the pointer left the card) the terminal is told, so it
// forgets the formula. Its Escape is the terminal's while the keyboard is
// not in it.

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, createRef, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { MathPopover } from '../components/MathPopover';
import { t } from '../i18n';
import { HOVER_CLOSE_MS, HOVER_OPEN_MS } from '../ui';
import { resetOverlays } from '../ui/overlay';
import type { ShownMath } from '../vt/pane';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
const term = createRef<HTMLDivElement>();

beforeEach(() => {
  vi.useFakeTimers();
  const box = HTMLElement.prototype.getBoundingClientRect;
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    return this.classList.contains('term-host')
      ? ({ left: 100, top: 50, right: 900, bottom: 650, width: 800, height: 600, x: 100, y: 50 } as DOMRect)
      : box.call(this);
  });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  resetOverlays();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const render = (el: ReactElement) => act(() => root.render(el));
const wait = (ms: number) => act(() => void vi.advanceTimersByTime(ms));
const card = () => document.querySelector<HTMLElement>('.ui-hover-card.math-popover');

const MATH: ShownMath = {
  cells: [
    { y: 2, from: 4, to: 12 },
    { y: 3, from: 4, to: 10 },
  ],
  tex: 'e^{i\\pi} + 1 = 0',
  display: true,
  html: '<span class="katex">e</span>',
};

function Terminal({ math, onClosed }: { math?: ShownMath; onClosed(): void }) {
  return (
    <div ref={term} className="term-host">
      <MathPopover math={math} cw={8} ch={16} host={term} onClosed={onClosed} />
    </div>
  );
}

it('shows the formula in a hover card over the page, anchored to its box, with Copy', () => {
  const onClosed = vi.fn();
  render(<Terminal onClosed={onClosed} />);
  render(<Terminal math={MATH} onClosed={onClosed} />);
  expect(card()).toBeNull();
  wait(HOVER_OPEN_MS);
  const c = card()!;
  // A portal to the body (no longer inside the terminal), in the hints' layer.
  expect(c.parentElement).toBe(document.body);
  expect(c.closest('.term-host')).toBeNull();
  expect(c.dataset.overlay).toBe('tooltip');
  expect(c.getAttribute('aria-label')).toBe(t('math.title'));
  expect(c.querySelector('.math-render .katex')).not.toBeNull();
  expect(c.querySelector('[data-math-copy]')?.getAttribute('aria-label')).toBe(t('math.copy'));
  // The terminal keeps the keyboard and its Escape.
  expect(c.contains(document.activeElement)).toBe(false);
  act(() => void window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
  expect(card()).not.toBeNull();
  // The pointer moved on: the terminal says so, and it closes.
  render(<Terminal onClosed={onClosed} />);
  expect(card()).toBeNull();
});

it('tells the terminal when it closes by itself, the pointer having left it', () => {
  const onClosed = vi.fn();
  render(<Terminal math={MATH} onClosed={onClosed} />);
  wait(HOVER_OPEN_MS);
  const c = card()!;
  act(() => {
    c.dispatchEvent(new PointerEvent('pointerenter', { pointerType: 'mouse' }));
    c.dispatchEvent(new PointerEvent('pointerleave', { pointerType: 'mouse', relatedTarget: document.body }));
  });
  wait(HOVER_CLOSE_MS);
  expect(card()).toBeNull();
  expect(onClosed).toHaveBeenCalled();
});
