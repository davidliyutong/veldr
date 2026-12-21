// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, useRef, useState, type ReactElement } from 'react';
import { withTestRoot } from '@workspace/ui/testing/teardown';
import { key, keyPress, pointer, press } from '@workspace/ui/testing';

import {
  Dialog,
  HOVER_CLOSE_MS,
  HOVER_MODIFIER_OPEN_MS,
  HOVER_OPEN_MS,
  HOVER_SWITCH_MS,
  HoverCard,
  inCorridor,
  type HoverCardHandle,
  type HoverCardProps,
  type HoverTriggers,
} from '@workspace/ui';
import { resetOverlays } from '@workspace/ui/overlay';

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.restoreAllMocks();
  resetOverlays();
  document.documentElement.style.removeProperty('--ds-motion-exit');
  vi.useRealTimers();
});

const ui = withTestRoot();
const { render } = ui;
const $ = (sel: string) => document.querySelector<HTMLElement>(sel);
const wait = (ms: number) => act(() => void vi.advanceTimersByTime(ms));
const cards = () => [...document.querySelectorAll<HTMLElement>('.ui-hover-card')];
const cardLabels = () => cards().map((c) => c.getAttribute('aria-label'));
const card = () => $('.ui-hover-card');
const trigger = (name = 'a') => $(`[data-trigger="${name}"]`)!;

/** The mouse comes onto the trigger from outside. */
const enter = (el: Element, pointerType = 'mouse') => pointer(el, 'pointerover', { relatedTarget: null, pointerType });
/** The mouse leaves the trigger for the page. */
const leave = (el: Element) => pointer(el, 'pointerout', { relatedTarget: document.body });
/** The mouse goes from the trigger onto the card, whose root listens itself. */
function toCard(from: Element) {
  const c = card()!;
  pointer(from, 'pointerout', { relatedTarget: c });
  pointer(c, 'pointerenter', { bubbles: false, relatedTarget: from });
}
function offCard() {
  pointer(card()!, 'pointerleave', { bubbles: false, relatedTarget: document.body });
}
const hoverOpen = (el: Element) => {
  enter(el);
  wait(HOVER_OPEN_MS);
};

function Card(props: Partial<HoverCardProps> & { name?: string; children?: ReactElement }) {
  const { name = 'a', children, ...rest } = props;
  return (
    <HoverCard label={`Card ${name}`} content={<span data-content={name}>About {name}</span>} {...rest}>
      {children ?? (
        <button type="button" data-trigger={name}>
          {name}
        </button>
      )}
    </HoverCard>
  );
}

function cardWithField() {
  render(
    <>
      <input data-field="" />
      <Card />
    </>,
  );
  return $('[data-field]')!;
}

