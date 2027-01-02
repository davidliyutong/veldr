// @vitest-environment jsdom
//
// The overlay stack (ui/overlay.ts) and exits (ui/presence.tsx): Escape
// closes the topmost overlay, one per press, and the keyboard goes back to
// what had it when that one opened; a press outside closes popovers, not a
// dialog nor what lies under one, a popover opened from another counting
// as inside it; each is drawn above those opened before it and above the
// overlay it came from, marked data-float; an exit keeps it mounted for the
// tokens' exit duration, none with reduced motion.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, useRef, useState, type ReactNode } from 'react';
import { withTestRoot } from '@workspace/ui/testing/teardown';

import { Dialog } from '@workspace/ui';
import {
  closeTop,
  notifyFloats,
  openOverlays,
  registerFloat,
  registeredFloats,
  resetOverlays,
  setOverlayFocusFallback,
  useFloatSurface,
  useOverlay,
  watchFloats,
  type CloseReason,
  type OverlayLayer,
} from '@workspace/ui/overlay';
import { exitDuration, MOTION_EXIT_MS, parseDuration, Presence, usePresence } from '@workspace/ui/presence';
import { closeTopDialog, openDialogs } from '@workspace/ui/dialogClose';
import { Dropdown } from '@workspace/ui/Dropdown';

const ui = withTestRoot();

afterEach(() => {
  ui.unmount();
  resetOverlays();
  document.documentElement.style.removeProperty('--ds-motion-exit');
  delete document.documentElement.dataset.motion;
  vi.useRealTimers();
});

const render = ui.render;
const $ = (sel: string) => document.querySelector<HTMLElement>(sel);
const escape = (target: EventTarget = document.activeElement ?? document.body) =>
  act(() => void target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));
const press = (target: EventTarget) =>
  act(() => {
    target.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
  });

/** An overlay that says why it closed, with a field inside and, opened from
 * it, children. */
function Float({
  id,
  layer = 'popover',
  closed,
  trigger,
  children,
  ...rest
}: {
  id: string;
  layer?: OverlayLayer;
  closed: Array<[string, CloseReason]>;
  trigger?: React.RefObject<HTMLElement | null>;
  children?: ReactNode;
  closeOnOutside?: boolean;
}) {
  const [open, setOpen] = useState(true);
  const o = useOverlay<HTMLDivElement>({
    layer,
    open,
    trigger,
    ...rest,
    onClose: (reason) => {
      closed.push([id, reason]);
      setOpen(false);
    },
  });
  if (!open) return null;
  return (
    <div ref={o.ref} data-id={id} {...o.props}>
      <input data-field={id} />
      {children}
    </div>
  );
}

