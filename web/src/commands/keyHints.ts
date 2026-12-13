// Key hints: a letter beside every control in view, typed to press it
// (components/KeyHints.tsx draws them). Show Key Hints (app.keyHints) shows
// them from the palette, a menu or a key; its default key is a gesture,
// Cmd held alone on macOS and Ctrl elsewhere (the key of every shortcut):
//
// - The modifier held alone for KEY_HINTS_HOLD_MS, the pointer still,
//   shows them; they stay once it is let go, and the letters are typed
//   without it. So Cmd/Ctrl with a key is that key's shortcut as before
//   (the hints go), and a terminal's program keeps every key it had (the
//   modifier's own press reaches it as it always did).
// - Anything else while it is held is no gesture: another key (a
//   shortcut, Ctrl+C), a press (⌘-click selecting rows), the wheel (a
//   swipe, the rail's wheel), the pointer moving (to a row to ⌘-click), and
//   the ⌘-hover card of a machine opening (ui/HoverCard.tsx onModifierCard),
//   which the same key held over a machine's head opens, and a terminal's
//   link underlined for it (vt/host.ts linkShown): modifierUsed.
// - Bound to the modifier tapped twice ("cmd cmd") instead, the taps show
//   and hide them; bound to a key, keymap.ts runs the command, which does.
//
// While they show, a letter presses its control (two when there are more
// controls than letters: the first narrows them, Backspace takes it back),
// Escape or the modifier alone again hides them, and any other key, a key
// with a modifier, a press or the wheel hides them and goes on as it
// would. A letter that is no hint's goes on too, to whatever has the
// keyboard. The letters taken are never the terminal's: their press and
// release stop at the window. A press that opens a menu labels its items
// in turn.
//
// What gets a letter: what can be pressed (buttons, links, tabs, rows,
// menu items, options, fields), shown and not disabled, in the overlay on
// top (the menu, the popover, the dialog; the notification area besides)
// or the whole window when none is open; nothing hidden behind another
// thing, scrolled away or off the window.
import { create } from 'zustand';
import { useKeys, type Binding } from './keybindings';
import { keysRecording, pendingChord } from './keymap';
import { GESTURE_DOUBLE_MS, GESTURE_TAP_MS, gestureOf, keyName, modifierOfKey, type Modifier } from './keys';
import { onModifierCard } from '../ui/HoverCard';
import { exitDuration } from '../ui/presence';

/** The command whose keys show the hints. */
export const KEY_HINTS = 'app.keyHints';

/** How long the modifier is held alone before the hints show: longer than
 * a hesitation before a shortcut or a ⌘-click. */
export const KEY_HINTS_HOLD_MS = 500;

/** How far the pointer may move while the modifier is held (a hand on a
 * trackpad) before it is on its way somewhere: no gesture then. */
export const KEY_HINTS_MOVE_PX = 8;

/** The letters, the home row's first; two-letter hints start with the
 * last ones. */
export const HINT_ALPHABET = 'asdfghjklqwertyuiopzxcvbnm';

/** A use of the modifier heard this long before its press counts: the
 * listeners of the key's press run in no set order. */
const USED_SLACK_MS = 50;

/** Where the hints are drawn, so they are never labeled. */
export const HINTS_ATTR = 'data-key-hints';

/** What can be pressed. */
const PRESSABLE = [
  'a[href]',
  'button',
  'input:not([type="hidden" i])',
  'select',
  'textarea',
  'summary',
  '[contenteditable=""]',
  '[contenteditable="true"]',
  '[role="button"]',
  '[role="link"]',
  '[role="tab"]',
  '[role="menuitem"]',
  '[role="menuitemcheckbox"]',
  '[role="menuitemradio"]',
  '[role="option"]',
  '[role="treeitem"]',
  '[role="row"]',
  '[role="checkbox"]',
  '[role="switch"]',
  '[role="radio"]',
  '[data-key-hint]',
].join(', ');