describe('HoverCard on hover', () => {
  it('opens after the pointer rests on its trigger and closes after it leaves', () => {
    const field = cardWithField();
    act(() => field.focus());
    enter(trigger());
    wait(HOVER_OPEN_MS - 10);
    expect(card()).toBeNull();
    wait(10);
    const c = card()!;
    expect(c.parentElement).toBe(document.body);
    expect(c.getAttribute('role')).toBe('dialog');
    expect(c.getAttribute('aria-label')).toBe('Card a');
    expect(c.hasAttribute('data-float')).toBe(true);
    expect(c.hasAttribute('data-pinned')).toBe(false);
    expect(c.textContent).toBe('About a');
    expect(trigger().getAttribute('aria-haspopup')).toBe('dialog');
    expect(trigger().getAttribute('aria-expanded')).toBe('true');
    expect(trigger().getAttribute('aria-controls')).toBe(c.id);
    // The pointer's rest does not take the keyboard.
    expect(document.activeElement).toBe(field);

    leave(trigger());
    wait(HOVER_CLOSE_MS - 10);
    expect(card()).not.toBeNull();
    wait(10);
    expect(card()).toBeNull();
    expect(trigger().getAttribute('aria-expanded')).toBe('false');
  });

  it('stays open while the pointer crosses from its trigger to it, and back', () => {
    render(<Card />);
    hoverOpen(trigger());
    toCard(trigger());
    wait(HOVER_CLOSE_MS * 3);
    expect(card()).not.toBeNull();
    // Back onto the trigger within the delay.
    offCard();
    wait(HOVER_CLOSE_MS - 50);
    enter(trigger());
    wait(HOVER_CLOSE_MS * 3);
    expect(card()).not.toBeNull();
    // Off the card for good.
    toCard(trigger());
    offCard();
    wait(HOVER_CLOSE_MS);
    expect(card()).toBeNull();
  });

  it('does not open from a pointer that passes over its trigger', () => {
    render(<Card />);
    enter(trigger());
    wait(HOVER_OPEN_MS / 2);
    leave(trigger());
    wait(HOVER_OPEN_MS * 3);
    expect(card()).toBeNull();
  });

  it('is drawn in the tooltip layer, raised above a dialog its trigger is in', () => {
    render(
      <>
        <Card name="out" />
        <Dialog title="Ask" onCancel={() => {}}>
          <Card name="in" />
        </Dialog>
      </>,
    );
    hoverOpen(trigger('out'));
    expect(card()!.dataset.overlay).toBe('tooltip');
    expect(card()!.style.zIndex).toBe('var(--ds-layer-tooltip)');
    leave(trigger('out'));
    wait(HOVER_CLOSE_MS);
    expect(card()).toBeNull();

    hoverOpen(trigger('in'));
    // In the dialog's layer, after the dialog itself.
    expect(card()!.style.zIndex).toBe('calc(var(--ds-layer-dialog) + 1)');
  });

  it('plays its exit, then leaves the page', () => {
    document.documentElement.style.setProperty('--ds-motion-exit', '100ms');
    render(<Card />);
    hoverOpen(trigger());
    leave(trigger());
    wait(HOVER_CLOSE_MS);
    const c = card()!;
    expect(c.dataset.state).toBe('closed');
    expect(c.hasAttribute('inert')).toBe(true);
    wait(99);
    expect(card()).toBe(c);
    wait(1);
    expect(card()).toBeNull();
  });

  it('touch has no hover: a tap opens it pinned, the next closes it', () => {
    render(<Card />);
    enter(trigger(), 'touch');
    wait(HOVER_OPEN_MS * 3);
    expect(card()).toBeNull();
    press(trigger(), 'touch');
    expect(card()!.hasAttribute('data-pinned')).toBe(true);
    leave(trigger());
    wait(HOVER_CLOSE_MS * 3);
    expect(card()).not.toBeNull();
    press(trigger(), 'touch');
    expect(card()).toBeNull();
  });
});

describe('HoverCard pinned', () => {
  it('reports opening and closing once as a click pins a hovered card and the next closes it', () => {
    const seen: boolean[] = [];
    render(<Card onOpenChange={(open) => seen.push(open)} />);
    hoverOpen(trigger());
    act(() => trigger().focus());
    press(trigger());
    const c = card()!;
    expect(c.hasAttribute('data-pinned')).toBe(true);
    expect(document.activeElement).toBe(c);
    leave(trigger());
    wait(HOVER_CLOSE_MS * 3);
    expect(card()).toBe(c);
    press(trigger());
    expect(card()).toBeNull();
    expect(seen).toEqual([true, false]);
  });

  it('a click before the delay opens it pinned at once, with no head unless configured', () => {
    render(<Card />);
    enter(trigger());
    press(trigger());
    expect(card()!.hasAttribute('data-pinned')).toBe(true);
    expect($('.ui-hover-card-head')).toBeNull();
    leave(trigger());
    wait(HOVER_CLOSE_MS * 3);
    expect(card()).not.toBeNull();
  });

  it('a press in it pins it', () => {
    render(<Card />);
    hoverOpen(trigger());
    toCard(trigger());
    pointer($('[data-content]')!, 'pointerdown');
    offCard();
    wait(HOVER_CLOSE_MS * 3);
    expect(card()!.hasAttribute('data-pinned')).toBe(true);
  });

  it('handles Escape outside only after a press inside pins the card', () => {
    const field = cardWithField();
    act(() => field.focus());
    hoverOpen(trigger());
    expect(key('Escape', {}, field).defaultPrevented).toBe(false);
    expect(card()).not.toBeNull();
    pointer($('[data-content]')!, 'pointerdown');
    expect(card()!.hasAttribute('data-pinned')).toBe(true);
    expect(key('Escape', {}, field).defaultPrevented).toBe(true);
    expect(card()).toBeNull();
  });

  it('closes when the keyboard leaves it, as a popover', async () => {
    const field = cardWithField();
    press(trigger());
    expect(document.activeElement).toBe(card());
    // A popover asks where the keyboard went once the commit is over.
    await act(async () => field.focus());
    expect(card()).toBeNull();
  });

  it('closes on a press outside, which goes on to what it presses', () => {
    let clicked = 0;
    render(
      <>
        <button type="button" data-other="" onClick={() => clicked++}>
          other
        </button>
        <Card />
      </>,
    );
    press(trigger());
    expect(card()).not.toBeNull();
    press($('[data-other]')!);
    expect(card()).toBeNull();
    expect(clicked).toBe(1);
  });

  it('closes on its close button', () => {
    render(<Card title="Machine" />);
    press(trigger());
    expect($('.ui-hover-card-title')!.textContent).toBe('Machine');
    press($('[data-hover-card-action="close"]')!);
    expect(card()).toBeNull();
  });
});