describe('the overlay stack', () => {
  it('closes the topmost on Escape, one per press, the keyboard going back each time', () => {
    const closed: Array<[string, CloseReason]> = [];
    const start = document.createElement('button');
    document.body.append(start);
    start.focus();
    function Two() {
      const [second, setSecond] = useState(false);
      return (
        <>
          <Float id="a" closed={closed}>
            <button data-open onClick={() => setSecond(true)} />
          </Float>
          {second && <Float id="b" closed={closed} />}
        </>
      );
    }
    render(<Two />);
    // The keyboard moves into the first, which opens the second.
    $('[data-field=a]')!.focus();
    act(() => $('[data-open]')!.click());
    $('[data-field=b]')!.focus();
    expect(openOverlays()).toBe(2);
    escape();
    expect(closed).toEqual([['b', 'escape']]);
    expect($('[data-id=b]')).toBeNull();
    // Back to what had it when the second opened: the first's field.
    expect(document.activeElement).toBe($('[data-field=a]'));
    escape();
    expect(closed).toEqual([
      ['b', 'escape'],
      ['a', 'escape'],
    ]);
    expect(document.activeElement).toBe(start);
    expect(openOverlays()).toBe(0);
    start.remove();
  });

  it('takes Escape pressed outside every overlay before anything under it sees it', () => {
    const closed: Array<[string, CloseReason]> = [];
    const term = document.createElement('textarea');
    document.body.append(term);
    const seen = vi.fn();
    term.addEventListener('keydown', seen);
    term.focus();
    render(<Float id="a" closed={closed} />);
    escape(term);
    expect(closed).toEqual([['a', 'escape']]);
    expect(seen).not.toHaveBeenCalled();
    // With nothing open, the key is the terminal's.
    escape(term);
    expect(seen).toHaveBeenCalledTimes(1);
    term.remove();
  });

  it('lets a field in an overlay take its own Escape first', () => {
    const closed: Array<[string, CloseReason]> = [];
    render(<Float id="a" closed={closed} />);
    const field = $('[data-field=a]')!;
    field.addEventListener('keydown', (e) => e.preventDefault(), { once: true });
    escape(field);
    expect(closed).toEqual([]);
    escape(field);
    expect(closed).toEqual([['a', 'escape']]);
  });

  it('skips tooltips, and notifications the keyboard is not in', () => {
    const closed: Array<[string, CloseReason]> = [];
    render(
      <>
        <Float id="pop" closed={closed} />
        <Float id="tip" layer="tooltip" closed={closed} />
        <Float id="note" layer="notification" closed={closed} />
      </>,
    );
    escape(document.body);
    expect(closed).toEqual([['pop', 'escape']]);
    $('[data-field=note]')!.focus();
    escape();
    expect(closed).toEqual([
      ['pop', 'escape'],
      ['note', 'escape'],
    ]);
    escape(document.body);
    expect(closed).toHaveLength(2);
    expect($('[data-id=tip]')).not.toBeNull();
  });

  it('closes popovers on a press outside, not on one inside or on their button, nor in one opened from them', () => {
    const closed: Array<[string, CloseReason]> = [];
    function Anchored({ sub }: { sub: boolean }) {
      const button = useRef<HTMLButtonElement>(null);
      return (
        <>
          <button ref={button} data-trigger />
          <Float id="menu" closed={closed} trigger={button}>
            {/* Drawn inside the menu: it is the menu's. */}
            {sub && <Float id="sub" closed={closed} />}
          </Float>
        </>
      );
    }
    render(<Anchored sub={false} />);
    // Its button toggles it itself.
    press($('[data-trigger]')!);
    expect(closed).toEqual([]);
    render(<Anchored sub />);
    press($('[data-field=menu]')!);
    expect(closed).toEqual([['sub', 'outside']]);
    closed.length = 0;
    render(<Anchored sub={false} />);
    render(<Anchored sub />);
    press($('[data-field=sub]')!);
    expect(closed).toEqual([]);
    const outside = document.createElement('div');
    document.body.append(outside);
    press(outside);
    expect(closed.map(([id, r]) => `${id}:${r}`).sort()).toEqual(['menu:outside', 'sub:outside']);
    outside.remove();
  });

  it('counts a popover opened while the keyboard is in another as inside it', () => {
    const closed: Array<[string, CloseReason]> = [];
    function Nested() {
      const [sub, setSub] = useState(false);
      return (
        <>
          <Float id="menu" closed={closed}>
            <button data-more onClick={() => setSub(true)} />
          </Float>
          {/* Drawn elsewhere (a portal), opened from the menu. */}
          {sub && <Float id="sub" closed={closed} />}
        </>
      );
    }
    render(<Nested />);
    $('[data-more]')!.focus();
    act(() => $('[data-more]')!.click());
    press($('[data-field=sub]')!);
    expect(closed).toEqual([]);
    // A press in the menu closes the submenu only.
    press($('[data-field=menu]')!);
    expect(closed).toEqual([['sub', 'outside']]);
  });

  it('leaves dialogs, and what lies under one, to presses', () => {
    const closed: Array<[string, CloseReason]> = [];
    render(
      <>
        <Float id="under" closed={closed} />
        <Float id="dialog" layer="dialog" closed={closed} />
      </>,
    );
    const outside = document.createElement('div');
    document.body.append(outside);
    press(outside);
    expect(closed).toEqual([]);
    outside.remove();
  });

  it('draws each above those opened before it, and above the overlay it came from', () => {
    const closed: Array<[string, CloseReason]> = [];
    function Stack() {
      const [list, setList] = useState(false);
      return (
        <>
          <Float id="p1" closed={closed} />
          <Float id="p2" closed={closed} />
          <Float id="dialog" layer="dialog" closed={closed}>
            <button data-list onClick={() => setList(true)} />
          </Float>
          {list && <Float id="list" closed={closed} />}
        </>
      );
    }
    render(<Stack />);
    $('[data-list]')!.focus();
    act(() => $('[data-list]')!.click());
    const z = (id: string) => $(`[data-id=${id}]`)!.style.zIndex;
    expect(z('p1')).toBe('var(--ds-layer-popover)');
    expect(z('p2')).toBe('calc(var(--ds-layer-popover) + 1)');
    expect(z('dialog')).toBe('var(--ds-layer-dialog)');
    // A list opened from the dialog lies over it, not under it.
    expect(z('list')).toBe('calc(var(--ds-layer-dialog) + 1)');
    for (const id of ['p1', 'p2', 'dialog', 'list']) {
      expect($(`[data-id=${id}]`)!.hasAttribute('data-float')).toBe(true);
      expect($(`[data-id=${id}]`)!.dataset.state).toBe('open');
    }
    expect($('[data-id=list]')!.dataset.overlay).toBe('popover');
    // Escape closes the list over the dialog first.
    escape();
    expect(closed).toEqual([['list', 'escape']]);
  });

  it('gives the keyboard to the fallback when what had it is gone', () => {
    const closed: Array<[string, CloseReason]> = [];
    const pane = document.createElement('textarea');
    document.body.append(pane);
    const stop = setOverlayFocusFallback(() => pane.focus());
    const gone = document.createElement('button');
    document.body.append(gone);
    gone.focus();
    render(<Float id="a" closed={closed} />);
    $('[data-field=a]')!.focus();
    gone.remove();
    escape();
    expect(document.activeElement).toBe(pane);
    stop();
    pane.remove();
  });

  it('leaves the keyboard where the user put it, and where a press outside put it', () => {
    const closed: Array<[string, CloseReason]> = [];
    const opener = document.createElement('button');
    const other = document.createElement('input');
    document.body.append(opener, other);
    opener.focus();
    render(<Float id="a" closed={closed} />);
    other.focus();
    escape(other);
    expect(document.activeElement).toBe(other);
    render(<></>);
    opener.focus();
    render(<Float id="b" closed={closed} />);
    $('[data-field=b]')!.focus();
    press(document.body);
    expect(closed.at(-1)).toEqual(['b', 'outside']);
    expect(document.activeElement).not.toBe(opener);
    opener.remove();
    other.remove();
  });

  it('closes the dialog on top for Close Pane and Close Tab, and counts dialogs', () => {
    const closed: Array<[string, CloseReason]> = [];
    render(
      <>
        <Float id="d1" layer="dialog" closed={closed} />
        <Float id="pop" closed={closed} />
        <Float id="d2" layer="dialog" closed={closed} />
      </>,
    );
    expect(openDialogs()).toBe(2);
    act(() => void expect(closeTopDialog()).toBe(true));
    expect(closed).toEqual([['d2', 'command']]);
    expect(openDialogs()).toBe(1);
    act(() => void expect(closeTop('dialog')).toBe(true));
    expect(closeTopDialog()).toBe(false);
    expect(closed.map(([id]) => id)).toEqual(['d2', 'd1']);
    expect(openOverlays()).toBe(1);
  });
});

