// @vitest-environment jsdom
//
// The kit's dropdowns (ui/Dropdown.tsx, ui/Combobox.tsx, ui/options.ts)
// beyond what picker.test.ts has: the search shown from the start only in
// a long list (or one that creates), typing filtering either way, a letter
// typed on the closed button opening it on that letter, Space choosing,
// Escape through the overlay stack, groups, disabled options saying why,
// the wheel on a closed button, a touch screen's short list taking the
// keyboard itself, and a field's suggestions (Combobox).

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';

vi.mock('../lib/conn', () => ({ conn: { setTheme: () => {} } }));

import { Dropdown } from '../ui/Dropdown';
import { Combobox } from '../ui/Combobox';
import { SEARCH_AT, type DropdownItem } from '../ui/options';
import { openOverlays, resetOverlays } from '../ui/overlay';
import { t } from '../i18n';
import { tooltipText } from './tooltipText';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const few: DropdownItem[] = [
  { value: 'alpha', label: 'Alpha' },
  { value: 'beta', label: 'Beta' },
  { value: 'gamma', label: 'Gamma' },
];
const many: DropdownItem[] = Array.from({ length: SEARCH_AT + 1 }, (_, i) => ({ value: `v${i}`, label: `Value ${i}` }));

let host: HTMLDivElement;
let root: Root;
let changes: unknown[];

beforeEach(() => {
  changes = [];
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.innerHTML = '';
  resetOverlays();
});

const popup = () => document.body.querySelector<HTMLElement>('.picker');
const search = () => popup()!.querySelector<HTMLInputElement>('.picker-search')!;
const button = () => host.querySelector<HTMLButtonElement>('.picker-button')!;
const rows = () => [...document.body.querySelectorAll<HTMLElement>('.picker-row, .picker-group')].map((r) => r.textContent);
const active = () => document.body.querySelector<HTMLElement>('.picker-row.active')?.textContent;
const key = (k: string, target: Element = document.activeElement ?? document.body) =>
  act(async () => void target.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true })));
const type = (input: HTMLInputElement, text: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, text);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });

function One({
  items,
  initial,
  create,
  unbounded,
}: {
  items: DropdownItem[];
  initial?: string;
  create?: (q: string) => string | undefined;
  unbounded?: boolean;
}) {
  const [v, setV] = useState<string | undefined>(initial);
  return createElement(Dropdown<string>, {
    items,
    value: v,
    create,
    unbounded,
    'aria-label': 'Choice',
    onChange: (x: string) => {
      changes.push(x);
      setV(x);
    },
  });
}

describe('the search', () => {
  it('shows from the start only above SEARCH_AT options, and filters as one types either way', async () => {
    await act(async () => root.render(createElement(One, { items: few })));
    await act(async () => button().click());
    // Short: unseen, but it has the keyboard.
    expect(search().dataset.shown).toBe('false');
    expect(document.activeElement).toBe(search());
    await type(search(), 'ga');
    expect(search().dataset.shown).toBe('true');
    expect(rows()).toEqual(['Gamma']);
    expect([...popup()!.querySelectorAll('mark')].map((m) => m.textContent)).toEqual(['Ga']);
    await key('Escape');
    expect(popup()).toBeNull();

    await act(async () => root.render(createElement(One, { items: many })));
    await act(async () => button().click());
    expect(search().dataset.shown).toBe('true');
  });

  it('shows from the start in a list that creates what is typed', async () => {
    await act(async () => root.render(createElement(One, { items: few, create: (q: string) => `Add ${q}` })));
    await act(async () => button().click());
    expect(search().dataset.shown).toBe('true');
  });

  it('shows from the start in a short list whose options have no bound', async () => {
    await act(async () => root.render(createElement(One, { items: few, unbounded: true })));
    await act(async () => button().click());
    expect(search().dataset.shown).toBe('true');
  });
});

describe('the keys', () => {
  it('open the list on a letter typed on its closed button, searching for it', async () => {
    await act(async () => root.render(createElement(One, { items: few, initial: 'alpha' })));
    button().focus();
    await key('b', button());
    expect(popup()).not.toBeNull();
    expect(button().getAttribute('aria-expanded')).toBe('true');
    expect(search().value).toBe('b');
    expect(rows()).toEqual(['Beta']);
    await key('Enter', search());
    expect(changes).toEqual(['beta']);
    expect(document.activeElement).toBe(button());
  });

  it('choose with Space while nothing is typed, and close on Escape through the stack', async () => {
    await act(async () => root.render(createElement(One, { items: few, initial: 'alpha' })));
    button().focus();
    await act(async () => button().click());
    expect(openOverlays('popover')).toBe(1);
    await key('ArrowDown');
    await key(' ');
    expect(changes).toEqual(['beta']);
    expect(popup()).toBeNull();
    await act(async () => button().click());
    await key('End');
    expect(active()).toBe('Gamma');
    await key('Home');
    expect(active()).toBe('Alpha');
    await key('Escape');
    expect(popup()).toBeNull();
    expect(openOverlays()).toBe(0);
    expect(document.activeElement).toBe(button());
    expect(changes).toEqual(['beta']);
  });
});