describe('HoverCard from the keyboard', () => {
  it('focus alone keeps it closed and Escape dismisses a hover over the focused trigger', () => {
    render(<Card />);
    act(() => trigger().focus());
    act(() => void trigger().dispatchEvent(new FocusEvent('focusin', { bubbles: true })));
    wait(HOVER_OPEN_MS * 3);
    expect(card()).toBeNull();
    hoverOpen(trigger());
    const e = key('Escape');
    expect(e.defaultPrevented).toBe(true);
    expect(card()).toBeNull();
  });
  it('keyboard activation opens it pinned and Escape returns focus to the trigger', () => {
    render(<Card />);
    keyPress(trigger());
    const c = card()!;
    expect(c.hasAttribute('data-pinned')).toBe(true);
    expect(document.activeElement).toBe(c);
    const e = key('Escape');
    expect(e.defaultPrevented).toBe(true);
    expect(card()).toBeNull();
    expect(document.activeElement).toBe(trigger());
  });

  it('a trigger that acts keeps its press, and Alt+Down opens its card pinned', () => {
    let acted = 0;
    render(
      <Card>
        <button type="button" data-trigger="a" onClick={() => acted++}>
          a
        </button>
      </Card>,
    );
    expect(trigger().hasAttribute('aria-haspopup')).toBe(false);
    expect(trigger().getAttribute('aria-keyshortcuts')).toBe('Alt+ArrowDown');
    // Its press acts and closes the card the pointer opened.
    hoverOpen(trigger());
    expect(trigger().getAttribute('aria-details')).toBe(card()!.id);
    press(trigger());
    expect(acted).toBe(1);
    expect(card()).toBeNull();
    // Enter acts too, and opens nothing.
    keyPress(trigger());
    expect(acted).toBe(2);
    expect(card()).toBeNull();
    // Alt+Down opens it pinned with the keyboard in it.
    expect(key('ArrowDown', { altKey: true }).defaultPrevented).toBe(true);
    const c = card()!;
    expect(c.hasAttribute('data-pinned')).toBe(true);
    expect(document.activeElement).toBe(c);
    // Other keys are the trigger's.
    key('Escape');
    act(() => trigger().focus());
    expect(key('ArrowDown').defaultPrevented).toBe(false);
    expect(key('ArrowDown', { altKey: true, shiftKey: true }).defaultPrevented).toBe(false);
    expect(card()).toBeNull();
  });

  it('hasAction marks a trigger whose row acts', () => {
    let rowClicks = 0;
    render(
      <div data-row="" onClick={() => rowClicks++}>
        <Card hasAction>
          <span data-trigger="a">hash</span>
        </Card>
      </div>,
    );
    hoverOpen(trigger());
    press(trigger());
    expect(rowClicks).toBe(1);
    expect(card()).toBeNull();
  });

  it('its handle opens it pinned (a menu item) and closes it', () => {
    const handle = { current: null as HoverCardHandle | null };
    render(<Card handle={handle} />);
    act(() => handle.current!.show());
    expect(card()!.hasAttribute('data-pinned')).toBe(true);
    expect(document.activeElement).toBe(card());
    act(() => handle.current!.close());
    expect(card()).toBeNull();
  });
});

describe('HoverCard, one at a time', () => {
  it('one the pointer opens closes the other the pointer opened', () => {
    render(
      <>
        <Card name="a" />
        <Card name="b" />
      </>,
    );
    hoverOpen(trigger('a'));
    leave(trigger('a'));
    hoverOpen(trigger('b'));
    expect(cardLabels()).toEqual(['Card b']);
  });

  it('one the pointer opens leaves a pinned one; one opened pinned closes it', () => {
    const b = { current: null as HoverCardHandle | null };
    render(
      <>
        <Card name="a" />
        <Card name="b" handle={b} />
      </>,
    );
    press(trigger('a'));
    hoverOpen(trigger('b'));
    expect(cardLabels()).toEqual(['Card a', 'Card b']);
    // Drawn above the pinned one.
    expect(cards()[1]!.style.zIndex).toBe('calc(var(--ds-layer-tooltip) + 1)');
    leave(trigger('b'));
    wait(HOVER_CLOSE_MS);
    expect(cardLabels()).toEqual(['Card a']);
    act(() => b.current!.show());
    expect(cardLabels()).toEqual(['Card b']);
  });
});