describe('the kit Dialog in the stack', () => {
  it('closes a list open over it before itself, on Escape and on a press on the backdrop', async () => {
    let cancelled = 0;
    function WithList() {
      const [v, setV] = useState('a');
      return (
        <Dialog title="Edit" onCancel={() => cancelled++}>
          <Dropdown
            aria-label="Choice"
            value={v}
            onChange={setV}
            items={[
              { value: 'a', label: 'A' },
              { value: 'b', label: 'B' },
            ]}
          />
        </Dialog>
      );
    }
    render(<WithList />);
    await act(async () => $('.picker-button')!.click());
    expect($('.picker')).not.toBeNull();
    // The list lies over the dialog.
    expect($('.picker')!.style.zIndex).toBe('calc(var(--ds-layer-dialog) + 1)');
    await act(async () => $('.picker-search')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    expect($('.picker')).toBeNull();
    expect(cancelled).toBe(0);
    expect(document.activeElement).toBe($('.picker-button'));
    await act(async () => $('.picker-button')!.click());
    expect($('.picker')).not.toBeNull();
    press($('.modal-backdrop')!);
    expect($('.picker')).toBeNull();
    expect(cancelled).toBe(0);
    press($('.modal-backdrop')!);
    expect(cancelled).toBe(1);
  });

  it('goes round its fields with Tab, and gives the keyboard back when it closes', async () => {
    const opener = document.createElement('button');
    document.body.append(opener);
    opener.focus();
    function Shown() {
      const [open, setOpen] = useState(true);
      return open ? (
        <Dialog title="T" onCancel={() => setOpen(false)}>
          <input data-first />
          <button data-last>OK</button>
        </Dialog>
      ) : null;
    }
    render(<Shown />);
    await act(async () => {});
    expect(document.activeElement).toBe($('[data-first]'));
    const tab = (shiftKey = false) =>
      act(() => void document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey, bubbles: true })));
    tab();
    expect(document.activeElement).toBe($('[data-last]'));
    tab();
    // Round to the head's close button, the first in the dialog.
    expect(document.activeElement).toBe($('.modal-head button'));
    tab(true);
    expect(document.activeElement).toBe($('[data-last]'));
    escape();
    expect($('.modal')).toBeNull();
    expect(document.activeElement).toBe(opener);
    opener.remove();
  });
});

