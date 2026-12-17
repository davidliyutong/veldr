// @vitest-environment jsdom
// Desktop useDismiss integration with the @workspace/ui overlay stack.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, useRef, useState } from 'react';
import { withTestRoot } from '@test/teardown';
import { escapeTop, resetOverlays } from '@workspace/ui/overlay';
import { useDismiss } from '../../components/useDismiss';

const ui = withTestRoot();

afterEach(() => {
  ui.unmount();
  resetOverlays();
});

const $ = (sel: string) => document.querySelector<HTMLElement>(sel);
const escape = (target: EventTarget = document.activeElement ?? document.body) =>
  act(() => void target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));

describe('useDismiss in the overlay stack', () => {
  it("leaves a terminal's Escape to it while a hovered popover is open, closing it from its button", () => {
    const term = document.createElement('textarea');
    document.body.append(term);
    const seen = vi.fn();
    term.addEventListener('keydown', seen);
    let closes = 0;
    function Hovered() {
      const ref = useRef<HTMLSpanElement>(null);
      const button = useRef<HTMLButtonElement>(null);
      useDismiss(true, ref, () => void closes++, button, true);
      return (
        <span ref={ref}>
          <button ref={button} data-tray />
        </span>
      );
    }
    term.focus();
    ui.render(<Hovered />);
    escape(term);
    expect(seen).toHaveBeenCalledTimes(1);
    expect(closes).toBe(0);
    $('[data-tray]')!.focus();
    escape();
    expect(closes).toBe(1);
    term.remove();
  });

  it('keeps useDismiss popovers in the stack: Escape, presses and the keyboard back', () => {
    const opener = document.createElement('button');
    document.body.append(opener);
    opener.focus();
    let closes = 0;
    function Pop() {
      const [open, setOpen] = useState(true);
      const ref = useRef<HTMLDivElement>(null);
      useDismiss(open, ref, () => (closes++, setOpen(false)));
      return open ? (
        <div ref={ref}>
          <input data-field="pop" />
        </div>
      ) : null;
    }
    ui.render(<Pop />);
    $('[data-field=pop]')!.focus();
    escape();
    expect(closes).toBe(1);
    expect(document.activeElement).toBe(opener);
    expect(escapeTop()).toBe(false);
    opener.remove();
  });
});