describe('HoverCard head and content', () => {
  it('pins as a panel or opens in a pane through the caller, and closes', () => {
    const moved: string[] = [];
    render(<Card title="Port 3000" onPinAsPanel={() => moved.push('panel')} onOpenInPane={() => moved.push('pane')} />);
    hoverOpen(trigger());
    const head = $('.ui-hover-card-head')!;
    const actions = [...head.querySelectorAll<HTMLElement>('[data-hover-card-action]')];
    expect(actions.map((a) => [a.dataset.hoverCardAction, a.getAttribute('aria-label')])).toEqual([
      ['panel', 'Pin as Panel'],
      ['pane', 'Open in Pane'],
      ['close', 'Close'],
    ]);
    press(actions[0]!);
    expect(moved).toEqual(['panel']);
    expect(card()).toBeNull();
    press(trigger());
    press($('[data-hover-card-action="pane"]')!);
    expect(moved).toEqual(['panel', 'pane']);
    expect(card()).toBeNull();
  });

  it('shows only the slot it is given', () => {
    render(<Card onOpenInPane={() => {}} />);
    press(trigger());
    expect([...document.querySelectorAll<HTMLElement>('[data-hover-card-action]')].map((a) => a.dataset.hoverCardAction)).toEqual([
      'pane',
      'close',
    ]);
  });

  it('keeps its content live while it shows, and tells it whether it is pinned', () => {
    let set: (n: number) => void = () => {};
    let mounts = 0;
    function Live({ pinned }: { pinned: boolean }) {
      const [n, setN] = useState(0);
      set = setN;
      useRef(mounts++);
      return (
        <span data-live="">
          {n} {pinned ? 'pinned' : 'hovered'}
        </span>
      );
    }
    render(<Card content={({ pinned }) => <Live pinned={pinned} />} />);
    expect(mounts).toBe(0);
    hoverOpen(trigger());
    expect($('[data-live]')!.textContent).toBe('0 hovered');
    act(() => set(1));
    expect($('[data-live]')!.textContent).toBe('1 hovered');
    press(trigger());
    expect($('[data-live]')!.textContent).toBe('1 pinned');
  });

  it('its content closes it', () => {
    render(
      <Card
        content={({ close }) => (
          <button type="button" data-inner="" onClick={close}>
            done
          </button>
        )}
      />,
    );
    press(trigger());
    press($('[data-inner]')!);
    expect(card()).toBeNull();
  });

  it('keeps presses in it from the trigger’s row', () => {
    const row: string[] = [];
    render(
      <div onPointerDown={() => row.push('down')} onClick={() => row.push('click')}>
        <Card />
      </div>,
    );
    press(trigger());
    row.length = 0;
    press($('[data-content]')!);
    expect(row).toEqual([]);
    expect(card()).not.toBeNull();
  });
});

describe('HoverCard trigger', () => {
  it('keeps the trigger’s own handlers and ref', () => {
    const seen: string[] = [];
    const ref = { current: null as HTMLButtonElement | null };
    render(
      <Card>
        <button type="button" data-trigger="a" ref={ref} onPointerEnter={() => seen.push('enter')}>
          a
        </button>
      </Card>,
    );
    expect(ref.current).toBe(trigger());
    hoverOpen(trigger());
    expect(seen).toEqual(['enter']);
    expect(card()).not.toBeNull();
  });

  it('opens nothing while disabled, and closes when it becomes so', () => {
    const rerender = (disabled: boolean) => render(<Card disabled={disabled} />);
    rerender(true);
    hoverOpen(trigger());
    press(trigger());
    expect(card()).toBeNull();
    expect(trigger().hasAttribute('aria-expanded')).toBe(false);
    rerender(false);
    press(trigger());
    expect(card()).not.toBeNull();
    rerender(true);
    expect(card()).toBeNull();
  });
});

