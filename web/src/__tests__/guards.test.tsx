// @vitest-environment jsdom
//
// The guards of the kit (docs/features/52-ui-components.md): a button and a
// menu item that act only when held, the Undo toast, a copy that says how
// it went, state that outlives its component, and toasts whose time stops
// while the pointer is on them.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { Notifications } from '../components/Notifications';
import { ContextMenu } from '../ui/Menu';
import { openMenu, useMenu } from '../contextMenu';
import { useDialog } from '../dialog';
import { t } from '../i18n';
import { TOAST_PAUSE_MAX, TOAST_RESUME_MIN, pauseToasts, resumeToasts, useStore } from '../state/store';
import { HOLD_MS, HoldButton, copyWithFeedback, readPersistent, undoToast, usePersistentState } from '../ui';
import { tooltipText } from './tooltipText';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
const render = (el: ReactElement) => act(() => root.render(el));
const fire = (el: Element, type: string, init: Record<string, unknown> = {}) =>
  act(() => {
    const ev = new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, ...init });
    el.dispatchEvent(ev);
  });
const key = (el: Element, type: 'keydown' | 'keyup', k: string) =>
  act(() => {
    el.dispatchEvent(new KeyboardEvent(type, { key: k, bubbles: true, cancelable: true }));
  });
const pass = (ms: number) => act(() => vi.advanceTimersByTime(ms));

beforeEach(() => {
  vi.useFakeTimers();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  useStore.setState({ toasts: [] });
  localStorage.clear();
  sessionStorage.clear();
});

