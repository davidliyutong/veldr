// @vitest-environment jsdom
//
// The kit's Tooltip (web/src/ui/Tooltip.tsx): when it shows and hides (the
// pointer, the keyboard, touch), what it says (its text, a command's key, why
// its trigger cannot act), the props of a trigger that cannot act, the kit's
// controls that show their hints with it, and UiProvider giving React Aria
// the UI's language.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement as h, useRef, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { useLocale } from 'react-aria';

import { nativeViewsFor, resetNativeViews } from '../lib/nativeViews';
import { locale, setLocale, t } from '../i18n';
import {
  configureTooltips,
  ContentHints,
  ControlledTooltip,
  Dialog,
  disabledTriggerProps,
  ListRow,
  Segmented,
  Tooltip,
  TOOLTIP_TIMING,
  TooltipTargets,
  UiProvider,
  type TooltipProps,
} from '../ui';
import tokens from '../../../spec/tokens.json';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const EXIT = tokens.motion.exit;

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.useFakeTimers();
  // The fade the stylesheet would give (tokens.css), which the exit waits for.
  document.documentElement.style.setProperty('--ds-motion-exit', `${EXIT}ms`);
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  // Out of every tooltip's cooldown, so the next test starts cold.
  act(() => void vi.advanceTimersByTime(TOOLTIP_TIMING.cooldown + EXIT + 1));
  vi.useRealTimers();
  configureTooltips({ shortcut: () => '' });
  delete document.documentElement.dataset.motion;
  document.documentElement.style.removeProperty('--ds-motion-exit');
});

const render = (el: ReactElement) => act(() => root.render(el));
const q = (sel: string) => host.querySelector<HTMLElement>(sel)!;
const wait = (ms: number) => act(() => void vi.advanceTimersByTime(ms));
/** The tooltips on the page (in a portal on the body). */
const tips = () => [...document.querySelectorAll<HTMLElement>('[role=tooltip]')];
const tip = () => tips()[0];

function pointer(el: Element, type: string, init: PointerEventInit = {}) {
  act(() => {
    el.dispatchEvent(
      new PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 1, isPrimary: true, pointerType: 'mouse', ...init }),
    );
  });
}
/** The mouse comes onto el from outside the page's React tree. */
function enter(el: Element) {
  pointer(el, 'pointermove');
  pointer(el, 'pointerover', { relatedTarget: null });
}
/** The mouse goes from el to `to`. */
function move(el: Element, to: Element) {
  pointer(el, 'pointerout', { relatedTarget: to });
  pointer(to, 'pointerover', { relatedTarget: el });
  pointer(to, 'pointermove');
}
const leave = (el: Element) => move(el, document.body);
function key(el: Element, k: string) {
  const e = new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true });
  act(() => void el.dispatchEvent(e));
  return e;
}

/** A Tooltip around its trigger. */
const tt = (props: Omit<TooltipProps, 'children'>, trigger: ReactElement) => h(Tooltip, { ...props, children: trigger });
const button = (label: string, props: Record<string, unknown> = {}) => h('button', { type: 'button', 'data-b': label, ...props }, label);
const b = (label: string) => q(`[data-b="${label}"]`);