/** What is not shown, or not this page's to press: hidden and kept
 * subtrees, an overlay playing its exit, a terminal's own input, a header
 * row of a table. */
const SKIPPED = '[hidden], [inert], [aria-hidden="true"], .pane.kept, [data-state="closed"], .term-host';

/** A control's hint. */
export interface Hint {
  label: string;
  el: HTMLElement;
  /** Where its letter is drawn: the control's top left corner, in the
   * window. */
  x: number;
  y: number;
}

interface KeyHintsState {
  /** The hints shown; none while hidden. */
  hints: readonly Hint[];
  /** The letters typed so far (the first of two). */
  typed: string;
}

export const useKeyHints = create<KeyHintsState>(() => ({ hints: [], typed: '' }));

/** Labels for n controls: one letter each while there are letters enough,
 * else the first ones alone and the last ones beginning two (no label
 * begins another), at most HINT_ALPHABET's length squared. */
export function hintLabels(n: number, alphabet = HINT_ALPHABET): string[] {
  const size = alphabet.length;
  if (n <= size) return [...alphabet.slice(0, n)];
  // p letters begin pairs: (size - p) singles and p * size pairs.
  const p = Math.min(size, Math.ceil((n - size) / (size - 1)));
  const singles = [...alphabet.slice(0, size - p)];
  const pairs = [...alphabet.slice(size - p)].flatMap((a) => [...alphabet].map((b) => a + b));
  return [...singles, ...pairs].slice(0, n);
}

/** Where a control is pressed, when it is shown: its box, inside the
 * window and big enough, and what the pointer would press there is it or
 * inside it (not hidden behind something, not scrolled away). */
export function shownBox(el: Element): { x: number; y: number } | undefined {
  const r = el.getBoundingClientRect();
  if (r.width < 4 || r.height < 4) return undefined;
  const doc = el.ownerDocument;
  const w = doc.defaultView?.innerWidth ?? 0;
  const h = doc.defaultView?.innerHeight ?? 0;
  if (r.right <= 0 || r.bottom <= 0 || r.left >= w || r.top >= h) return undefined;
  if (typeof doc.elementFromPoint !== 'function') return undefined;
  const left = Math.max(r.left, 0);
  const top = Math.max(r.top, 0);
  const right = Math.min(r.right, w);
  const bottom = Math.min(r.bottom, h);
  const points: [number, number][] = [
    [(left + right) / 2, (top + bottom) / 2],
    [left + 2, top + 2],
    [right - 2, bottom - 2],
  ];
  for (const [x, y] of points) {
    const hit = doc.elementFromPoint(x, y);
    if (hit && (hit === el || el.contains(hit))) return { x: left, y: top };
  }
  return undefined;
}

/** Whether an element can be pressed now: not disabled, not in what is
 * hidden or leaving, not a header row. */
function pressable(el: HTMLElement): boolean {
  if (el.matches(':disabled, [aria-disabled="true"]') || el.closest(SKIPPED) || el.closest(`[${HINTS_ATTR}]`)) return false;
  if (el.getAttribute('role') === 'row' && el.querySelector('[role="columnheader"]')) return false;
  return true;
}

/** The overlays open, as the overlay stack marks them (ui/overlay.ts). */
function openOverlays(doc: Document): HTMLElement[] {
  return [...doc.querySelectorAll<HTMLElement>('[data-overlay]')].filter(
    (el) => el.getAttribute('data-state') !== 'closed' && !el.hasAttribute(HINTS_ATTR),
  );
}

const zOf = (el: HTMLElement) => Number(el.ownerDocument.defaultView?.getComputedStyle(el).zIndex) || 0;

/** The menu, popover or dialog on top, when one is open. */
export function topOverlay(doc: Document = document): HTMLElement | undefined {
  return openOverlays(doc)
    .filter((el) => el.dataset.overlay === 'popover' || el.dataset.overlay === 'dialog')
    .sort((a, b) => zOf(b) - zOf(a))[0];
}

