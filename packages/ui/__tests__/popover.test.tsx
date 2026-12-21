// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, useRef, useState, type ReactNode } from 'react';
import { withTestRoot } from '@workspace/ui/testing/teardown';
import { key, keyPress, press } from '@workspace/ui/testing';
import { MoreHorizontal } from 'lucide-react';

import { Dialog, IconButton, Popover, usePopoverTrigger, type PopoverCloseReason, type PopoverProps } from '@workspace/ui';
import { resetOverlays } from '@workspace/ui/overlay';

afterEach(() => {
  resetOverlays();
  document.documentElement.style.removeProperty('--ds-motion-exit');
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const { render, unmount } = withTestRoot();
const $ = (sel: string) => document.querySelector<HTMLElement>(sel);
const pop = () => $('.ui-popover');

/** A row with a button that opens a popover, and a button after it. */
function Harness({
  closed = [],
  row,
  popover,
  children,
}: {
  closed?: PopoverCloseReason[];
  row?: { onClick?(): void; onKeyDown?(): void; onContextMenu?(): void };
  popover?: Partial<PopoverProps>;
  children?: ReactNode;
}) {
  const p = usePopoverTrigger({ onOpenChange: (open, reason) => !open && reason && closed.push(reason) });
  return (
    <div data-row="" {...row}>
      <button type="button" data-trigger="" {...p.triggerProps}>
        Open
      </button>
      <button type="button" data-after="">
        After
      </button>
      <Popover {...p.popoverProps} label="Options" {...popover}>
        {children ?? (
          <>
            <button type="button" data-in="1">
              One
            </button>
            <button type="button" data-in="2">
              Two
            </button>
          </>
        )}
      </Popover>
    </div>
  );
}
const trigger = () => $('[data-trigger]')!;

describe('Popover', () => {
  it('opens and closes from its trigger, which says so', () => {
    render(<Harness />);
    expect(pop()).toBeNull();
    expect(trigger().getAttribute('aria-haspopup')).toBe('dialog');
    expect(trigger().getAttribute('aria-expanded')).toBe('false');
    expect(trigger().hasAttribute('aria-controls')).toBe(false);

    press(trigger());
    const p = pop()!;
    expect(p.parentElement).toBe(document.body);
    expect(p.getAttribute('role')).toBe('dialog');
    expect(p.getAttribute('aria-label')).toBe('Options');
    expect(p.hasAttribute('data-float')).toBe(true);
    expect(p.dataset.overlay).toBe('popover');
    expect(p.dataset.state).toBe('open');
    expect(p.style.zIndex).toBe('var(--ds-layer-popover)');
    expect(trigger().getAttribute('aria-expanded')).toBe('true');
    expect(trigger().getAttribute('aria-controls')).toBe(p.id);

    // A press on the trigger is its own: it toggles it.
    press(trigger());
    expect(pop()).toBeNull();
    expect(trigger().getAttribute('aria-expanded')).toBe('false');
  });

  it('works with an IconButton as its trigger', () => {
    function WithIcon() {
      const p = usePopoverTrigger({ role: 'menu' });
      return (
        <>
          <IconButton icon={MoreHorizontal} label="More" data-b="" {...p.buttonProps} />
          <Popover {...p.popoverProps}>
            <button type="button">Item</button>
          </Popover>
        </>
      );
    }
    render(<WithIcon />);
    const b = $('[data-b]')!;
    expect(b.getAttribute('aria-haspopup')).toBe('menu');
    press(b);
    expect(pop()?.getAttribute('role')).toBe('menu');
    expect(b.getAttribute('aria-expanded')).toBe('true');
    expect(b.getAttribute('aria-controls')).toBe(pop()!.id);
  });

  function measureAnchor(rect: (el: Element) => DOMRect) {
    // The window's room, which jsdom does not lay out.
    vi.spyOn(document.documentElement, 'clientWidth', 'get').mockReturnValue(window.innerWidth);
    vi.spyOn(document.documentElement, 'clientHeight', 'get').mockReturnValue(window.innerHeight);
    // The popover's own size (React Aria reads it unscaled).
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(function (this: HTMLElement) {
      return this.matches('.ui-popover') ? 150 : 0;
    });
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this.matches('.ui-popover') ? 100 : 0;
    });
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      return this.matches('.ui-popover') ? new DOMRect(0, 0, 150, 100) : rect(this);
    });
  }

  it('is placed below its anchor, start aligned, and above it when there is no room below', () => {
    let y = 100;
    measureAnchor((el) => (el.matches('[data-trigger]') ? new DOMRect(200, y, 40, 20) : new DOMRect()));
    render(<Harness />);
    press(trigger());
    expect(pop()!.style.position).toBe('absolute');
    expect(pop()!.style.left).toBe('200px');
    expect(pop()!.style.top).toBe('124px');
    expect(pop()!.dataset.placement).toBe('bottom');
    press(trigger());

    y = window.innerHeight - 30;
    press(trigger());
    expect(pop()!.dataset.placement).toBe('top');
    // Its bottom the gap above the anchor's top.
    expect(pop()!.style.bottom).toBe(`${30 + 4}px`);
  });

  it('is placed at the "⋯" of the toolbar its anchor is folded into, not at the hidden anchor', () => {
    measureAnchor((el) => new DOMRect(el.matches('[data-action-more]') ? 400 : 100, 100, 24, 24));
    function Folded({ folded }: { folded: boolean }) {
      const anchor = useRef<HTMLButtonElement>(null);
      return (
        <div className="ui-action-bar">
          <span className="ui-action-custom" data-folded={folded || undefined}>
            <button type="button" ref={anchor}>
              Status
            </button>
          </span>
          <button type="button" data-action-more="">
            ⋯
          </button>
          <Popover open anchor={anchor} onClose={() => {}}>
            <span>Card</span>
          </Popover>
        </div>
      );
    }
    render(<Folded folded />);
    expect(pop()!.style.left).toBe('400px');
    expect(pop()!.style.top).toBe(`${100 + 24 + 4}px`);
    unmount();
    // Not folded, it is placed at its anchor as ever.
    render(<Folded folded={false} />);
    expect(pop()!.style.left).toBe('100px');
  });

  it.each([
    { name: 'at a point', anchor: { x: 300, y: 150 }, top: 150 },
    { name: 'below a box with a gap', anchor: { x: 300, y: 150, width: 64, height: 32 }, top: 150 + 32 + 4 },
  ])('is placed $name', ({ anchor, top }) => {
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      return this.matches('.ui-popover') ? new DOMRect(0, 0, 120, 80) : new DOMRect();
    });
    render(
      <Popover open anchor={anchor} onClose={() => {}}>
        <span>Body</span>
      </Popover>,
    );
    expect(pop()!.style.left).toBe('300px');
    expect(pop()!.style.top).toBe(`${top}px`);
  });

  it('closes on Escape, giving the keyboard back to its trigger', () => {
    const closed: PopoverCloseReason[] = [];
    render(<Harness closed={closed} />);
    act(() => trigger().focus());
    press(trigger());
    // Opened with the pointer, without a field: the popover itself has the keyboard.
    expect(document.activeElement).toBe(pop());
    key('Escape');
    expect(pop()).toBeNull();
    expect(closed).toEqual(['escape']);
    expect(document.activeElement).toBe(trigger());
  });

  it('closes on a press outside, which goes on to what it pressed', () => {
    const closed: PopoverCloseReason[] = [];
    const after = vi.fn();
    render(<Harness closed={closed} />);
    $('[data-after]')!.addEventListener('click', after);
    press(trigger());
    press($('[data-after]')!);
    expect(pop()).toBeNull();
    expect(closed).toEqual(['outside']);
    expect(after).toHaveBeenCalledTimes(1);
  });

  it('stays open for a press in it, and keeps its presses and keys from the row', () => {
    const row = { onClick: vi.fn(), onKeyDown: vi.fn(), onContextMenu: vi.fn() };
    render(<Harness row={row} />);
    press(trigger());
    row.onClick.mockClear();
    const one = $('[data-in="1"]')!;
    press(one);
    act(() => void one.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })));
    key('Delete', {}, one);
    expect(pop()).not.toBeNull();
    expect(row.onClick).not.toHaveBeenCalled();
    expect(row.onContextMenu).not.toHaveBeenCalled();
    expect(row.onKeyDown).not.toHaveBeenCalled();
  });

  it('counts a popover opened from it as inside it', () => {
    function Nested() {
      const inner = usePopoverTrigger();
      return (
        <Harness>
          <button type="button" data-inner="" {...inner.triggerProps}>
            Inner
          </button>
          <Popover {...inner.popoverProps} data-pop="inner">
            <button type="button" data-deep="">
              Deep
            </button>
          </Popover>
        </Harness>
      );
    }
    render(<Nested />);
    press(trigger());
    press($('[data-inner]')!);
    const outer = pop()!;
    const inner = $('[data-pop="inner"]')!;
    // Drawn above the one it came from.
    expect(inner.style.zIndex).toBe('calc(var(--ds-layer-popover) + 1)');
    press($('[data-deep]')!);
    expect(pop()).toBe(outer);
    expect($('[data-pop="inner"]')).toBe(inner);
    // Escape closes the inner one first.
    key('Escape', {}, $('[data-deep]')!);
    expect($('[data-pop="inner"]')).toBeNull();
    expect(pop()).toBe(outer);
    press($('[data-inner]')!);
    press($('[data-after]')!);
    expect(pop()).toBeNull();
  });

  it('gives the keyboard to its first field when it holds a form, however it opened', () => {
    render(
      <Harness>
        <button type="button" data-in="b">
          Pick
        </button>
        <input data-in="name" aria-label="Name" />
      </Harness>,
    );
    press(trigger());
    expect(document.activeElement).toBe($('[data-in="b"]'));
  });

  it("leaves the keyboard where it is with focus 'none'", () => {
    render(<Harness popover={{ focus: 'none' }} />);
    act(() => trigger().focus());
    press(trigger());
    expect(pop()).not.toBeNull();
    expect(document.activeElement).toBe(trigger());
  });

  it('cycles Tab in a form', () => {
    render(
      <Harness>
        <input data-in="a" aria-label="A" />
        <input data-in="b" aria-label="B" />
      </Harness>,
    );
    press(trigger());
    expect(document.activeElement).toBe($('[data-in="a"]'));
    key('Tab');
    expect(document.activeElement).toBe($('[data-in="b"]'));
    expect(key('Tab').defaultPrevented).toBe(true);
    expect(document.activeElement).toBe($('[data-in="a"]'));
    key('Tab', { shiftKey: true });
    expect(document.activeElement).toBe($('[data-in="b"]'));
    expect(pop()).not.toBeNull();
  });

  it('leaves on Tab past its last control for what follows the trigger, and on Shift+Tab for the trigger', () => {
    const closed: PopoverCloseReason[] = [];
    render(<Harness closed={closed} />);
    keyPress(trigger());
    expect(document.activeElement).toBe($('[data-in="1"]'));
    key('Tab');
    expect(document.activeElement).toBe($('[data-in="2"]'));
    key('Tab');
    expect(pop()).toBeNull();
    expect(document.activeElement).toBe($('[data-after]'));
    expect(closed).toEqual(['blur']);

    keyPress(trigger());
    key('Tab', { shiftKey: true });
    expect(pop()).toBeNull();
    expect(document.activeElement).toBe(trigger());
    expect(closed).toEqual(['blur', 'blur']);
  });

  it('stays open under a dialog opened from it whose button takes the keyboard as it mounts', async () => {
    const closed: PopoverCloseReason[] = [];
    function Confirming() {
      const [asking, setAsking] = useState(false);
      return (
        <>
          <button type="button" data-ask="" onClick={() => setAsking(true)}>
            Ask
          </button>
          {asking && (
            <Dialog title="Sure?" onCancel={() => setAsking(false)}>
              <button type="button" data-cancel="" autoFocus onClick={() => setAsking(false)}>
                Cancel
              </button>
            </Dialog>
          )}
        </>
      );
    }
    render(
      <Harness closed={closed}>
        <Confirming />
      </Harness>,
    );
    keyPress(trigger());
    keyPress($('[data-ask]')!);
    // Past the commit that opened it.
    await act(async () => {});
    expect(document.activeElement).toBe($('[data-cancel]'));
    expect(pop()).not.toBeNull();
    // Escape closes the dialog alone, and the keyboard goes back into the popover.
    key('Escape');
    expect($('[data-cancel]')).toBeNull();
    expect(pop()).not.toBeNull();
    expect(document.activeElement).toBe($('[data-ask]'));
    await act(async () => {});
    expect(pop()).not.toBeNull();
    expect(closed).toEqual([]);
  });

  it('closes when the keyboard is put elsewhere', async () => {
    const closed: PopoverCloseReason[] = [];
    render(<Harness closed={closed} />);
    keyPress(trigger());
    await act(async () => $('[data-after]')!.focus());
    expect(pop()).toBeNull();
    expect(closed).toEqual(['blur']);
  });

  it.each([
    { form: false, keepOnScroll: undefined, stays: false },
    { form: true, keepOnScroll: undefined, stays: true },
    { form: false, keepOnScroll: true, stays: true },
    { form: true, keepOnScroll: false, stays: false },
  ])('handles scrolling the anchor with form=$form and keepOnScroll=$keepOnScroll', ({ form, keepOnScroll, stays }) => {
    const closed: PopoverCloseReason[] = [];
    render(
      <Harness closed={closed} popover={{ keepOnScroll }}>
        {form ? <input data-field="" defaultValue="typed" /> : null}
      </Harness>,
    );
    press(trigger());
    act(() => void $('[data-row]')!.dispatchEvent(new Event('scroll')));
    expect(!!pop()).toBe(stays);
    expect(closed).toEqual(stays ? [] : ['scroll']);
    if (stays && form) expect(document.querySelector<HTMLInputElement>('[data-field]')!.value).toBe('typed');
  });

  it('plays its exit, then leaves the page', () => {
    vi.useFakeTimers();
    document.documentElement.style.setProperty('--ds-motion-exit', '100ms');
    render(<Harness />);
    press(trigger());
    expect(pop()!.dataset.state).toBe('open');
    press(trigger());
    expect(pop()!.dataset.state).toBe('closed');
    expect(pop()!.hasAttribute('inert')).toBe(true);
    act(() => void vi.advanceTimersByTime(99));
    expect(pop()).not.toBeNull();
    act(() => void vi.advanceTimersByTime(1));
    expect(pop()).toBeNull();
  });
});