describe('Tooltip beside a native view', () => {
  afterEach(() => {
    resetNativeViews();
    vi.restoreAllMocks();
  });

  it('keeps the accessible description when no space fits and restores the hint when the view leaves', () => {
    render(tt({ content: 'Help' }, button('help')));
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
      const handle = coord.register('browser:chat', slot, { ready: true, place: vi.fn() });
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
    coord.register('browser:chat', slot, { ready: true, place });
    coord.flushNow();
    expect(place).toHaveBeenCalledWith({ x: 200, y: 50, width: 600, height: 500 });

    render(tt({ content: 'An app and its long address', placement: 'right' }, button('app')));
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

describe('Tooltip timing', () => {
  it('shows the first tooltip after the pointer rests for the delay, and hides it at once on leaving', () => {
    render(tt({ content: 'Save the file' }, button('save')));
    const trigger = b('save');
    expect(trigger.hasAttribute('title')).toBe(false);
    enter(trigger);
    wait(TOOLTIP_TIMING.delay - 1);
    expect(tip()).toBeUndefined();
    wait(1);
    expect(tip().textContent).toBe('Save the file');
    expect(trigger.getAttribute('aria-describedby')).toBe(tip().id);
    // Over the native views and above the content.
    expect(tip().hasAttribute('data-float')).toBe(true);
    expect(tip().style.zIndex).toBe('var(--ds-layer-tooltip)');

    leave(trigger);
    // Hidden at once: no longer describing the trigger, fading out.
    expect(trigger.hasAttribute('aria-describedby')).toBe(false);
    expect(tip().hasAttribute('data-exiting')).toBe(true);
    wait(EXIT);
    expect(tip()).toBeUndefined();
  });

  it('shows the next one at once within the cooldown, and waits again after it', () => {
    render(h('div', null, tt({ content: 'One' }, button('a')), tt({ content: 'Two' }, button('b'))));
    enter(b('a'));
    wait(TOOLTIP_TIMING.delay);
    expect(tip().textContent).toBe('One');

    // Along the toolbar: the next shows at once, without fading in, and the
    // first is gone.
    move(b('a'), b('b'));
    expect(tips().map((x) => x.textContent)).toEqual(['Two']);
    expect(tip().hasAttribute('data-instant')).toBe(true);

    leave(b('b'));
    wait(TOOLTIP_TIMING.cooldown - 1);
    enter(b('a'));
    expect(tips().map((x) => x.textContent)).toEqual(['One']);

    leave(b('a'));
    wait(TOOLTIP_TIMING.cooldown);
    enter(b('b'));
    expect(tip()).toBeUndefined();
    wait(TOOLTIP_TIMING.delay);
    expect(tip().textContent).toBe('Two');
  });

  it('neither restarts nor hides while the pointer moves within the trigger', () => {
    render(tt({ content: 'Run' }, h('button', { type: 'button', 'data-b': 'run' }, h('span', { 'data-part': '' }, 'icon'), 'Run')));
    const trigger = b('run');
    const part = q('[data-part]');
    enter(trigger);
    wait(300);
    move(trigger, part);
    pointer(part, 'pointermove');
    wait(TOOLTIP_TIMING.delay - 300);
    expect(tip().textContent).toBe('Run');
    move(part, trigger);
    move(trigger, part);
    expect(tips()).toHaveLength(1);
    expect(tip().hasAttribute('data-exiting')).toBe(false);
  });

  it('shows at once on keyboard focus, not on a pointer focus', () => {
    render(h('div', null, tt({ content: 'Keyboard' }, button('k')), h('input', { 'aria-label': 'field' })));
    key(document.body, 'Tab');
    act(() => b('k').focus());
    expect(tip().textContent).toBe('Keyboard');
    act(() => q('input').focus());
    wait(EXIT);
    expect(tip()).toBeUndefined();

    pointer(b('k'), 'pointerdown');
    act(() => b('k').focus());
    expect(tip()).toBeUndefined();
  });

  it('hides on Escape without taking the key from whoever has the keyboard', () => {
    render(h('div', null, tt({ content: 'Hint' }, button('h')), h('textarea', { 'aria-label': 'terminal' })));
    const field = q('textarea');
    act(() => field.focus());
    let heard = 0;
    field.addEventListener('keydown', () => heard++);
    enter(b('h'));
    wait(TOOLTIP_TIMING.delay);
    expect(tip()).toBeDefined();
    const esc = key(field, 'Escape');
    expect(tip().hasAttribute('data-exiting')).toBe(true);
    expect(heard).toBe(1);
    expect(esc.defaultPrevented).toBe(false);
  });

  it('hides when the trigger is pressed, which still acts', () => {
    const clicks = vi.fn();
    const downs = vi.fn();
    render(tt({ content: 'Press' }, button('p', { onClick: clicks, onPointerDown: downs })));
    enter(b('p'));
    wait(TOOLTIP_TIMING.delay);
    expect(tip()).toBeDefined();
    pointer(b('p'), 'pointerdown');
    act(() => b('p').click());
    expect(tip().hasAttribute('data-exiting')).toBe(true);
    expect(downs).toHaveBeenCalledTimes(1);
    expect(clicks).toHaveBeenCalledTimes(1);
  });

  it('is gone at once with reduced motion', () => {
    document.documentElement.dataset.motion = 'reduced';
    render(tt({ content: 'Still' }, button('s')));
    enter(b('s'));
    wait(TOOLTIP_TIMING.delay);
    expect(tip()).toBeDefined();
    leave(b('s'));
    expect(tip()).toBeUndefined();
  });
});

describe('Tooltip on touch screens', () => {
  const touch = (el: Element, type: string, init: PointerEventInit = {}) => pointer(el, type, { pointerType: 'touch', ...init });

  it('shows on a long press, drops the click that follows, and hides on a tap elsewhere', () => {
    const clicks = vi.fn();
    render(tt({ content: 'Long' }, button('l', { onClick: clicks })));
    touch(b('l'), 'pointerdown');
    wait(TOOLTIP_TIMING.longPress - 1);
    expect(tip()).toBeUndefined();
    wait(1);
    expect(tip().textContent).toBe('Long');
    touch(b('l'), 'pointerup');
    act(() => b('l').click());
    expect(clicks).not.toHaveBeenCalled();
    touch(document.body, 'pointerdown');
    expect(tip().hasAttribute('data-exiting')).toBe(true);
  });

  it('still presses the trigger on a tap, and a touch that moves is no long press', () => {
    const clicks = vi.fn();
    render(tt({ content: 'Tap' }, button('t', { onClick: clicks })));
    touch(b('t'), 'pointerdown');
    wait(100);
    touch(b('t'), 'pointerup');
    act(() => b('t').click());
    expect(clicks).toHaveBeenCalledTimes(1);
    wait(TOOLTIP_TIMING.longPress);
    expect(tip()).toBeUndefined();

    touch(b('t'), 'pointerdown', { clientX: 0, clientY: 0 });
    touch(b('t'), 'pointermove', { clientX: 30, clientY: 0 });
    wait(TOOLTIP_TIMING.longPress);
    expect(tip()).toBeUndefined();
  });

  it('is not shown by the hover a touch emulates', () => {
    render(tt({ content: 'No hover' }, button('n')));
    pointer(b('n'), 'pointerover', { pointerType: 'touch', relatedTarget: null });
    wait(TOOLTIP_TIMING.delay);
    expect(tip()).toBeUndefined();
  });
});

describe('TooltipTargets', () => {
  /** Cells of a place, the even ones cut (they say their text), the odd ones not (they say nothing). */
  function Cells({ texts }: { texts: string[] }) {
    const ref = useRef<HTMLDivElement>(null);
    return h(
      'div',
      { ref, 'data-place': '' },
      ...texts.map((text, i) => h('div', { key: i, className: 'cell', 'data-cut': i % 2 ? undefined : '' }, h('span', null, text))),
      h(TooltipTargets, {
        container: ref,
        selector: '.cell',
        content: (el: HTMLElement) => (el.dataset.cut === undefined ? undefined : el.textContent),
      }),
    );
  }
  const cells = () => [...host.querySelectorAll<HTMLElement>('.cell')];

  it('shows the hint of the element the pointer rests on as a Tooltip would, one at a time, and none for one without', () => {
    render(h(Cells, { texts: ['alpha', 'beta', 'gamma'] }));
    enter(cells()[0].firstElementChild!);
    wait(TOOLTIP_TIMING.delay - 1);
    expect(tips()).toHaveLength(0);
    wait(1);
    expect(tips().map((t) => t.textContent)).toEqual(['alpha']);
    // Moving within the cell changes nothing; to the next cut one, at once.
    move(cells()[0].firstElementChild!, cells()[0]);
    expect(tips().map((t) => t.textContent)).toEqual(['alpha']);
    move(cells()[0], cells()[2]);
    expect(tips().map((t) => t.textContent)).toEqual(['gamma']);
    // One that fits says nothing (and the next, within the cooldown, shows
    // at once); leaving the place hides it.
    move(cells()[2], cells()[1]);
    wait(EXIT);
    expect(tips()).toHaveLength(0);
    move(cells()[1], cells()[0]);
    expect(tips().map((t) => t.textContent)).toEqual(['alpha']);
    leave(cells()[0]);
    wait(EXIT);
    expect(tips()).toHaveLength(0);
  });

  it('shows on a long press of a touch, and not for the hover a touch emulates', () => {
    render(h(Cells, { texts: ['alpha', 'beta'] }));
    pointer(cells()[0], 'pointerover', { pointerType: 'touch' });
    wait(TOOLTIP_TIMING.delay);
    expect(tips()).toHaveLength(0);
    pointer(cells()[0], 'pointerdown', { pointerType: 'touch', clientX: 5, clientY: 5 });
    wait(TOOLTIP_TIMING.longPress);
    expect(tips().map((t) => t.textContent)).toEqual(['alpha']);
    // A tap elsewhere hides it; a touch that moves is no long press.
    pointer(document.body, 'pointerdown', { pointerType: 'touch' });
    wait(EXIT);
    expect(tips()).toHaveLength(0);
    pointer(cells()[0], 'pointerdown', { pointerType: 'touch', clientX: 5, clientY: 5 });
    pointer(cells()[0], 'pointermove', { pointerType: 'touch', clientX: 40, clientY: 5 });
    wait(TOOLTIP_TIMING.longPress);
    expect(tips()).toHaveLength(0);
  });
});

describe('ContentHints', () => {
  /** A record of content: links with their hint, one inside a nested record. */
  function Record({ nested }: { nested?: boolean }) {
    const ref = useRef<HTMLDivElement>(null);
    const inner = useRef<HTMLDivElement>(null);
    const innerRecord =
      nested &&
      h(ContentHints, {
        container: inner,
        children: h('div', { ref: inner }, h('a', { href: '#', 'data-tip': 'inner', 'data-l': 'in' }, 'In')),
      });
    return h(ContentHints, {
      container: ref,
      children: h(
        'div',
        { ref },
        h('a', { href: '#', 'data-tip': 'https://a.example', 'data-l': 'a' }, 'A'),
        h('span', { 'data-tip': 'Cut only', 'data-tip-cut': '', 'data-l': 'cut' }, 'fits'),
        h('a', { href: '#', 'data-l': 'none' }, 'None'),
        innerRecord,
      ),
    });
  }
  const l = (name: string) => q(`[data-l="${name}"]`);

  it('shows an element’s data-tip on the pointer’s rest, none for one without, and never on a long press', () => {
    render(h(Record));
    enter(l('a'));
    wait(TOOLTIP_TIMING.delay);
    expect(tips().map((x) => x.textContent)).toEqual(['https://a.example']);
    expect(l('a').getAttribute('aria-describedby')).toBe(tip().id);
    move(l('a'), l('none'));
    wait(EXIT);
    expect(tips()).toHaveLength(0);
    expect(l('a').hasAttribute('aria-describedby')).toBe(false);
    // A long press in content selects text or opens the element's menu.
    pointer(l('a'), 'pointerdown', { pointerType: 'touch', clientX: 5, clientY: 5 });
    wait(TOOLTIP_TIMING.longPress + TOOLTIP_TIMING.delay);
    expect(tips()).toHaveLength(0);
  });

  it('shows a data-tip-cut hint only while the element is cut', () => {
    render(h(Record));
    enter(l('cut'));
    wait(TOOLTIP_TIMING.delay);
    expect(tips()).toHaveLength(0);
    leave(l('cut'));
    Object.defineProperty(l('cut'), 'scrollHeight', { configurable: true, value: 40 });
    Object.defineProperty(l('cut'), 'clientHeight', { configurable: true, value: 20 });
    wait(TOOLTIP_TIMING.cooldown + 1);
    enter(l('cut'));
    wait(TOOLTIP_TIMING.delay);
    expect(tips().map((x) => x.textContent)).toEqual(['Cut only']);
  });

  it('shows the hint of an element the keyboard comes to at once, as a Tooltip’s trigger', () => {
    render(h(Record));
    act(() => l('a').focus());
    expect(tips().map((x) => x.textContent)).toEqual(['https://a.example']);
    expect(l('a').getAttribute('aria-describedby')).toBe(tip().id);
    act(() => l('a').blur());
    wait(EXIT);
    expect(tips()).toHaveLength(0);
  });

  it('leaves a record inside another to the outer one’s listener', () => {
    render(h(Record, { nested: true }));
    enter(l('in'));
    wait(TOOLTIP_TIMING.delay);
    expect(tips().map((x) => x.textContent)).toEqual(['inner']);
  });
});

describe('Tooltip layer', () => {
  it('is drawn in the tooltip layer, and above the dialog its trigger is in', () => {
    render(
      h(
        'div',
        null,
        tt({ content: 'Outside' }, button('out')),
        h(Dialog, { title: 'Ask', onCancel: () => {}, children: tt({ content: 'Inside' }, button('in')) }),
      ),
    );
    enter(b('out'));
    wait(TOOLTIP_TIMING.delay);
    expect(tip().style.zIndex).toBe('var(--ds-layer-tooltip)');
    leave(b('out'));
    const inside = document.querySelector<HTMLElement>('[data-b="in"]')!;
    enter(inside);
    // Within the cooldown: at once.
    expect(tip().textContent).toBe('Inside');
    // Drawn in the dialog's layer, after the dialog itself.
    expect(tip().style.zIndex).toBe('calc(var(--ds-layer-dialog) + 1)');
  });
});

describe('Tooltip content', () => {
  const show = (el: Element) => {
    enter(el);
    wait(TOOLTIP_TIMING.delay);
  };

  it("shows a command's key through the page's resolver, or a literal key", () => {
    configureTooltips({ shortcut: (command) => (command === 'tab.close' ? '⌘W' : '') });
    render(
      h(
        'div',
        null,
        tt({ content: 'Close', command: 'tab.close' }, button('c')),
        tt({ content: 'Find', shortcut: '⌘F' }, button('f')),
        tt({ content: 'Unbound', command: 'nothing' }, button('u')),
      ),
    );
    show(b('c'));
    expect(tip().querySelector('.ui-tooltip-label')!.textContent).toBe('Close');
    expect(tip().querySelector('.ui-tooltip-key')!.textContent).toBe('⌘W');
    leave(b('c'));
    wait(TOOLTIP_TIMING.cooldown + EXIT);
    show(b('f'));
    expect(tip().querySelector('.ui-tooltip-key')!.textContent).toBe('⌘F');
    leave(b('f'));
    wait(TOOLTIP_TIMING.cooldown + EXIT);
    show(b('u'));
    expect(tip().querySelector('.ui-tooltip-key')).toBeNull();
  });

  it('says why its trigger cannot act, below the label or alone', () => {
    render(
      h(
        'div',
        null,
        tt({ content: 'Push', disabledReason: 'offline' }, button('push')),
        tt({ disabledReason: { text: 'Pick a branch first.' } }, button('merge')),
      ),
    );
    show(b('push'));
    expect(tip().querySelector('.ui-tooltip-label')!.textContent).toBe('Push');
    expect(tip().querySelector('.ui-tooltip-reason')!.textContent).toBe(t('ui.disabled.offline'));
    leave(b('push'));
    wait(TOOLTIP_TIMING.cooldown + EXIT);
    show(b('merge'));
    expect(tip().querySelector('.ui-tooltip-label')!.textContent).toBe('Pick a branch first.');
    expect(tip().querySelector('.ui-tooltip-reason')).toBeNull();
  });

  it('keeps the trigger as it is without anything to show', () => {
    render(tt({ content: '' }, button('plain', { 'aria-describedby': 'own' })));
    show(b('plain'));
    expect(tip()).toBeUndefined();
    expect(b('plain').getAttribute('aria-describedby')).toBe('own');
  });

  it("keeps the trigger's ref and its own description beside the tooltip's", () => {
    let seen: HTMLButtonElement | null = null;
    function Probe() {
      const ref = useRef<HTMLButtonElement>(null);
      return tt(
        { content: 'Described' },
        h('button', {
          type: 'button',
          'data-b': 'd',
          'aria-describedby': 'own',
          ref: (el: HTMLButtonElement | null) => {
            ref.current = el;
            seen = el;
          },
        }),
      );
    }
    render(h(Probe));
    expect(seen).toBe(b('d'));
    show(b('d'));
    expect(b('d').getAttribute('aria-describedby')).toBe(`own ${tip().id}`);
  });
});

describe('a trigger that cannot act', () => {
  it('stays hoverable and says why, while its clicks and keys do nothing', () => {
    const clicks = vi.fn();
    const outer = vi.fn();
    const keys = vi.fn();
    render(
      h(
        'div',
        { onClick: outer, onKeyDown: keys },
        tt(
          { content: 'Commit', disabledReason: 'uncommitted' },
          button('commit', { onClick: clicks, ...disabledTriggerProps('uncommitted') }),
        ),
      ),
    );
    const trigger = b('commit');
    expect(trigger.getAttribute('aria-disabled')).toBe('true');
    expect(trigger.hasAttribute('disabled')).toBe(false);
    act(() => trigger.click());
    const enter_ = key(trigger, 'Enter');
    key(trigger, ' ');
    expect(clicks).not.toHaveBeenCalled();
    expect(outer).not.toHaveBeenCalled();
    expect(keys).not.toHaveBeenCalled();
    expect(enter_.defaultPrevented).toBe(true);
    // Other keys go on.
    key(trigger, 'a');
    expect(keys).toHaveBeenCalledTimes(1);

    enter(trigger);
    wait(TOOLTIP_TIMING.delay);
    expect(tip().querySelector('.ui-tooltip-reason')!.textContent).toBe(t('ui.disabled.uncommitted'));
  });

  it('gets nothing while it can act', () => {
    expect(disabledTriggerProps(undefined)).toEqual({});
    expect(disabledTriggerProps(false)).toEqual({});
    expect(disabledTriggerProps('running')['aria-disabled']).toBe(true);
  });
});

describe("the kit's hints", () => {
  it('are tooltips, not native titles', () => {
    render(
      h(
        'div',
        null,
        h(Segmented<'a' | 'b'>, {
          options: [
            { value: 'a', label: 'A', title: 'The first' },
            { value: 'b', label: 'B' },
          ],
          value: 'a',
          onChange: () => {},
        }),
        h(ListRow, { title: 'Row', onOpen: () => {}, openProps: { title: 'Open the row', 'data-open': '' } }),
      ),
    );
    expect(host.querySelector('[title]')).toBeNull();
    enter(q('[data-value=a]'));
    wait(TOOLTIP_TIMING.delay);
    expect(tip().textContent).toBe('The first');
    move(q('[data-value=a]'), q('[data-open]'));
    expect(tip().textContent).toBe('Open the row');
  });
});

describe('ControlledTooltip', () => {
  function Demo({ content, anchorKey }: { content?: string; anchorKey?: string | number }) {
    const anchor = useRef<HTMLDivElement>(null);
    return h('div', { ref: anchor, 'data-anchor': '' }, h(ControlledTooltip, { content, anchorRef: anchor, anchorKey }));
  }

  it('shows immediately when content is non-empty and hides when cleared without setting title', () => {
    render(h(Demo, { content: undefined }));
    expect(tip()).toBeUndefined();
    expect(q('[data-anchor]').hasAttribute('title')).toBe(false);

    render(h(Demo, { content: 'https://example.com' }));
    expect(tip()?.textContent).toBe('https://example.com');
    expect(q('[data-anchor]').hasAttribute('title')).toBe(false);

    render(h(Demo, { content: 'https://example.org' }));
    expect(tip()?.textContent).toBe('https://example.org');

    render(h(Demo, { content: '' }));
    wait(EXIT);
    expect(tip()).toBeUndefined();
  });

  it('repositions when anchorKey changes while open (even with identical content) and stays anchored during exit fade', () => {
    const rectA = { x: 40, y: 120, left: 40, top: 120, right: 120, bottom: 136, width: 80, height: 16, toJSON: () => ({}) } as DOMRect;
    const rectB = { x: 180, y: 260, left: 180, top: 260, right: 260, bottom: 276, width: 80, height: 16, toJSON: () => ({}) } as DOMRect;
    let currentRect = rectA;

    render(h(Demo, { content: undefined, anchorKey: undefined }));
    const anchorEl = q('[data-anchor]');
    const rectSpy = vi.spyOn(anchorEl, 'getBoundingClientRect').mockImplementation(() => currentRect);

    const posOf = (el: HTMLElement) => ({ left: el.style.left, top: el.style.top, bottom: el.style.bottom });
    render(h(Demo, { content: 'https://example.com', anchorKey: '40,120,80,16' }));
    const firstTip = tip();
    expect(firstTip?.textContent).toBe('https://example.com');
    const firstPos = posOf(firstTip);
    const callsAfterFirst = rectSpy.mock.calls.length;
    expect(callsAfterFirst).toBeGreaterThan(0);

    // Direct slide to an adjacent link with identical content and a new anchorKey.
    currentRect = rectB;
    render(h(Demo, { content: 'https://example.com', anchorKey: '180,260,80,16' }));
    const secondTip = tip();
    expect(secondTip).not.toBe(firstTip);
    expect(secondTip?.textContent).toBe('https://example.com');
    expect(rectSpy.mock.calls.length).toBeGreaterThan(callsAfterFirst);
    const secondPos = posOf(secondTip);
    expect(secondPos).not.toEqual(firstPos);

    // Leaving the link clears content and anchorKey; bubble fades in place without remounting or jumping.
    render(h(Demo, { content: '', anchorKey: undefined }));
    expect(tip()).toBe(secondTip);
    expect(tip().hasAttribute('data-exiting')).toBe(true);
    expect(posOf(tip())).toEqual(secondPos);

    wait(EXIT);
    expect(tip()).toBeUndefined();
  });
});

describe('UiProvider', () => {
  function ShowLocale() {
    return h('span', { 'data-locale': '' }, useLocale().locale);
  }

  it("gives React Aria the UI's language and follows it, or the one it is given", () => {
    const before = locale;
    try {
      act(() => setLocale('en'));
      render(h('div', null, h(UiProvider, { children: h(ShowLocale) }), h(UiProvider, { locale: 'zh-CN', children: h(ShowLocale) })));
      const shown = () => [...host.querySelectorAll('[data-locale]')].map((x) => x.textContent);
      expect(shown()).toEqual(['en', 'zh-CN']);
      act(() => setLocale('zh-CN'));
      expect(shown()).toEqual(['zh-CN', 'zh-CN']);
      act(() => setLocale('en'));
      expect(shown()).toEqual(['en', 'zh-CN']);
    } finally {
      act(() => setLocale(before));
    }
  });
});
