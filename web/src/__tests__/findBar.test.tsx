// @vitest-environment jsdom
//
// The kit's find bar (web/src/ui/FindBar.tsx): drawn while open and gone
// from the page when closed, the keyboard in its query as it opens and back
// in its pane as it closes; Escape closes it from anywhere in it; its
// toggles are small icon buttons with hints and states; it counts the
// matches ("3 of 12") and steps with Enter, Shift+Enter, F3 and the page's
// find keys (swapped in a terminal); its keys reach nothing around it (an
// editor's container listening there); its replace row replaces one or all.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, useState, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { FindBar, findCount, type FindBarProps } from '../ui';
import { resetOverlays } from '../ui/overlay';
import { t } from '../i18n';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  resetOverlays();
  vi.restoreAllMocks();
});

const render = (el: ReactElement) => act(() => root.render(el));
const $ = <T extends HTMLElement = HTMLElement>(sel: string) => document.querySelector<T>(sel);
const bar = () => $('.find-bar');
const query = () => $<HTMLInputElement>('.find-input:not([data-find-replace])')!;
function key(k: string, init: KeyboardEventInit = {}, el: Element = document.activeElement ?? document.body) {
  const e = new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...init });
  act(() => void el.dispatchEvent(e));
  return e;
}
function type(el: HTMLInputElement, text: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, text);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
const click = (el: Element) => act(() => void (el as HTMLElement).click());

type Calls = { next: number; previous: number; close: number; replace: number; replaceAll: number };

/** A pane (focusable, the bar's place) with a find bar that keeps its
 * state, counting the calls. */
function Pane({ calls, props = {}, replace = false }: { calls: Calls; props?: Partial<FindBarProps>; replace?: boolean }) {
  const [open, setOpen] = useState(true);
  const [q, setQ] = useState('');
  const [opts, setOpts] = useState({ c: false, w: false, r: false });
  const [rep, setRep] = useState({ value: '', open: false });
  return (
    <div data-pane="" tabIndex={-1}>
      <button type="button" data-open="" onClick={() => setOpen(true)}>
        open
      </button>
      <FindBar
        open={open}
        query={q}
        onQueryChange={setQ}
        total={q ? 12 : 0}
        selected={q ? 2 : undefined}
        focusSeq={1}
        onPrevious={() => calls.previous++}
        onNext={() => calls.next++}
        onClose={() => {
          calls.close++;
          setOpen(false);
        }}
        caseSensitive={opts.c}
        onToggleCaseSensitive={() => setOpts((o) => ({ ...o, c: !o.c }))}
        wholeWord={opts.w}
        onToggleWholeWord={() => setOpts((o) => ({ ...o, w: !o.w }))}
        regex={opts.r}
        onToggleRegex={() => setOpts((o) => ({ ...o, r: !o.r }))}
        replace={
          replace
            ? {
                value: rep.value,
                onChange: (value) => setRep((r) => ({ ...r, value })),
                onReplace: () => calls.replace++,
                onReplaceAll: () => calls.replaceAll++,
                open: rep.open,
                onOpenChange: (o) => setRep((r) => ({ ...r, open: o })),
              }
            : undefined
        }
        {...props}
      />
    </div>
  );
}

const fresh = (): Calls => ({ next: 0, previous: 0, close: 0, replace: 0, replaceAll: 0 });

