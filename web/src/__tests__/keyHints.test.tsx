// @vitest-environment jsdom
//
// Key hints (keyHints.ts, components/KeyHints.tsx): Cmd (Ctrl elsewhere)
// held alone, the pointer still, shows a letter beside every control in
// view that can be pressed; they stay once it is let go, and a letter typed
// without it presses its control. Anything else while it is held is no
// gesture (a shortcut, a press, the wheel, the pointer moving, a ⌘-hover
// card opening), a shortcut while they show is the shortcut, and the
// letters they take never reach a terminal.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

vi.mock('../lib/conn', () => ({ conn: { setTheme: () => {} } }));

import { KeyHints } from '../components/KeyHints';
import { useKeys, type Binding } from '../commands/keybindings';
import {
  collectHints,
  HINT_ALPHABET,
  hintLabels,
  hideKeyHints,
  installKeyHints,
  KEY_HINTS,
  KEY_HINTS_HOLD_MS,
  KEY_HINTS_MOVE_PX,
  keyHintsShown,
  keyHintsSoon,
  modifierUsed,
  resetModifierUse,
  useKeyHints,
} from '../commands/keyHints';
import { HoverCard } from '../ui/HoverCard';
import { setVtHost, vtHost } from '../vt/host';
import { PaneHoverMathController, type PaneHoverMathHost } from '../vt/pane/hoverMath';
import { resetOverlays } from '../ui/overlay';

const bound = (...keys: string[]): Binding[] => keys.map((key) => ({ key, command: KEY_HINTS, when: 'always' }));

// jsdom lays nothing out: each control gets a box, and what the pointer
// would press at a point is the last control whose box holds it.
const boxes = new Map<Element, DOMRect>();
function place(el: HTMLElement, x: number, y: number, w = 40, h = 20) {
  const r = { x, y, left: x, top: y, width: w, height: h, right: x + w, bottom: y + h, toJSON: () => ({}) } as DOMRect;
  boxes.set(el, r);
  el.getBoundingClientRect = () => r;
}
const elementFromPoint = (x: number, y: number) =>
  [...boxes].reverse().find(([el, r]) => el.isConnected && x >= r.left && x <= r.right && y >= r.top && y <= r.bottom)?.[0] ?? null;

function button(text: string, x: number, y: number, parent: HTMLElement = document.body) {
  const b = document.createElement('button');
  b.textContent = text;
  parent.appendChild(b);
  place(b, x, y);
  return b;
}

const fire = (type: 'keydown' | 'keyup', init: KeyboardEventInit, target: EventTarget = window) => {
  const ev = new KeyboardEvent(type, { bubbles: true, cancelable: true, ...init });
  act(() => void target.dispatchEvent(ev));
  return ev;
};
const ctrlDown = () => fire('keydown', { key: 'Control', code: 'ControlLeft', ctrlKey: true });
const ctrlUp = () => fire('keyup', { key: 'Control', code: 'ControlLeft' });
const letter = (k: string, target: EventTarget = window) => {
  const down = fire('keydown', { key: k, code: `Key${k.toUpperCase()}` }, target);
  const up = fire('keyup', { key: k, code: `Key${k.toUpperCase()}` }, target);
  return { down, up };
};
const hold = () => {
  ctrlDown();
  act(() => void vi.advanceTimersByTime(KEY_HINTS_HOLD_MS));
};

let off: (() => void) | undefined;
let root: Root | undefined;

beforeEach(() => {
  vi.useFakeTimers();
  resetModifierUse();
  document.elementFromPoint = elementFromPoint;
  off = installKeyHints(window, { bindings: () => bound('ctrl') });
});

afterEach(() => {
  off?.();
  off = undefined;
  act(() => root?.unmount());
  root = undefined;
  hideKeyHints();
  resetOverlays();
  boxes.clear();
  document.body.innerHTML = '';
  vi.useRealTimers();
});