describe('HoverCard at a point', () => {
  it('opens at the point as the pointer rests there, closes once it leaves, and pins from its handle', () => {
    const h = { current: null as HoverCardHandle | null };
    render(<HoverCard label="Formula" anchor={{ x: 120, y: 80 }} handle={h} content={<span data-content="f">x²</span>} />);
    // No trigger of its own is drawn.
    expect(ui.host.innerHTML).toBe('');
    act(() => h.current!.enter());
    wait(HOVER_OPEN_MS - 10);
    expect(card()).toBeNull();
    wait(10);
    expect(card()!.dataset.pinned).toBeUndefined();
    expect($('[data-content="f"]')!.textContent).toBe('x²');
    // Crossing to the card keeps it.
    act(() => h.current!.leave());
    pointer(card()!, 'pointerenter', { bubbles: false });
    wait(HOVER_CLOSE_MS * 3);
    expect(card()).not.toBeNull();
    offCard();
    wait(HOVER_CLOSE_MS);
    expect(card()).toBeNull();
    act(() => h.current!.show());
    expect(card()!.dataset.pinned).toBe('');
    expect(document.activeElement).toBe(card());
  });
});

/** Rows of a list, each a trigger of one card by its key. */
const ROWS: HoverTriggers = { selector: '[data-row]', key: (el) => (el as HTMLElement).dataset.row };

function Rows() {
  return (
    <div>
      {['a', 'b', 'c'].map((k) => (
        <div key={k} data-row={k} tabIndex={0}>
          row {k}
        </div>
      ))}
    </div>
  );
}

const row = (k: string) => $(`[data-row="${k}"]`)!;
/** The pointer moving over el at x, y (the page is watched for it). */
const move = (el: Element, x: number, y: number, init: PointerEventInit = {}) =>
  pointer(el, 'pointermove', { clientX: x, clientY: y, ...init });
const about = () => $('[data-about]')?.dataset.about;
const placeCard = () => vi.spyOn(card()!, 'getBoundingClientRect').mockReturnValue(new DOMRect(240, 80, 350, 340));
const releaseMeta = () => act(() => void window.dispatchEvent(new KeyboardEvent('keyup', { key: 'Meta' })));

const Watched = (props: Partial<HoverCardProps>) => (
  <>
    <Rows />
    <HoverCard
      label="Row"
      triggers={ROWS}
      content={({ trigger }) => <span data-about={trigger}>about {trigger}</span>}
      placement="end top"
      {...props}
    />
  </>
);
describe('HoverCard of every element of a selector, held with ⌘/Ctrl', () => {
  it('opens about the row the pointer rests on only while the key is held, and closes when it is let go', () => {
    render(<Watched modifier />);
    move(row('a'), 100, 100);
    wait(HOVER_OPEN_MS * 3);
    expect(card()).toBeNull();
    // The key going down over a row opens it at once, about that row.
    key('Meta', {}, window);
    expect(about()).toBe('a');
    expect(row('a').getAttribute('aria-details')).toBe(card()!.id);
    releaseMeta();
    expect(card()).toBeNull();
    // Releasing before the rest completes cancels the opening.
    move(row('a'), 100, 100, { metaKey: true });
    wait(HOVER_MODIFIER_OPEN_MS - 10);
    releaseMeta();
    wait(10);
    expect(card()).toBeNull();
    // Coming to a row holding it: after a short rest.
    move(row('b'), 100, 120, { metaKey: true, ctrlKey: true });
    wait(HOVER_MODIFIER_OPEN_MS - 10);
    expect(card()).toBeNull();
    wait(10);
    expect(about()).toBe('b');
  });

  it('leaves the row’s press its own (a ⌘-click selects), which closes it', () => {
    render(<Watched modifier />);
    move(row('a'), 100, 100);
    key('Meta', {}, window);
    expect(about()).toBe('a');
    pointer(row('a'), 'pointerdown', { button: 0, metaKey: true });
    expect(card()).toBeNull();
    move(row('b'), 100, 120, { metaKey: true });
    pointer(row('b'), 'pointerdown', { button: 0, metaKey: true });
    wait(HOVER_MODIFIER_OPEN_MS);
    expect(card()).toBeNull();
  });

  it('without the modifier opens on a plain rest, and Alt+Down on a focused row pins it with the keyboard in it', () => {
    render(<Watched />);
    move(row('a'), 100, 100);
    wait(HOVER_OPEN_MS - 10);
    move(row('c'), 100, 140);
    wait(10);
    expect(card()).toBeNull();
    wait(HOVER_OPEN_MS - 10);
    expect(about()).toBe('c');
    move(document.body, 10, 600);
    wait(HOVER_CLOSE_MS);
    expect(card()).toBeNull();
    act(() => row('b').focus());
    key('ArrowDown', { altKey: true }, row('b'));
    expect(about()).toBe('b');
    expect(card()!.dataset.pinned).toBe('');
    expect(document.activeElement).toBe(card());
  });

  it('ignores a trigger removed or recycled during the delay', () => {
    render(<Watched />);
    move(row('a'), 100, 100);
    row('a').remove();
    wait(HOVER_OPEN_MS);
    expect(card()).toBeNull();
    move(row('b'), 100, 120);
    row('b').dataset.row = 'changed';
    wait(HOVER_OPEN_MS);
    expect(card()).toBeNull();
  });

  it('its handle opens it about a row of a key', () => {
    const h = { current: null as HoverCardHandle | null };
    render(<Watched handle={h} />);
    move(row('a'), 100, 100);
    wait(HOVER_OPEN_MS);
    act(() => h.current!.show('missing'));
    expect(about()).toBe('a');
    expect(card()!.hasAttribute('data-pinned')).toBe(false);
    act(() => h.current!.show('c'));
    expect(about()).toBe('c');
    expect(card()!.dataset.pinned).toBe('');
  });
});