/** Where the hints look: the menu, popover or dialog on top and the
 * notification area while one is open (what lies under it cannot be
 * pressed without closing it), else the whole window. */
function scopes(doc: Document): Element[] {
  const top = topOverlay(doc);
  if (!top) return [doc.body];
  return [top, ...openOverlays(doc).filter((el) => el.dataset.overlay === 'notification')];
}

/** The controls in view that can be pressed, with their letters, in the
 * page's order. `box` says where one is shown (shownBox in the page). */
export function collectHints(doc: Document = document, box: (el: Element) => { x: number; y: number } | undefined = shownBox): Hint[] {
  const seen = new Set<Element>();
  const found: { el: HTMLElement; x: number; y: number }[] = [];
  for (const scope of scopes(doc)) {
    const all = [...(scope.matches(PRESSABLE) ? [scope] : []), ...scope.querySelectorAll(PRESSABLE)];
    for (const el of all) {
      if (seen.has(el) || !(el instanceof HTMLElement) || !pressable(el)) continue;
      seen.add(el);
      const at = box(el);
      if (at) found.push({ el, ...at });
    }
  }
  const labels = hintLabels(found.length);
  return found.slice(0, labels.length).map((f, i) => ({ ...f, label: labels[i] }));
}

/** Whether the hints show. */
export const keyHintsShown = () => useKeyHints.getState().hints.length > 0;

/** Shows the hints of what is in view now; nothing when nothing is. */
export function showKeyHints(doc: Document = document) {
  useKeyHints.setState({ hints: collectHints(doc), typed: '' });
}

export function hideKeyHints() {
  if (keyHintsShown() || useKeyHints.getState().typed) useKeyHints.setState({ hints: [], typed: '' });
}

/** Show Key Hints: shows them, or hides them while they show. */
export function toggleKeyHints() {
  if (keyHintsShown()) hideKeyHints();
  else showKeyHints();
}

/** Show Key Hints as a command runs it: once the palette or the menu it
 * was run from has left (it closes as the command runs, and while it plays
 * its exit it still covers what it leaves). */
export function keyHintsSoon(doc: Document = document) {
  if (keyHintsShown()) return hideKeyHints();
  const win = doc.defaultView;
  if (!win) return;
  win.setTimeout(() => {
    const leaving = doc.querySelector('[data-overlay][data-state="closed"], .palette-backdrop[data-state="closed"]');
    if (leaving) win.setTimeout(() => showKeyHints(doc), exitDuration(doc) + 20);
    else showKeyHints(doc);
  }, 0);
}

const FIELD =
  'input:not([type="checkbox" i]):not([type="radio" i]):not([type="button" i]):not([type="submit" i]):not([type="reset" i]), textarea, select, [contenteditable=""], [contenteditable="true"]';

/** Presses a hint's control: a field takes the keyboard, anything else is
 * clicked (as Enter would, detail 0: a held item asks first). A press that
 * opens a menu or a list labels its items in turn. */
export function pressHint(hint: Hint) {
  hideKeyHints();
  const { el } = hint;
  if (!el.isConnected) return;
  if (el.matches(FIELD)) {
    el.focus();
    return;
  }
  const doc = el.ownerDocument;
  const before = topOverlay(doc);
  el.click();
  doc.defaultView?.setTimeout(() => {
    const after = topOverlay(doc);
    if (after && after !== before && after.querySelector('[role="menu"], [role="listbox"]')) showKeyHints(doc);
  }, 80);
}

/** When the modifier held was last for something under the pointer, and
 * what each window's gesture does then. */
let usedAt = 0;
const usedWatchers = new Set<() => void>();

/** Whether the modifier was used for something since a press at `at`
 * (USED_SLACK_MS before it counting), and not after now (a clock set back). */
const usedSince = (at: number) => usedAt >= at - USED_SLACK_MS && usedAt <= Date.now();

/** The modifier held is for something under the pointer (a ⌘-hover card
 * opening, a terminal's link underlined): no gesture, and the hints go. */