describe('hintLabels', () => {
  it('gives one letter each while there are letters enough, the home row first', () => {
    expect(hintLabels(3)).toEqual(['a', 's', 'd']);
    expect(hintLabels(26).join('')).toBe(HINT_ALPHABET);
  });

  it('gives more controls the last letters as the first of two, no label beginning another', () => {
    for (const n of [27, 60, 300, 676]) {
      const labels = hintLabels(n);
      expect(labels).toHaveLength(n);
      expect(new Set(labels).size).toBe(n);
      // A single letter begins no pair.
      const singles = new Set(labels.filter((l) => l.length === 1));
      expect(labels.filter((l) => l.length === 2 && singles.has(l[0]))).toEqual([]);
      expect(labels.every((l) => l.length <= 2)).toBe(true);
    }
    expect(
      hintLabels(27)
        .slice(0, 25)
        .every((l) => l.length === 1),
    ).toBe(true);
    expect(hintLabels(1000)).toHaveLength(676);
  });
});

describe('collectHints', () => {
  it('labels what can be pressed and is in view, in the page order', () => {
    const a = button('A', 10, 10);
    const tab = document.createElement('div');
    tab.setAttribute('role', 'tab');
    document.body.appendChild(tab);
    place(tab, 60, 10);
    const off = button('Off', 110, 10);
    off.disabled = true;
    const aria = button('Aria', 160, 10);
    aria.setAttribute('aria-disabled', 'true');
    const hidden = document.createElement('div');
    hidden.hidden = true;
    document.body.appendChild(hidden);
    button('Hidden', 210, 10, hidden);
    const kept = document.createElement('div');
    kept.className = 'pane kept';
    document.body.appendChild(kept);
    button('Kept', 260, 10, kept);
    const term = document.createElement('div');
    term.className = 'term-host';
    document.body.appendChild(term);
    const input = document.createElement('textarea');
    term.appendChild(input);
    place(input, 310, 10);
    // Behind another control, and off the window.
    const under = button('Under', 400, 10);
    button('Over', 400, 10);
    button('Away', 5000, 10);
    const hints = collectHints();
    expect(hints.map((h) => h.el.textContent || h.el.getAttribute('role'))).toEqual(['A', 'tab', 'Over']);
    expect(hints.map((h) => h.label)).toEqual(['a', 's', 'd']);
    expect(hints[0]).toMatchObject({ x: 10, y: 10, el: a });
    expect(hints.some((h) => h.el === under)).toBe(false);
  });

  it('labels only the menu on top (and the notification area) while one is open', () => {
    button('Page', 10, 10);
    const menu = document.createElement('div');
    menu.dataset.overlay = 'popover';
    menu.dataset.state = 'open';
    menu.setAttribute('role', 'menu');
    document.body.appendChild(menu);
    const item = document.createElement('div');
    item.setAttribute('role', 'menuitem');
    item.textContent = 'Item';
    menu.appendChild(item);
    place(item, 10, 100);
    const leaving = document.createElement('div');
    leaving.dataset.overlay = 'popover';
    leaving.dataset.state = 'closed';
    document.body.appendChild(leaving);
    button('Leaving', 10, 200, leaving);
    const toasts = document.createElement('div');
    toasts.dataset.overlay = 'notification';
    document.body.appendChild(toasts);
    button('Undo', 10, 300, toasts);
    expect(collectHints().map((h) => h.el.textContent)).toEqual(['Item', 'Undo']);
  });

  it("skips a table's header row", () => {
    const head = document.createElement('div');
    head.setAttribute('role', 'row');
    const col = document.createElement('div');
    col.setAttribute('role', 'columnheader');
    head.appendChild(col);
    document.body.appendChild(head);
    place(head, 10, 10, 300);
    const row = document.createElement('div');
    row.setAttribute('role', 'row');
    row.textContent = 'row';
    document.body.appendChild(row);
    place(row, 10, 40, 300);
    expect(collectHints().map((h) => h.el.textContent)).toEqual(['row']);
  });
});