afterEach(() => {
  resumeToasts();
  act(() => root.unmount());
  host.remove();
  useMenu.setState({ menu: undefined });
  useDialog.setState({ current: undefined });
  useStore.setState({ toasts: [] });
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('HoldButton', () => {
  const button = () => host.querySelector('button')!;

  it('acts only once the pointer was held for its time, and shows that it fills', async () => {
    const onConfirm = vi.fn();
    await render(<HoldButton hint="Hold to close 7 tabs" onConfirm={onConfirm} danger />);
    await fire(button(), 'pointerdown');
    expect(button().dataset.holding).toBe('true');
    expect(button().style.getPropertyValue('--hold-ms')).toBe(`${HOLD_MS}ms`);
    await pass(HOLD_MS - 1);
    expect(onConfirm).not.toHaveBeenCalled();
    await pass(1);
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(button().dataset.holding).toBeUndefined();
    // The click that ends the press does nothing more.
    await fire(button(), 'pointerup');
    await fire(button(), 'click', { detail: 1 });
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(host.querySelector('.ui-hold-hint')).toBeNull();
  });

  it('does nothing when let go early, and says to hold', async () => {
    const onConfirm = vi.fn();
    await render(<HoldButton hint="Hold to close 7 tabs" onConfirm={onConfirm} />);
    await fire(button(), 'pointerdown');
    await pass(200);
    await fire(button(), 'pointerup');
    await fire(button(), 'click', { detail: 1 });
    await pass(HOLD_MS * 2);
    expect(onConfirm).not.toHaveBeenCalled();
    expect(host.querySelector('.ui-hold-hint')?.textContent).toBe('Hold to close 7 tabs');
    expect(tooltipText(button())).toBe('Hold to close 7 tabs');
    // The pointer leaving ends a hold too; the right button starts none.
    await fire(button(), 'pointerdown');
    await fire(button(), 'pointerout', { relatedTarget: document.body });
    await fire(button(), 'pointerdown', { button: 2 });
    await pass(HOLD_MS * 2);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('takes a held Space or Enter as a hold, a repeat starting nothing new', async () => {
    const onConfirm = vi.fn();
    await render(<HoldButton hint="h" ms={300} onConfirm={onConfirm} />);
    await key(button(), 'keydown', ' ');
    await pass(100);
    await key(button(), 'keyup', ' ');
    await pass(400);
    expect(onConfirm).not.toHaveBeenCalled();
    await key(button(), 'keydown', 'Enter');
    await pass(300);
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it('leaves a click that cannot be held to its fallback, and starts nothing while disabled', async () => {
    const onConfirm = vi.fn();
    const onFallback = vi.fn();
    await render(<HoldButton hint="h" onConfirm={onConfirm} onFallback={onFallback} />);
    await fire(button(), 'click', { detail: 0 });
    expect(onFallback).toHaveBeenCalledTimes(1);
    expect(onConfirm).not.toHaveBeenCalled();
    await render(<HoldButton hint="h" onConfirm={onConfirm} onFallback={onFallback} disabled />);
    await fire(button(), 'pointerdown');
    await pass(HOLD_MS * 2);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('says why it cannot act, stays focusable, and starts no hold by pointer, key or click', async () => {
    const onConfirm = vi.fn();
    const onFallback = vi.fn();
    await render(<HoldButton hint="Hold to end 3 agents" onConfirm={onConfirm} onFallback={onFallback} disabledReason="viewOnly" />);
    const b = button();
    expect(b.disabled).toBe(false);
    expect(b.getAttribute('aria-disabled')).toBe('true');
    expect(tooltipText(b)).toContain(t('ui.disabled.viewOnly'));
    await fire(b, 'pointerdown');
    expect(b.dataset.holding).toBeUndefined();
    await key(b, 'keydown', 'Enter');
    await pass(HOLD_MS * 2);
    await fire(b, 'click', { detail: 0 });
    expect(onConfirm).not.toHaveBeenCalled();
    expect(onFallback).not.toHaveBeenCalled();
    // A reason that comes while it is held ends the hold.
    await render(<HoldButton hint="h" onConfirm={onConfirm} />);
    await fire(button(), 'pointerdown');
    await pass(HOLD_MS / 2);
    await render(<HoldButton hint="h" onConfirm={onConfirm} disabledReason={{ text: 'Gone' }} />);
    await pass(HOLD_MS * 2);
    expect(onConfirm).not.toHaveBeenCalled();
    expect(button().dataset.holding).toBeUndefined();
  });
});

describe('a hold without motion', () => {
  // jsdom runs no animations: the stylesheets are read for the countdown
  // a reduced-motion hold shows (3, 2, 1) beside its fill's three steps.
  const fs = (
    globalThis as unknown as { process: { getBuiltinModule(m: 'fs'): { readFileSync(p: string, e: 'utf8'): string } } }
  ).process.getBuiltinModule('fs');
  it('counts down, on buttons and on menu items', () => {
    const ui = fs.readFileSync('src/ui/ui.css', 'utf8');
    expect(ui).toMatch(/@property --hold-left \{\s*syntax: '<integer>';/);
    for (const [file, sel] of [
      ['src/ui/ui.css', '.ui-hold[data-holding]::after'],
      ['src/styles/menu.css', '.context-item.hold[data-holding]::after'],
    ]) {
      const css = fs.readFileSync(file, 'utf8');
      // Under the motion setting's reduced value, not the system's query alone
      // (which would ignore a "Full" or "Reduced" chosen in settings).
      const reducedSel = `:root[data-motion='reduced'] ${sel}`;
      const rule = css.slice(css.indexOf(reducedSel), css.indexOf('}', css.indexOf(reducedSel)));
      expect(rule).toContain('content: counter(hold-left)');
      expect(rule).toContain('animation: ui-hold-count var(--hold-ms, 700ms) steps(3, jump-end) forwards');
    }
  });
});

describe('a menu item that acts when held', () => {
  const open = (run: () => void) =>
    act(() =>
      openMenu({ clientX: 5, clientY: 5, preventDefault() {}, stopPropagation() {} }, [
        { label: 'Rename', run: () => {} },
        { label: 'Close Other Tabs', danger: true, hold: 'Ends 3 terminals.', run },
      ]),
    );
  const item = () => [...document.querySelectorAll<HTMLElement>('.context-item')].find((e) => e.classList.contains('hold'))!;

  it('says what it ends, fills while held and runs when full', async () => {
    const run = vi.fn();
    await render(<ContextMenu />);
    await open(run);
    expect(item().textContent).toContain('Close Other Tabs');
    expect(item().textContent).toContain('Ends 3 terminals.');
    expect(item().textContent).toContain(t('menu.hold'));
    await fire(item(), 'pointerdown');
    expect(item().dataset.holding).toBe('true');
    await pass(HOLD_MS);
    expect(run).toHaveBeenCalledTimes(1);
    expect(useMenu.getState().menu).toBeUndefined();
  });

  it('stays open on a plain click and says to keep holding', async () => {
    const run = vi.fn();
    await render(<ContextMenu />);
    await open(run);
    await fire(item(), 'pointerdown');
    await pass(100);
    await fire(item(), 'pointerup');
    await fire(item(), 'click', { detail: 1 });
    await pass(HOLD_MS * 2);
    expect(run).not.toHaveBeenCalled();
    expect(useMenu.getState().menu).toBeDefined();
    expect(item().textContent).toContain(t('menu.holdMore'));
    expect(useDialog.getState().current).toBeUndefined();
  });

  it('asks from the keyboard, with what it ends and the keyboard on Cancel', async () => {
    const run = vi.fn();
    await render(<ContextMenu />);
    await open(run);
    const menu = document.querySelector('.context-menu')!;
    await key(menu, 'keydown', 'End');
    await key(menu, 'keydown', 'Enter');
    expect(run).not.toHaveBeenCalled();
    const req = useDialog.getState().current;
    expect(req).toMatchObject({ kind: 'confirm', title: 'Close Other Tabs', message: 'Ends 3 terminals.', danger: true });
    await act(async () => {
      if (req?.kind === 'confirm') req.resolve(true);
    });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('opens a menu that says there is nothing for a button with no items, and none for a right click', async () => {
    await render(<ContextMenu />);
    const at = { clientX: 1, clientY: 1, preventDefault() {}, stopPropagation() {} };
    await act(() => openMenu({ ...at, type: 'contextmenu' }, []));
    expect(useMenu.getState().menu).toBeUndefined();
    await act(() => openMenu({ ...at, type: 'click' }, []));
    const items = document.querySelectorAll('.context-item');
    expect(items).toHaveLength(1);
    expect(items[0].textContent).toBe(t('menu.empty'));
    expect(items[0].getAttribute('aria-disabled')).toBe('true');
  });
});

describe('undoToast and copyWithFeedback', () => {
  it('offers Undo, runs it once, and says when it failed', async () => {
    const undo = vi.fn();
    undoToast('Moved 2 items to Trash', undo, { ttl: 4000 });
    const toast = useStore.getState().toasts[0];
    expect(toast).toMatchObject({ msg: 'Moved 2 items to Trash', action: { label: t('ui.undo'), ttl: 4000 } });
    toast.action!.run();
    await act(async () => {});
    expect(undo).toHaveBeenCalledTimes(1);
    // It leaves when its time is over.
    await pass(4000);
    expect(useStore.getState().toasts).toEqual([]);

    undoToast('Renamed', () => Promise.reject(new Error('gone')));
    useStore.getState().toasts[0].action!.run();
    await act(async () => {});
    expect(useStore.getState().toasts.at(-1)).toMatchObject({ msg: t('ui.undoFailedWhy', { reason: 'gone' }), kind: 'error' });
  });

  it('says that it copied, and that it could not', async () => {
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    expect(await copyWithFeedback('/srv/app')).toBe(true);
    expect(writeText).toHaveBeenCalledWith('/srv/app');
    expect(useStore.getState().toasts.at(-1)).toMatchObject({ msg: t('ui.copied') });
    expect(useStore.getState().toasts.at(-1)?.kind).toBeUndefined();

    writeText.mockImplementationOnce(() => Promise.reject(new Error('denied')));
    expect(await copyWithFeedback('/srv/app')).toBe(false);
    expect(useStore.getState().toasts.at(-1)).toMatchObject({ msg: t('ui.copyFailed'), kind: 'error' });

    Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
    expect(await copyWithFeedback('x')).toBe(false);
    const n = useStore.getState().toasts.length;
    expect(await copyWithFeedback('')).toBe(false);
    expect(useStore.getState().toasts).toHaveLength(n);
  });
});

describe('usePersistentState', () => {
  function Fold({ scope, backing }: { scope?: string; backing?: 'local' | 'session' }) {
    const [open, setOpen] = usePersistentState('test.fold', true, { scope, backing });
    return createElement('button', { 'data-open': String(open), onClick: () => setOpen((v) => !v) });
  }
  const button = () => host.querySelector('button')!;

  it('keeps a value across mounts, one per scope', async () => {
    await render(<Fold scope="m1" />);
    expect(button().dataset.open).toBe('true');
    await fire(button(), 'click');
    expect(button().dataset.open).toBe('false');
    expect(readPersistent('test.fold', true, { scope: 'm1' })).toBe(false);
    // Another scope has its own value, and coming back finds the first.
    await render(<Fold scope="m2" />);
    expect(button().dataset.open).toBe('true');
    await render(<Fold scope="m1" />);
    expect(button().dataset.open).toBe('false');
    // A new mount reads what was stored.
    await act(() => root.unmount());
    root = createRoot(host);
    await render(<Fold scope="m1" />);
    expect(button().dataset.open).toBe('false');
  });

  it('keeps a session value in this window only, and falls back on what it cannot read', async () => {
    await render(<Fold backing="session" />);
    await fire(button(), 'click');
    expect(readPersistent('test.fold', true, { backing: 'session' })).toBe(false);
    expect(readPersistent('test.fold', true)).toBe(true);
    expect(Object.keys(localStorage)).toEqual([]);
    sessionStorage.setItem(Object.keys(sessionStorage)[0], '{not json');
    expect(readPersistent('test.fold', true, { backing: 'session' })).toBe(true);
  });
});

describe('toasts under the pointer', () => {
  it('stop their time while the pointer or the keyboard is on them, and have time left after', async () => {
    const hold = vi.fn();
    useStore.getState().toast('Tab closed.', { label: 'Undo', run: () => {}, ttl: 5000, hold });
    await render(<Notifications />);
    const list = document.querySelector('[data-toasts]')!;
    await pass(4500);
    // React's mouseenter comes from mouseover.
    await fire(list, 'mouseover');
    expect(hold).toHaveBeenLastCalledWith(true, 500);
    await pass(20_000);
    expect(useStore.getState().toasts).toHaveLength(1);
    await fire(list, 'mouseout', { relatedTarget: document.body });
    expect(hold).toHaveBeenLastCalledWith(false, TOAST_RESUME_MIN);
    await pass(TOAST_RESUME_MIN - 1);
    expect(useStore.getState().toasts).toHaveLength(1);
    await pass(1);
    expect(useStore.getState().toasts).toHaveLength(0);
  });

  it('run again by themselves after the longest pause, and when the last one is dismissed', async () => {
    useStore.getState().toast('a', undefined, 1000);
    pauseToasts();
    await pass(TOAST_PAUSE_MAX);
    await pass(TOAST_RESUME_MIN);
    expect(useStore.getState().toasts).toHaveLength(0);

    const hold = vi.fn();
    useStore.getState().toast('b', { label: 'Undo', run: () => {}, ttl: 5000, hold });
    pauseToasts();
    useStore.setState({ toasts: [] });
    // What waited with it waits no longer.
    expect(hold).toHaveBeenLastCalledWith(false, 5000);
    useStore.getState().toast('c', undefined, 1000);
    await pass(1000);
    expect(useStore.getState().toasts).toHaveLength(0);
  });
});