export function modifierUsed() {
  usedAt = Date.now();
  for (const fn of [...usedWatchers]) fn();
}

/** Forgets the last use of the modifier (tests). */
export function resetModifierUse() {
  usedAt = 0;
}

/** The modifier a binding of the hints is, held alone ("cmd") or tapped
 * twice ("cmd cmd"). */
function gestures(bindings: readonly Binding[]): { held: Set<Modifier>; twice: Set<Modifier> } {
  const held = new Set<Modifier>();
  const twice = new Set<Modifier>();
  for (const b of bindings) {
    if (b.command !== KEY_HINTS) continue;
    const g = gestureOf(b.key);
    if (g) (g.double ? twice : held).add(g.modifier);
  }
  return { held, twice };
}

/** The modifier a key press is when no other modifier is held with it. */
function aloneModifier(ev: KeyboardEvent): Modifier | undefined {
  const mod = modifierOfKey(ev.key);
  if (!mod) return undefined;
  const on = { cmd: ev.metaKey, ctrl: ev.ctrlKey, alt: ev.altKey, shift: ev.shiftKey };
  return (Object.keys(on) as Modifier[]).every((m) => m === mod || !on[m]) ? mod : undefined;
}

export interface KeyHintsOptions {
  holdMs?: number;
  /** The bindings in effect (default: the page's). */
  bindings?: () => readonly Binding[];
}

/** Follows the hints' gesture and takes their letters on a window; returns
 * the stop. */