describe('options', () => {
  it('fall under their groups, and a disabled one says why on its second line, the keys passing it', async () => {
    const items: DropdownItem[] = [
      { value: 'a', label: 'A', group: 'One' },
      { value: 'b', label: 'B', group: 'One', disabledReason: 'offline' },
      { value: 'c', label: 'C', group: 'Two', icon: createElement('i', { 'data-icon': 'c' }), description: 'see' },
    ];
    await act(async () => root.render(createElement(One, { items, initial: 'a' })));
    await act(async () => button().click());
    expect(rows()).toEqual(['One', 'A', `B${t('ui.disabled.offline')}`, 'Two', 'Csee']);
    const b = document.body.querySelector<HTMLElement>('[data-value="b"]')!;
    expect(b.getAttribute('aria-disabled')).toBe('true');
    expect(b.querySelector('.picker-reason')?.textContent).toBe(t('ui.disabled.offline'));
    expect(document.body.querySelector('[data-value="c"] [data-icon="c"]')).not.toBeNull();
    await key('ArrowDown');
    expect(active()).toBe('Csee');
    await act(async () => b.click());
    expect(changes).toEqual([]);
    expect(popup()).not.toBeNull();
  });
});

describe('the wheel', () => {
  const wheel = (el: Element, deltaY: number) =>
    act(() => void el.dispatchEvent(new WheelEvent('wheel', { deltaY, deltaMode: 1, bubbles: true, cancelable: true })));

  it('steps a single choice while it is closed, never a multiple one', async () => {
    await act(async () => root.render(createElement(One, { items: few, initial: 'alpha' })));
    await wheel(button(), 3);
    expect(changes).toEqual(['beta']);
    expect(button().textContent).toBe('Beta');
    await act(async () =>
      root.render(createElement(Dropdown<string>, { items: few, multiple: true, value: [], onChange: (v: string[]) => changes.push(v) })),
    );
    await wheel(button(), 3);
    expect(changes).toEqual(['beta']);
  });

  it('leaves a choice a stray wheel must not make (wheel off), whose button says what it is and carries its data', async () => {
    await act(async () =>
      root.render(
        createElement(Dropdown<string>, {
          items: few,
          value: 'alpha',
          wheel: false,
          tooltip: 'What it chooses',
          'data-config': 'mode',
          onChange: (v: string) => changes.push(v),
        }),
      ),
    );
    await wheel(button(), 3);
    expect(changes).toEqual([]);
    expect(button().dataset.config).toBe('mode');
    expect(tooltipText(button())).toBe('What it chooses');
  });
});

describe('on a touch screen', () => {
  const matchMedia = window.matchMedia;
  beforeEach(() => {
    window.matchMedia = ((q: string) => ({
      matches: q === '(pointer: coarse)',
      media: q,
      addEventListener() {},
      removeEventListener() {},
    })) as never;
  });
  afterEach(() => {
    window.matchMedia = matchMedia;
  });

  it('a short list takes the keyboard itself, so no on-screen keyboard rises, and a letter starts the search', async () => {
    await act(async () => root.render(createElement(One, { items: few, initial: 'beta' })));
    await act(async () => button().click());
    const list = popup()!.querySelector<HTMLElement>('[role="listbox"]')!;
    expect(document.activeElement).toBe(list);
    expect(document.getElementById(list.getAttribute('aria-activedescendant')!)?.textContent).toBe('Beta');
    await key('g', list);
    expect(document.activeElement).toBe(search());
    expect(search().value).toBe('g');
    expect(rows()).toEqual(['Gamma']);
  });
});

describe('a field with suggestions (Combobox)', () => {
  function Field({ onPick, onEnter }: { onPick(v: string): void; onEnter(): void }) {
    const [v, setV] = useState('');
    const forgotten = useState<string[]>([]);
    const shown = few.filter((i) => i.label.toLowerCase().startsWith(v.toLowerCase()) && !forgotten[0].includes(i.value));
    return createElement(Combobox<string>, {
      value: v,
      onChange: setV,
      'aria-label': 'Field',
      caption: 'From here',
      items: shown.map((i) => ({
        ...i,
        action: { label: 'Forget', icon: () => null, onPress: () => forgotten[1]([...forgotten[0], i.value]) } as never,
      })),
      onPick: (x: string) => {
        onPick(x);
        setV(x);
      },
      tabPick: () => (v ? shown[0]?.value : undefined),
      onEnter,
    });
  }

  it('offers them under the field while it has the keyboard, which stays in it', async () => {
    const picked: string[] = [];
    const entered = vi.fn();
    await act(async () => root.render(createElement(Field, { onPick: (x: string) => picked.push(x), onEnter: entered })));
    const field = host.querySelector<HTMLInputElement>('input[role="combobox"]')!;
    expect(rows()).toEqual([]);
    await act(async () => field.focus());
    expect(field.getAttribute('aria-expanded')).toBe('true');
    expect(document.body.querySelector('.ui-combobox-list .picker-caption')?.textContent).toBe('From here');
    expect(rows()).toEqual(['Alpha', 'Beta', 'Gamma']);
    // Enter with none chosen is the field's own.
    await key('Enter', field);
    expect(entered).toHaveBeenCalledTimes(1);
    await key('ArrowUp', field);
    expect(document.getElementById(field.getAttribute('aria-activedescendant')!)?.textContent).toBe('Gamma');
    await key('Enter', field);
    expect(picked).toEqual(['gamma']);
    expect(document.activeElement).toBe(field);
    // Typed again: offered again; Tab takes the first that completes it.
    await type(field, 'b');
    expect(rows()).toEqual(['Beta']);
    await key('Tab', field);
    expect(picked).toEqual(['gamma', 'beta']);
    // A row's own button does not take the row.
    await type(field, '');
    const forget = document.body.querySelector<HTMLElement>('[data-value="alpha"] button')!;
    await act(async () => forget.click());
    expect(picked).toEqual(['gamma', 'beta']);
    expect(rows()).toEqual(['Beta', 'Gamma']);
    // Escape hides them (the stack's), the field keeping the keyboard.
    await key('Escape', field);
    expect(rows()).toEqual([]);
    expect(document.activeElement).toBe(field);
  });
});