describe('exits', () => {
  it('derives the exit statically without calling getComputedStyle, returning 0 with reduced motion', () => {
    const computedSpy = vi.spyOn(window, 'getComputedStyle');
    const styleEl = document.createElement('style');
    try {
      expect(parseDuration('100ms')).toBe(100);
      expect(parseDuration('0.14s')).toBe(140);
      expect(parseDuration('')).toBe(0);
      // Without stylesheets or opt-in: 0 (unit tests unmount immediately), even
      // when unrelated third-party styles (e.g. Monaco colors) are present.
      expect(exitDuration()).toBe(0);
      styleEl.textContent = '.monaco-colors { color: red; }';
      document.head.append(styleEl);
      expect(exitDuration()).toBe(0);
      // With tokens.css loaded: static tokens.motion.exit without getComputedStyle.
      styleEl.textContent = ':root { --ds-motion-exit: 100ms; }';
      expect(exitDuration()).toBe(MOTION_EXIT_MS);
      // Replacing the motion <style> with an unrelated <style> of the same count invalidates cache.
      const replacement = document.createElement('style');
      replacement.textContent = '.unrelated { display: block; }';
      styleEl.replaceWith(replacement);
      expect(exitDuration()).toBe(0);
      replacement.replaceWith(styleEl);
      expect(exitDuration()).toBe(MOTION_EXIT_MS);
      // Mutating the cached <style> to remove --ds-motion-exit also invalidates cache.
      styleEl.textContent = '.other { color: blue; }';
      expect(exitDuration()).toBe(0);
      styleEl.textContent = ':root { --ds-motion-exit: 100ms; }';
      expect(exitDuration()).toBe(MOTION_EXIT_MS);
      // Explicit data-motion="reduced" forces instant exit.
      document.documentElement.dataset.motion = 'reduced';
      expect(exitDuration()).toBe(0);
      delete document.documentElement.dataset.motion;
      // System prefers-reduced-motion also forces instant exit unless data-motion="full".
      const origMatchMedia = window.matchMedia;
      Object.defineProperty(window, 'matchMedia', {
        configurable: true,
        value: (q: string) => ({ matches: q === '(prefers-reduced-motion: reduce)', media: q }),
      });
      try {
        expect(exitDuration()).toBe(0);
        document.documentElement.dataset.motion = 'full';
        expect(exitDuration()).toBe(MOTION_EXIT_MS);
      } finally {
        if (origMatchMedia) Object.defineProperty(window, 'matchMedia', { configurable: true, value: origMatchMedia });
        else delete (window as { matchMedia?: unknown }).matchMedia;
        delete document.documentElement.dataset.motion;
      }
      // Inline --ds-motion-exit overrides duration without getComputedStyle.
      styleEl.remove();
      document.documentElement.style.setProperty('--ds-motion-exit', '100ms');
      expect(exitDuration()).toBe(100);
      document.documentElement.dataset.motion = 'reduced';
      expect(exitDuration()).toBe(0);
      expect(computedSpy).not.toHaveBeenCalled();
    } finally {
      styleEl.remove();
      computedSpy.mockRestore();
    }
  });

  it('keeps a closing overlay mounted, closed and out of the stack, for the exit, then unmounts it', () => {
    vi.useFakeTimers();
    document.documentElement.style.setProperty('--ds-motion-exit', '100ms');
    const closed: Array<[string, CloseReason]> = [];
    const draw = (value: string | undefined) => render(<Presence value={value}>{(v) => <Float id={v} closed={closed} />}</Presence>);
    draw('a');
    expect($('[data-id=a]')!.dataset.state).toBe('open');
    expect(openOverlays()).toBe(1);
    draw(undefined);
    const leaving = $('[data-id=a]')!;
    expect(leaving.dataset.state).toBe('closed');
    expect(leaving.hasAttribute('inert')).toBe(true);
    expect(openOverlays()).toBe(0);
    act(() => void vi.advanceTimersByTime(99));
    expect($('[data-id=a]')).not.toBeNull();
    act(() => void vi.advanceTimersByTime(1));
    expect($('[data-id=a]')).toBeNull();
    // Opened again during an exit: drawn anew, open.
    draw('b');
    draw(undefined);
    draw('b');
    expect($('[data-id=b]')!.dataset.state).toBe('open');
    expect(openOverlays()).toBe(1);
  });

  it('unmounts at once with reduced motion, or without the stylesheet', () => {
    vi.useFakeTimers();
    const closed: Array<[string, CloseReason]> = [];
    const draw = (value: string | undefined) => render(<Presence value={value}>{(v) => <Float id={v} closed={closed} />}</Presence>);
    draw('a');
    draw(undefined);
    expect($('[data-id=a]')).toBeNull();
    document.documentElement.style.setProperty('--ds-motion-exit', '100ms');
    document.documentElement.dataset.motion = 'reduced';
    draw('b');
    draw(undefined);
    expect($('[data-id=b]')).toBeNull();
  });

  it('keeps the last value while closing (usePresence)', () => {
    vi.useFakeTimers();
    document.documentElement.style.setProperty('--ds-motion-exit', '50ms');
    const seen: Array<[boolean, string, string | undefined]> = [];
    function Probe({ value }: { value?: string }) {
      const p = usePresence(value);
      seen.push([p.present, p.state, p.value]);
      return null;
    }
    render(<Probe value="x" />);
    render(<Probe />);
    expect(seen.at(-1)).toEqual([true, 'closed', 'x']);
    act(() => void vi.advanceTimersByTime(50));
    expect(seen.at(-1)).toEqual([false, 'closed', undefined]);
  });
});

