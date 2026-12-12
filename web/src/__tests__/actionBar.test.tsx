// @vitest-environment jsdom
//
// The kit's toolbar (ui/ActionBar.tsx), always one line: as it narrows its
// fields shrink to their least width, then its text buttons become icon
// buttons, then the lowest priority moves into the "⋯" (the last of equals
// first), in the order drawn; widening brings them back in that order. A
// custom item stays mounted folded, its buttons the "⋯" menu's items. The
// arrows move between its controls, one Tab stop. Widths are measured once
// per change (a mocked ResizeObserver and rects).

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Copy, Filter, Plus, Trash2 } from 'lucide-react';

import '../i18n';
import { isItem, useMenu, type MenuItem } from '../contextMenu';
import { ActionBar, fitActions, openMenuAt, PINNED, type ActionBarItem, type Widths } from '../ui';
import { shownAs } from '../ui/folded';
import { t } from '../i18n';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** The widths the mocked layout gives: the bar's, a text button's by its
 * id, a custom item's by its id; an icon button is 24. */
const layout = { bar: 1000, text: {} as Record<string, number>, custom: {} as Record<string, number> };
let observers: ResizeObserverCallback[] = [];

function widthOf(el: Element): number {
  const h = el as HTMLElement;
  if (h.classList.contains('ui-action-bar')) return layout.bar;
  if (h.dataset.ghostIcon !== undefined) return 24;
  if (h.classList.contains('ui-action-field-ghost')) return h.dataset.ghostLeast ? 60 : 120;
  if (h.dataset.ghost) return layout.text[h.dataset.ghost] ?? 0;
  if (h.classList.contains('ui-action-custom')) return h.childElementCount ? (layout.custom[h.dataset.action!] ?? 0) : 0;
  if (h.classList.contains('ui-action-end')) return h.childElementCount ? 24 : 0;
  return 0;
}