describe('HoverCard corridor', () => {
  function openCorridor() {
    render(<Watched modifier corridor />);
    move(row('a'), 140, 100);
    key('Meta', {}, window);
    expect(about()).toBe('a');
    placeCard();
  }
  it('keeps the card while the pointer crosses other rows toward it, and gives way once it rests on one', () => {
    openCorridor();
    // Down and right across row b, inside the triangle toward the card.
    move(row('b'), 195, 180, { metaKey: true, ctrlKey: true });
    expect(about()).toBe('a');
    wait(HOVER_SWITCH_MS - 10);
    expect(about()).toBe('a');
    // Resting on b: b's card.
    wait(10);
    expect(about()).toBe('b');
    // Away from the card across row c (outside the triangle): at once.
    move(row('c'), 60, 160, { metaKey: true, ctrlKey: true });
    expect(about()).toBe('c');
  });

  it('closes later while the pointer is on its way, and the key let go on the way keeps it until it arrives', () => {
    openCorridor();
    move(document.body, 180, 120, { metaKey: true, ctrlKey: true });
    releaseMeta();
    wait(HOVER_CLOSE_MS - 50);
    move(document.body, 220, 130);
    wait(HOVER_CLOSE_MS - 50);
    expect(card()).not.toBeNull();
    // On the card it stays.
    pointer(card()!, 'pointerenter', { bubbles: false });
    move(card()!, 300, 140);
    wait(HOVER_CLOSE_MS * 3);
    expect(card()).not.toBeNull();
  });

  it('keeps another card’s trigger from taking over while the pointer is on its way to this one', () => {
    render(
      <>
        <Card name="a" corridor />
        <Card name="b" />
      </>,
    );
    move(trigger('a'), 140, 100);
    wait(HOVER_OPEN_MS);
    expect(cardLabels()).toEqual(['Card a']);
    placeCard();
    // Toward a's card, over b's trigger.
    move(document.body, 160, 110);
    enter(trigger('b'));
    move(trigger('b'), 190, 150);
    wait(HOVER_OPEN_MS);
    expect(cardLabels()).toEqual(['Card a']);
  });

  it('is the triangle from where the pointer left its trigger to the card’s near edge, on any side', () => {
    const origin = { x: 180, y: 100 };
    const right = { left: 240, right: 590, top: 80, bottom: 420 };
    expect(inCorridor({ x: 210, y: 200 }, origin, right)).toBe(true);
    expect(inCorridor({ x: 235, y: 100 }, origin, right)).toBe(true);
    expect(inCorridor({ x: 120, y: 100 }, origin, right)).toBe(false);
    expect(inCorridor({ x: 210, y: 20 }, origin, right)).toBe(false);
    // A card above (a status bar's): the triangle up to its bottom edge.
    const above = { left: 100, right: 400, top: 100, bottom: 300 };
    const low = { x: 380, y: 560 };
    expect(inCorridor({ x: 300, y: 400 }, low, above)).toBe(true);
    expect(inCorridor({ x: 600, y: 400 }, low, above)).toBe(false);
  });
});