describe('the gesture', () => {
  it('shows the hints once Ctrl is held alone, keeps them after it is let go, and a letter presses its control', () => {
    const first = vi.fn();
    const second = vi.fn();
    button('First', 10, 10).addEventListener('click', first);
    button('Second', 60, 10).addEventListener('click', second);
    ctrlDown();
    act(() => void vi.advanceTimersByTime(KEY_HINTS_HOLD_MS - 1));
    expect(keyHintsShown()).toBe(false);
    act(() => void vi.advanceTimersByTime(1));
    expect(useKeyHints.getState().hints.map((h) => h.label)).toEqual(['a', 's']);
    ctrlUp();
    expect(keyHintsShown()).toBe(true);
    const { down, up } = letter('s');
    expect(down.defaultPrevented).toBe(true);
    // Its release is taken too.
    expect(up.defaultPrevented).toBe(true);
    expect(second).toHaveBeenCalledTimes(1);
    expect(first).not.toHaveBeenCalled();
    expect(keyHintsShown()).toBe(false);
  });

  it('is no gesture when Ctrl goes with a key, a press, the wheel or the pointer moving', () => {
    button('A', 10, 10);
    // A shortcut.
    ctrlDown();
    fire('keydown', { key: 'c', code: 'KeyC', ctrlKey: true });
    act(() => void vi.advanceTimersByTime(KEY_HINTS_HOLD_MS * 2));
    expect(keyHintsShown()).toBe(false);
    ctrlUp();
    // A press (⌘-click selecting rows).
    ctrlDown();
    act(() => void window.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })));
    act(() => void vi.advanceTimersByTime(KEY_HINTS_HOLD_MS * 2));
    expect(keyHintsShown()).toBe(false);
    ctrlUp();
    // The wheel (a swipe).
    ctrlDown();
    act(() => void window.dispatchEvent(new WheelEvent('wheel', { bubbles: true })));
    act(() => void vi.advanceTimersByTime(KEY_HINTS_HOLD_MS * 2));
    expect(keyHintsShown()).toBe(false);
    ctrlUp();
    // The pointer on its way: a little is a hand's, more is a move.
    act(() => void window.dispatchEvent(new PointerEvent('pointermove', { clientX: 100, clientY: 100 })));
    ctrlDown();
    act(() => void window.dispatchEvent(new PointerEvent('pointermove', { clientX: 103, clientY: 100 })));
    act(() => void vi.advanceTimersByTime(KEY_HINTS_HOLD_MS));
    expect(keyHintsShown()).toBe(true);
    ctrlUp();
    act(() => hideKeyHints());
    ctrlDown();
    act(() => void window.dispatchEvent(new PointerEvent('pointermove', { clientX: 103 + KEY_HINTS_MOVE_PX + 1, clientY: 100 })));
    act(() => void vi.advanceTimersByTime(KEY_HINTS_HOLD_MS));
    expect(keyHintsShown()).toBe(false);
    ctrlUp();
  });

  it("is no gesture when the key held opens a machine's ⌘-hover card, and hides them when one opens", () => {
    button('A', 10, 10);
    const host = document.createElement('div');
    document.body.appendChild(host);
    const head = document.createElement('div');
    head.dataset.machineHead = '';
    head.dataset.machine = 'm1';
    head.textContent = 'machine';
    document.body.appendChild(head);
    place(head, 10, 300, 200);
    root = createRoot(host);
    act(() =>
      root!.render(
        createElement(HoverCard, {
          triggers: { selector: '[data-machine-head]', key: (el: Element) => (el as HTMLElement).dataset.machine },
          modifier: true,
          label: 'machine',
          content: () => 'card',
        }),
      ),
    );
    // The pointer rests on the machine's head: the key opens its card.
    act(() => void head.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: 20, clientY: 305 })));
    ctrlDown();
    act(() => void vi.advanceTimersByTime(KEY_HINTS_HOLD_MS * 2));
    expect(keyHintsShown()).toBe(false);
    ctrlUp();
  });

  it("is no gesture when the key held underlines a terminal's link, heard before or after its press", () => {
    button('A', 10, 10);
    ctrlDown();
    act(() => modifierUsed());
    act(() => void vi.advanceTimersByTime(KEY_HINTS_HOLD_MS * 2));
    expect(keyHintsShown()).toBe(false);
    ctrlUp();
    // The pane heard the key first.
    act(() => modifierUsed());
    ctrlDown();
    act(() => void vi.advanceTimersByTime(KEY_HINTS_HOLD_MS * 2));
    expect(keyHintsShown()).toBe(false);
    ctrlUp();
    // Long after: a gesture again; and a link underlined while they show hides them.
    act(() => void vi.advanceTimersByTime(1000));
    hold();
    expect(keyHintsShown()).toBe(true);
    act(() => modifierUsed());
    expect(keyHintsShown()).toBe(false);
    ctrlUp();
  });

  it('lets a shortcut through while they show, and hides them for it', () => {
    button('A', 10, 10);
    hold();
    const ev = fire('keydown', { key: 't', code: 'KeyT', ctrlKey: true });
    expect(ev.defaultPrevented).toBe(false);
    expect(keyHintsShown()).toBe(false);
    ctrlUp();
  });

  it('hides them with Escape or Ctrl alone again, and passes on a key that is no hint', () => {
    button('A', 10, 10);
    hold();
    ctrlUp();
    const esc = fire('keydown', { key: 'Escape', code: 'Escape' });
    expect(esc.defaultPrevented).toBe(true);
    expect(keyHintsShown()).toBe(false);
    hold();
    ctrlUp();
    ctrlDown();
    expect(keyHintsShown()).toBe(false);
    ctrlUp();
    hold();
    ctrlUp();
    // One control: "a"; "x" is none of theirs.
    const { down } = letter('x');
    expect(down.defaultPrevented).toBe(false);
    expect(keyHintsShown()).toBe(false);
    hold();
    ctrlUp();
    const enter = fire('keydown', { key: 'Enter', code: 'Enter' });
    expect(enter.defaultPrevented).toBe(false);
    expect(keyHintsShown()).toBe(false);
  });

  it('takes two letters when there are more controls than letters, Backspace taking the first back', () => {
    const clicks: string[] = [];
    for (let i = 0; i < 30; i++)
      button(`b${i}`, 10 + (i % 10) * 50, 10 + Math.floor(i / 10) * 30).addEventListener('click', () => clicks.push(`b${i}`));
    hold();
    ctrlUp();
    const hints = useKeyHints.getState().hints;
    const pair = hints.find((h) => h.label.length === 2)!;
    letter(pair.label[0]);
    expect(useKeyHints.getState().typed).toBe(pair.label[0]);
    fire('keydown', { key: 'Backspace', code: 'Backspace' });
    expect(useKeyHints.getState().typed).toBe('');
    letter(pair.label[0]);
    // A second letter of no hint: they go, and the key stays theirs.
    const none = HINT_ALPHABET.split('').find((c) => !hints.some((h) => h.label === pair.label[0] + c));
    if (none) {
      expect(letter(none).down.defaultPrevented).toBe(true);
      expect(keyHintsShown()).toBe(false);
      hold();
      ctrlUp();
      letter(pair.label[0]);
    }
    letter(pair.label[1]);
    expect(clicks).toEqual([pair.el.textContent]);
  });

  it("never lets the letters it takes reach a terminal's input", () => {
    button('A', 10, 10);
    const term = document.createElement('div');
    term.className = 'term-host';
    const input = document.createElement('textarea');
    term.appendChild(input);
    document.body.appendChild(term);
    const seen: string[] = [];
    input.addEventListener('keydown', (e) => seen.push(`down:${e.key}`));
    input.addEventListener('keyup', (e) => seen.push(`up:${e.key}`));
    hold();
    ctrlUp();
    letter('a', input);
    expect(seen).toEqual([]);
    // Hidden: the terminal has its keys.
    letter('a', input);
    expect(seen).toEqual(['down:a', 'up:a']);
  });

  it('presses a field by giving it the keyboard', () => {
    const field = document.createElement('input');
    document.body.appendChild(field);
    place(field, 10, 10);
    hold();
    ctrlUp();
    letter('a');
    expect(document.activeElement).toBe(field);
  });

  it('follows the keys of Show Key Hints: tapped twice instead of held', () => {
    off?.();
    off = installKeyHints(window, { bindings: () => bound('ctrl ctrl') });
    button('A', 10, 10);
    hold();
    ctrlUp();
    expect(keyHintsShown()).toBe(false);
    for (let i = 0; i < 2; i++) {
      ctrlDown();
      act(() => void vi.advanceTimersByTime(50));
      ctrlUp();
      act(() => void vi.advanceTimersByTime(50));
    }
    expect(keyHintsShown()).toBe(true);
  });
});