export function installKeyHints(win: Window = window, opts: KeyHintsOptions = {}): () => void {
  const holdMs = opts.holdMs ?? KEY_HINTS_HOLD_MS;
  const bindings = opts.bindings ?? (() => useKeys.getState().effective);
  const doc = win.document;
  // The modifier down alone, and where the pointer was then (where it is
  // first seen, when it has not moved since the page loaded).
  let down: { mod: Modifier; x?: number; y?: number; spoiled: boolean; at: number } | undefined;
  let lastTap: { mod: Modifier; at: number } | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pointer: { x: number; y: number } | undefined;
  // Keys whose press was the hints': their release is taken too.
  const taken = new Set<string>();

  const clearTimer = () => {
    clearTimeout(timer);
    timer = undefined;
  };
  const spoil = () => {
    if (down) down.spoiled = true;
    lastTap = undefined;
    clearTimer();
  };
  const may = () => !keysRecording() && !pendingChord();
  const take = (ev: KeyboardEvent) => {
    ev.preventDefault();
    ev.stopImmediatePropagation();
    taken.add(ev.code);
  };

  /** A key while the hints show; true when it was theirs. */
  const hintKey = (ev: KeyboardEvent): boolean => {
    if (ev.isComposing || modifierOfKey(ev.key)) return false;
    // Escape hides them, before what lies under them (the overlay stack
    // closes them first too: they are on top).
    if (ev.key === 'Escape') {
      hideKeyHints();
      return true;
    }
    // A shortcut goes on as before, and so does any key not a letter.
    if (ev.metaKey || ev.ctrlKey || ev.altKey) {
      hideKeyHints();
      return false;
    }
    const { hints, typed } = useKeyHints.getState();
    if (ev.key === 'Backspace' && typed) {
      useKeyHints.setState({ typed: typed.slice(0, -1) });
      return true;
    }
    const letter = keyName(ev);
    if (!letter || !/^[a-z]$/.test(letter)) {
      hideKeyHints();
      return false;
    }
    const next = typed + letter;
    const matching = hints.filter((h) => h.label.startsWith(next));
    if (!matching.length) {
      hideKeyHints();
      // The second of two letters is the hints' still.
      return !!typed;
    }
    const exact = matching.find((h) => h.label === next);
    if (exact) pressHint(exact);
    else useKeyHints.setState({ typed: next });
    return true;
  };

  const onKeyDown = (ev: KeyboardEvent) => {
    if (keysRecording()) {
      spoil();
      down = undefined;
      return;
    }
    const mod = aloneModifier(ev);
    const shown = keyHintsShown();
    if (mod) {
      if (ev.repeat || down?.mod === mod) return;
      const { held, twice } = gestures(bindings());
      if (!held.has(mod) && !twice.has(mod)) {
        if (modifierOfKey(ev.key) !== 'shift') spoil();
        return;
      }
      if (lastTap?.mod !== mod) lastTap = undefined;
      down = { mod, x: pointer?.x, y: pointer?.y, spoiled: false, at: Date.now() };
      // Pressed again while they show: they go, and this press shows
      // nothing.
      if (shown && held.has(mod)) {
        hideKeyHints();
        down.spoiled = true;
        return;
      }
      if (!held.has(mod) || !may()) return;
      timer = setTimeout(() => {
        timer = undefined;
        // Used for something meanwhile, maybe before this window's listener
        // heard the key go down.
        if (!down || down.spoiled || down.mod !== mod || !may() || usedSince(down.at)) return;
        showKeyHints(doc);
      }, holdMs);
      return;
    }
    if (modifierOfKey(ev.key)) {
      // Another modifier with it: a chord, no gesture.
      spoil();
      return;
    }
    spoil();
    if (shown && hintKey(ev)) take(ev);
  };

  const onKeyUp = (ev: KeyboardEvent) => {
    if (taken.delete(ev.code)) {
      ev.preventDefault();
      ev.stopImmediatePropagation();
      return;
    }
    const mod = modifierOfKey(ev.key);
    if (!mod || down?.mod !== mod) return;
    const d = down;
    down = undefined;
    clearTimer();
    if (d.spoiled || Date.now() - d.at >= GESTURE_TAP_MS) {
      lastTap = undefined;
      return;
    }
    // A tap: twice toggles the hints when that is their key.
    if (!gestures(bindings()).twice.has(mod)) return;
    if (lastTap?.mod === mod && d.at - lastTap.at <= GESTURE_DOUBLE_MS && may()) {
      lastTap = undefined;
      toggleKeyHints();
      return;
    }
    lastTap = { mod, at: Date.now() };
  };

  const onMove = (ev: PointerEvent) => {
    pointer = { x: ev.clientX, y: ev.clientY };
    if (!down || down.spoiled || keyHintsShown()) return;
    if (down.x === undefined || down.y === undefined) {
      down.x = ev.clientX;
      down.y = ev.clientY;
    } else if (Math.hypot(ev.clientX - down.x, ev.clientY - down.y) > KEY_HINTS_MOVE_PX) spoil();
  };
  // A press, the wheel, a resize: what the hints label moves or is pressed.
  const onPress = () => {
    spoil();
    hideKeyHints();
  };
  const onBlur = () => {
    spoil();
    down = undefined;
    hideKeyHints();
  };
  const onUsed = () => {
    spoil();
    hideKeyHints();
  };
  usedWatchers.add(onUsed);
  const offCard = onModifierCard(modifierUsed);

  win.addEventListener('keydown', onKeyDown, true);
  win.addEventListener('keyup', onKeyUp, true);
  win.addEventListener('pointermove', onMove, { capture: true, passive: true });
  win.addEventListener('pointerdown', onPress, true);
  win.addEventListener('wheel', onPress, { capture: true, passive: true });
  win.addEventListener('resize', onPress);
  win.addEventListener('blur', onBlur);
  return () => {
    clearTimer();
    offCard();
    usedWatchers.delete(onUsed);
    hideKeyHints();
    win.removeEventListener('keydown', onKeyDown, true);
    win.removeEventListener('keyup', onKeyUp, true);
    win.removeEventListener('pointermove', onMove, true);
    win.removeEventListener('pointerdown', onPress, true);
    win.removeEventListener('wheel', onPress, true);
    win.removeEventListener('resize', onPress);
    win.removeEventListener('blur', onBlur);
  };
}