describe('FindBar', () => {
  it('is drawn while open, with the keyboard in its query, and leaves the page when closed', () => {
    const calls = fresh();
    render(<Pane calls={calls} />);
    expect(bar()).not.toBeNull();
    expect(bar()!.getAttribute('role')).toBe('search');
    expect(bar()!.hasAttribute('data-float')).toBe(true);
    expect(document.activeElement).toBe(query());
    click($(`[aria-label="${t('find.close')}"]`)!);
    expect(calls.close).toBe(1);
    // Unmounted, not hidden: nothing of it stays (no shadow, no keys).
    expect(bar()).toBeNull();
    // The keyboard goes back to the pane it lay in.
    expect(document.activeElement).toBe($('[data-pane]'));
  });

  it('closes on Escape from its query and from its buttons', () => {
    const calls = fresh();
    render(<Pane calls={calls} />);
    const e = key('Escape');
    expect(e.defaultPrevented).toBe(true);
    expect(calls.close).toBe(1);
    expect(bar()).toBeNull();
    click($('[data-open]')!);
    const caseBtn = $(`[aria-label="${t('find.matchCase')}"]`)!;
    act(() => caseBtn.focus());
    key('Escape', {}, caseBtn);
    expect(calls.close).toBe(2);
    expect(bar()).toBeNull();
  });

  it('draws its toggles as small icon buttons with their states, and keeps the keyboard in the query', () => {
    render(<Pane calls={fresh()} />);
    const toggles = [t('find.matchCase'), t('find.wholeWord'), t('find.regex')].map((l) => $(`button[aria-label="${l}"]`)!);
    for (const b of toggles) {
      expect(b.classList.contains('ui-icon-button')).toBe(true);
      expect(b.getAttribute('data-size')).toBe('sm');
      expect(b.getAttribute('aria-pressed')).toBe('false');
      expect(b.hasAttribute('title')).toBe(false);
    }
    // Its own buttons are the bar's size.
    expect($('[data-find-step="next"]')!.getAttribute('data-size')).toBe('md');
    // A press on a toggle does not take the keyboard from the query.
    const down = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    act(() => void toggles[0]!.dispatchEvent(down));
    expect(down.defaultPrevented).toBe(true);
    click(toggles[0]!);
    expect(toggles[0]!.getAttribute('aria-pressed')).toBe('true');
    click(toggles[2]!);
    expect(toggles[2]!.getAttribute('aria-pressed')).toBe('true');
  });

  it('counts the matches, and steps with Enter, Shift+Enter and F3', () => {
    const calls = fresh();
    render(<Pane calls={calls} />);
    expect($('.find-count')!.textContent).toBe('');
    // No match yet: the steps say why they cannot act.
    expect($('[data-find-step="next"]')!.getAttribute('aria-disabled')).toBe('true');
    type(query(), 'needle');
    expect($('.find-count')!.textContent).toBe(t('find.count', { n: 3, total: 12 }));
    expect($('[data-find-step="next"]')!.hasAttribute('aria-disabled')).toBe(false);
    key('Enter');
    key('Enter', { shiftKey: true });
    key('F3');
    key('F3', { shiftKey: true });
    expect(calls).toMatchObject({ next: 2, previous: 2 });
    click($('[data-find-step="previous"]')!);
    expect(calls.previous).toBe(3);
    expect(findCount({ query: 'x', total: 0 })).toBe(t('find.none'));
    expect(findCount({ query: 'x', total: 4 })).toBe('4');
  });

  it('swaps Enter and Shift+Enter in a terminal, and takes the page keys it is given', () => {
    const calls = fresh();
    const keyCommand = (ev: KeyboardEvent) => (ev.metaKey && ev.key === 'g' ? (ev.shiftKey ? 'previous' : 'next') : undefined);
    render(<Pane calls={calls} props={{ enterIsPrevious: true, keyCommand }} />);
    type(query(), 'x');
    key('Enter');
    expect(calls).toMatchObject({ next: 0, previous: 1 });
    key('Enter', { shiftKey: true });
    expect(calls).toMatchObject({ next: 1, previous: 1 });
    // The page's Find Next steps as Enter does.
    const e = key('g', { metaKey: true });
    expect(e.defaultPrevented).toBe(true);
    expect(calls.previous).toBe(2);
  });

  it('keeps its keys from what it lies in (an editor container listening there)', () => {
    const heard: string[] = [];
    const listener = (e: KeyboardEvent) => heard.push(e.key);
    host.addEventListener('keydown', listener);
    try {
      render(<Pane calls={fresh()} />);
      key('a');
      key('f', { ctrlKey: true });
      key('Enter');
      expect(heard).toEqual([]);
    } finally {
      host.removeEventListener('keydown', listener);
    }
  });

  it('replaces from its second row: the toggle or the Replace key opens it, Enter replaces one, ⌘/Ctrl+Enter all', () => {
    const calls = fresh();
    render(<Pane calls={calls} replace />);
    const toggle = $('[data-find-replace-toggle]')!;
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect($('[data-find-replace]')).toBeNull();
    click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    const field = $<HTMLInputElement>('[data-find-replace]')!;
    expect(field.getAttribute('aria-label')).toBe(t('find.replacePlaceholder'));
    // Nothing to replace yet: Replace says why.
    expect($('[data-find-replace-one]')!.getAttribute('aria-disabled')).toBe('true');
    type(query(), 'a');
    act(() => field.focus());
    type(field, 'b');
    key('Enter');
    key('Enter', { ctrlKey: true });
    key('Enter', { metaKey: true });
    expect(calls).toMatchObject({ replace: 1, replaceAll: 2 });
    click($('[data-find-replace-all]')!);
    expect(calls.replaceAll).toBe(3);
    // Closed, the Replace key opens it again with the keyboard in it.
    click(toggle);
    expect($('[data-find-replace]')).toBeNull();
    act(() => query().focus());
    const mac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
    key(mac ? 'ƒ' : 'h', mac ? { metaKey: true, altKey: true, code: 'KeyF' } : { ctrlKey: true, code: 'KeyH' });
    expect(document.activeElement).toBe($('[data-find-replace]'));
  });
});