describe('the float registry', () => {
  it('ref-counts registerFloat, notifies watchers, and ignores data-float="hint"', () => {
    let calls = 0;
    const stop = watchFloats(window, () => calls++);
    try {
      const el = document.createElement('div');
      el.dataset.float = '';
      document.body.append(el);
      const off1 = registerFloat(el);
      const off2 = registerFloat(el);
      expect(registeredFloats(window).has(el)).toBe(true);
      expect(calls).toBe(1);
      // First disposer keeps the element registered; calling it twice is idempotent.
      off1();
      off1();
      expect(registeredFloats(window).has(el)).toBe(true);
      expect(calls).toBe(1);
      notifyFloats(window);
      expect(calls).toBe(2);
      off2();
      expect(registeredFloats(window).has(el)).toBe(false);
      expect(calls).toBe(3);

      const hint = document.createElement('div');
      hint.dataset.float = 'hint';
      document.body.append(hint);
      const offHint = registerFloat(hint);
      expect(registeredFloats(window).has(hint)).toBe(false);
      expect(calls).toBe(3);
      offHint();
      expect(calls).toBe(3);
      el.remove();
      hint.remove();
    } finally {
      stop();
    }
  });

  it('registers useFloatSurface while active and auto-registers non-hint useOverlay elements', () => {
    let calls = 0;
    const stop = watchFloats(window, () => calls++);
    try {
      function Surface({ active }: { active: boolean }) {
        const ref = useFloatSurface<HTMLDivElement>(active);
        return <div ref={ref} data-surface="" data-float={active ? '' : undefined} />;
      }
      function HintOverlay() {
        const o = useOverlay<HTMLDivElement>({ layer: 'tooltip', onClose: () => {} });
        return <div ref={o.ref} data-hint="" data-float="hint" />;
      }
      render(
        <>
          <Surface active={false} />
          <HintOverlay />
        </>,
      );
      expect(registeredFloats(window).size).toBe(0);
      expect(calls).toBe(0);

      render(
        <>
          <Surface active={true} />
          <Float id="pop" closed={[]} />
          <HintOverlay />
        </>,
      );
      const surface = $('[data-surface]')!;
      const pop = $('[data-id=pop]')!;
      const hint = $('[data-hint]')!;
      expect(registeredFloats(window).has(surface)).toBe(true);
      expect(registeredFloats(window).has(pop)).toBe(true);
      expect(registeredFloats(window).has(hint)).toBe(false);

      render(<Surface active={false} />);
      expect(registeredFloats(window).has(surface)).toBe(false);
      expect(registeredFloats(window).has(pop)).toBe(false);
    } finally {
      stop();
    }
  });
});