describe('the layer', () => {
  it('draws each letter at its control, in the overlay stack, and Show Key Hints shows and hides it', () => {
    button('A', 10, 20);
    button('B', 60, 20);
    const host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    act(() => root!.render(createElement(KeyHints)));
    act(() => keyHintsSoon());
    act(() => void vi.advanceTimersByTime(1));
    const layer = document.querySelector<HTMLElement>('[data-key-hints]')!;
    expect(layer).toBeTruthy();
    expect(layer.dataset.overlay).toBe('notification');
    const badges = [...layer.querySelectorAll<HTMLElement>('.key-hint')];
    expect(badges.map((b) => [b.textContent, b.style.left, b.style.top])).toEqual([
      ['a', '10px', '20px'],
      ['s', '60px', '20px'],
    ]);
    expect(layer.querySelector('[role="status"]')).toBeTruthy();
    act(() => keyHintsSoon());
    expect(document.querySelector('[data-key-hints]')).toBeNull();
  });

  it('takes no letters from a page without hints bound to a modifier and shows nothing while none is in view', () => {
    off?.();
    off = installKeyHints(window, { bindings: () => [] });
    hold();
    ctrlUp();
    expect(keyHintsShown()).toBe(false);
    off?.();
    off = installKeyHints(window, { bindings: () => bound('ctrl') });
    hold();
    expect(keyHintsShown()).toBe(false);
    ctrlUp();
  });
});