describe('ActionBar', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    observers = [];
    layout.bar = 1000;
    layout.text = {};
    layout.custom = {};
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(private readonly cb: ResizeObserverCallback) {
          observers.push(cb);
        }
        observe() {}
        unobserve() {}
        disconnect() {
          observers = observers.filter((o) => o !== this.cb);
        }
      },
    );
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      const w = widthOf(this);
      return { width: w, height: 24, top: 0, left: 0, right: w, bottom: 24, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
    });
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    useMenu.setState({ menu: undefined });
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  /** The row narrows or widens: the observer sees it. */
  const resize = (bar: number) =>
    act(() => {
      layout.bar = bar;
      for (const cb of [...observers]) cb([], {} as ResizeObserver);
    });
  const render = (el: Parameters<Root['render']>[0]) => act(() => root.render(el));
  const bar = () => host.querySelector<HTMLElement>('.ui-action-bar')!;
  /** What shows, in order: a text button by its text, an icon button by
   * its name (icon: …), a field (field: …), the "⋯". */
  const shown = () =>
    [...bar().querySelectorAll<HTMLElement>(':scope > button, :scope > input, :scope > .ui-action-custom:not([data-folded]) button')].map(
      (el) =>
        el.tagName === 'INPUT'
          ? `field:${el.getAttribute('aria-label')}`
          : el.hasAttribute('data-action-more')
            ? '⋯'
            : el.classList.contains('ui-action-text')
              ? el.textContent
              : `icon:${el.getAttribute('aria-label')}`,
    );
  const menuLabels = () => (useMenu.getState().menu?.entries ?? []).map((e) => (isItem(e) ? e.label : e));

  const calls: string[] = [];
  const items = (): ActionBarItem[] => [
    { id: 'filter', kind: 'field', label: 'Filter', icon: Filter, priority: 5, value: '', onChange: () => {} },
    { id: 'add', kind: 'text', label: 'Add', icon: Plus, priority: 10, onPress: () => calls.push('add') },
    { id: 'copy', label: 'Copy', icon: Copy, priority: 1, onPress: () => calls.push('copy') },
    // A text button without an icon stays text until it folds.
    { id: 'refresh', kind: 'text', label: 'Refresh', priority: 1, onPress: () => calls.push('refresh') },
    { id: 'delete', label: 'Delete', icon: Trash2, priority: PINNED, danger: true, onPress: () => calls.push('delete') },
  ];

  it('shrinks fields, then turns text into icons, then folds the lowest priority into the "⋯", and brings them back in order', async () => {
    layout.text = { add: 50, refresh: 40 };
    calls.length = 0;
    await render(createElement(ActionBar, { label: 'Tools', items: items() }));
    // Full: 120 + 50 + 24 + 40 + 24 = 258.
    const full = ['field:Filter', 'Add', 'icon:Copy', 'Refresh', 'icon:Delete'];
    expect(shown()).toEqual(full);
    expect(bar().style.flexBasis).toBe('258px');
    // The field at its least width (60: 198 in all) makes it fit: nothing
    // else changes.
    await resize(200);
    expect(shown()).toEqual(full);
    // Then the text button with an icon becomes an icon (172).
    await resize(175);
    expect(shown()).toEqual(['field:Filter', 'icon:Add', 'icon:Copy', 'Refresh', 'icon:Delete']);
    // Then the lowest priority folds, the last of equals first, with the "⋯".
    await resize(160);
    expect(shown()).toEqual(['field:Filter', 'icon:Add', 'icon:Copy', 'icon:Delete', '⋯']);
    await resize(140);
    expect(shown()).toEqual(['field:Filter', 'icon:Add', 'icon:Delete', '⋯']);
    // The field's turn: an icon that opens it.
    await resize(110);
    expect(shown()).toEqual(['icon:Filter', 'icon:Add', 'icon:Delete', '⋯']);
    // The pinned stays whatever the width; the least width is the bar's min-width.
    await resize(10);
    expect(shown()).toEqual(['icon:Filter', 'icon:Delete', '⋯']);
    expect(bar().style.minWidth).toBe('72px');
    // The "⋯" lists what folded in the order drawn, and runs it.
    await act(async () => bar().querySelector<HTMLElement>('[data-action-more]')!.click());
    expect(menuLabels()).toEqual(['Add', 'Copy', 'Refresh']);
    await act(async () => (useMenu.getState().menu!.entries[1] as MenuItem).run!());
    expect(calls).toEqual(['copy']);
    // Widening brings them back in their order.
    await resize(160);
    expect(shown()).toEqual(['field:Filter', 'icon:Add', 'icon:Copy', 'icon:Delete', '⋯']);
    await resize(1000);
    expect(shown()).toEqual(full);
    expect(bar().querySelector('[data-action-more]')).toBeNull();
  });

  it('is one line whose height never changes: no wrapping, clipped to a control high', async () => {
    const fsModule = 'node:fs';
    const fs = (await import(/* @vite-ignore */ fsModule)) as { readFileSync(p: string, e: 'utf8'): string };
    const css = fs.readFileSync('src/ui/ui.css', 'utf8');
    const rule = (sel: string) => {
      const at = css.indexOf(`\n${sel} {`);
      expect(at).toBeGreaterThan(0);
      return css.slice(at, css.indexOf('}', at));
    };
    expect(rule('.ui-action-bar')).toContain('height: var(--ds-size-control)');
    expect(rule('.ui-action-bar')).toContain('overflow: hidden');
    expect(rule('.ui-action-bar')).toContain('white-space: nowrap');
    for (const sel of ['.ui-action-bar', '.ui-action-end', '.ui-panel-header-row', '.ui-panel-tabs', '.ui-panel-tablist']) {
      expect(rule(sel)).not.toMatch(/flex-wrap: *wrap/);
    }
  });

  it('keeps a custom item mounted while folded, its buttons the "⋯" menu’s items, and the "⋯" with the caller’s menu', async () => {
    layout.custom = { plugin: 48 };
    let mounts = 0;
    const pressed: string[] = [];
    function Plugin() {
      useState(() => mounts++);
      return createElement(
        'span',
        null,
        createElement('button', { 'aria-label': 'Preview', 'aria-pressed': true, onClick: () => pressed.push('preview') }),
        createElement('button', { 'aria-label': 'Dictate', onClick: () => pressed.push('dictate') }),
      );
    }
    const bar2: ActionBarItem[] = [
      { id: 'plugin', kind: 'custom', label: 'Plugin', render: () => createElement(Plugin) },
      { id: 'split', label: 'Split', icon: Copy, priority: 20, inMenu: true, onPress: () => {} },
    ];
    await render(createElement(ActionBar, { label: 'Pane', items: bar2, more: () => [{ label: 'Close Pane', run: () => {} }] }));
    // The caller's menu makes the "⋯" always shown.
    expect(shown()).toEqual(['icon:Preview', 'icon:Dictate', 'icon:Split', '⋯']);
    await resize(60);
    expect(shown()).toEqual(['icon:Split', '⋯']);
    const folded = bar().querySelector<HTMLElement>('[data-action="plugin"]')!;
    expect(folded.dataset.folded).toBe('true');
    expect(folded.getAttribute('aria-hidden')).toBe('true');
    expect(mounts).toBe(1);
    await act(async () => bar().querySelector<HTMLElement>('[data-action-more]')!.click());
    const entries = useMenu.getState().menu!.entries;
    expect(menuLabels()).toEqual(['Preview', 'Dictate', 'sep', 'Close Pane']);
    await act(async () => (entries[1] as MenuItem).run!());
    expect(pressed).toEqual(['dictate']);
    // A split that folds is left to the caller's menu, which has it.
    await resize(20);
    expect(shown()).toEqual(['⋯']);
    await act(async () => bar().querySelector<HTMLElement>('[data-action-more]')!.click());
    expect(menuLabels()).toEqual(['Preview', 'Dictate', 'sep', 'Close Pane']);
    expect(mounts).toBe(1);
  });

  it('stands a folded item’s buttons in at its "⋯", where what they open at themselves opens', async () => {
    layout.custom = { plugin: 48 };
    const opened: MenuItem[] = [{ label: 'Inside', run: () => {} }];
    function Plugin() {
      return createElement('button', {
        'aria-label': 'Usage',
        onClick: (e: { currentTarget: Element }) => openMenuAt(e.currentTarget, opened),
      });
    }
    const list: ActionBarItem[] = [{ id: 'plugin', kind: 'custom', label: 'Plugin', render: () => createElement(Plugin) }];
    await render(createElement(ActionBar, { label: 'Status', items: list }));
    const button = bar().querySelector<HTMLElement>('[aria-label="Usage"]')!;
    expect(shownAs(button)).toBe(button);
    await resize(10);
    const more = bar().querySelector<HTMLElement>('[data-action-more]')!;
    expect(shownAs(button)).toBe(more);
    // Chosen from the "⋯", its menu opens below the "⋯", not at the hidden item.
    vi.spyOn(more, 'getBoundingClientRect').mockReturnValue(DOMRect.fromRect({ x: 300, y: 10, width: 24, height: 24 }));
    await act(async () => more.click());
    await act(async () => (useMenu.getState().menu!.entries[0] as MenuItem).run!());
    expect(useMenu.getState().menu).toMatchObject({ x: 300, y: 10 + 24 + 2, entries: opened });
  });

  it('moves between its controls with the arrows, Home and End, and is one Tab stop', async () => {
    layout.text = { add: 50, refresh: 40 };
    await render(
      createElement('div', null, createElement('button', { id: 'before' }), createElement(ActionBar, { label: 'Tools', items: items() })),
    );
    const controls = () => [...bar().querySelectorAll<HTMLElement>(':scope > button, :scope > input')];
    const key = (k: string, o: KeyboardEventInit = {}) => {
      const ev = new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...o });
      act(() => void document.activeElement!.dispatchEvent(ev));
      return ev;
    };
    act(() => controls()[1].focus());
    expect(document.activeElement?.textContent).toBe('Add');
    expect(key('ArrowRight').defaultPrevented).toBe(true);
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Copy');
    key('End');
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Delete');
    key('ArrowRight');
    // Around the end.
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Filter');
    // A field keeps its arrows for its caret.
    expect(key('ArrowRight').defaultPrevented).toBe(false);
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Filter');
    act(() => controls()[2].focus());
    key('Home');
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Filter');
    // Tab leaves from the last control, so the browser goes on past the bar.
    act(() => controls()[1].focus());
    const tab = key('Tab');
    expect(tab.defaultPrevented).toBe(false);
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Delete');
    // Coming back from outside lands where the keyboard was.
    act(() => (document.getElementById('before') as HTMLElement).focus());
    act(() => controls()[0].focus());
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Delete');
  });

  it('says why a control cannot act, also in the "⋯"', async () => {
    const list: ActionBarItem[] = [{ id: 'push', label: 'Push', icon: Copy, disabledReason: 'offline', onPress: () => {} }];
    await render(createElement(ActionBar, { label: 'Tools', items: list }));
    expect(bar().querySelector('[aria-label="Push"]')!.getAttribute('aria-disabled')).toBe('true');
    await resize(10);
    await act(async () => bar().querySelector<HTMLElement>('[data-action-more]')!.click());
    const item = useMenu.getState().menu!.entries[0] as MenuItem;
    expect(item).toMatchObject({ label: 'Push', disabled: true, disabledReason: 'offline' });
    expect(t('ui.more')).toBe(bar().querySelector('[data-action-more]')!.getAttribute('aria-label'));
  });

  it('tells assistive technology what a press opens other than a menu, and whether it is open', async () => {
    layout.text = { ports: 50 };
    const list = (open: boolean): ActionBarItem[] => [
      { id: 'ports', label: 'Ports', icon: Plus, popup: 'dialog', expanded: open, onPress: () => {} },
      { id: 'text', kind: 'text', label: 'Ports', popup: 'listbox', expanded: open, onPress: () => {} },
      { id: 'menu', label: 'Menu', icon: Copy, menu: () => [] },
      { id: 'plain', label: 'Plain', icon: Copy, onPress: () => {} },
    ];
    await render(createElement(ActionBar, { label: 'Tools', items: list(false) }));
    const of = (id: string) => bar().querySelector<HTMLElement>(`[data-action="${id}"]`)!;
    expect([of('ports').getAttribute('aria-haspopup'), of('ports').getAttribute('aria-expanded')]).toEqual(['dialog', 'false']);
    expect([of('text').getAttribute('aria-haspopup'), of('text').getAttribute('aria-expanded')]).toEqual(['listbox', 'false']);
    // A menu's button says so as before; a plain one says nothing.
    expect(of('menu').getAttribute('aria-haspopup')).toBe('menu');
    expect(of('plain').hasAttribute('aria-haspopup')).toBe(false);
    expect(of('plain').hasAttribute('aria-expanded')).toBe(false);
    await render(createElement(ActionBar, { label: 'Tools', items: list(true) }));
    expect(of('ports').getAttribute('aria-expanded')).toBe('true');
    expect(of('text').getAttribute('aria-expanded')).toBe('true');
  });

  it('decides what fits as a pure function of the widths', () => {
    const w: Widths = {
      avail: 0,
      full: new Map([
        ['add', 50],
        ['refresh', 40],
        ['filter', 120],
      ]),
      least: new Map([['filter', 60]]),
      icon: 24,
      end: 0,
      gap: 2,
    };
    const list = items();
    const at = (avail: number) => {
      const f = fitActions(list, { ...w, avail }, false);
      return { compact: f.compact, folded: [...f.folded], collapsed: [...f.collapsed], more: f.more };
    };
    // Full with gaps: 120 + 50 + 24 + 40 + 24 + 4 * 2 = 266.
    expect(fitActions(list, { ...w, avail: 266 }, false).full).toBe(266);
    expect(at(266)).toEqual({ compact: false, folded: [], collapsed: [], more: false });
    expect(at(210)).toEqual({ compact: false, folded: [], collapsed: [], more: false });
    expect(at(185)).toEqual({ compact: true, folded: [], collapsed: [], more: false });
    expect(at(170)).toEqual({ compact: true, folded: ['refresh'], collapsed: [], more: true });
    expect(at(0)).toEqual({ compact: true, folded: ['refresh', 'copy', 'add'], collapsed: ['filter'], more: true });
    // A field opened from its icon stays open.
    expect(fitActions(list, { ...w, avail: 0 }, false, 'filter').collapsed.size).toBe(0);
  });
});