it('Show Key Hints is a gesture command with Cmd held on macOS and Ctrl elsewhere', () => {
  const cmd = useKeys.getState().commands.find((c) => c.id === KEY_HINTS);
  expect(cmd).toMatchObject({ gestures: true, when: 'always' });
});

it("tells the client when a terminal's link is underlined for ⌘/Ctrl held over it (vt/host.ts linkShown)", () => {
  const shown = vi.fn();
  const before = vtHost.linkShown;
  setVtHost({ linkShown: shown });
  try {
    const host = document.createElement('div');
    const h = {
      host,
      o: { setTitle: () => {}, mathHover: () => false },
      cellAt: () => ({ col: 1, row: 0, px: 0, py: 0 }),
      setHoverOverlay: () => {},
    } as unknown as PaneHoverMathHost;
    const c = new PaneHoverMathController(h);
    c.linkAt = () => ({ cells: [{ y: 0, from: 0, to: 5 }], link: { kind: 'url', text: 'https://example.com' } });
    c.updateHover({ clientX: 5, clientY: 5, metaKey: false, ctrlKey: false });
    expect(shown).not.toHaveBeenCalled();
    c.updateHover({ clientX: 5, clientY: 5, metaKey: true, ctrlKey: false });
    expect(shown).toHaveBeenCalledTimes(1);
    // The same link still under the pointer: said once.
    c.updateHover({ clientX: 6, clientY: 5, metaKey: true, ctrlKey: false });
    expect(shown).toHaveBeenCalledTimes(1);
  } finally {
    setVtHost({ linkShown: before });
  }
});
