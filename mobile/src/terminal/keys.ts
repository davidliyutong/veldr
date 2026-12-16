// Keys the phone's page sends itself (the bar's, and a character its
// keyboard typed while a modifier is held on the bar) as the key events a
// keyboard would send, for the terminal's encoder (packages/terminal/src/vt/input.ts
// keyInput, then libghostty-vt): the program gets the bytes its modes ask for
// (application cursor keys, the kitty keyboard protocol), as from a desktop
// keyboard. Also the bar's modifiers held on screen and a held key's repeat.
import { keyInput, usChar, usKey, type KeyLike } from '@workspace/terminal/vt/input';
import type { KeyInput } from '@workspace/terminal/vt/terminal';
import type { BarKeyEvent, Modifier } from './keybar.ts';

/** The bar's modifiers held now. */
export interface HeldModifiers {
  readonly ctrl: boolean;
  readonly alt: boolean;
  readonly shift: boolean;
}

export const NO_MODIFIERS: HeldModifiers = { ctrl: false, alt: false, shift: false };

/** A key event with the held modifiers added: Shift turns a character into
 * the one Shift types on its key. */
export function withModifiers(e: BarKeyEvent, held: HeldModifiers): KeyLike {
  let key = e.key;
  if (held.shift && !e.shiftKey && [...key].length === 1) key = usChar(e.code, true) ?? key.toUpperCase();
  return {
    key,
    code: e.code,
    shiftKey: !!e.shiftKey || held.shift,
    ctrlKey: !!e.ctrlKey || held.ctrl,
    altKey: !!e.altKey || held.alt,
    metaKey: false,
    repeat: false,
    isComposing: false,
    keyCode: 0,
  };
}

/** The encoder's key for a key event of the page's, with the held
 * modifiers; Alt is always Alt (Meta), never Option typing characters. */
export function barKeyInput(e: BarKeyEvent, held: HeldModifiers = NO_MODIFIERS, repeat = false): KeyInput | undefined {
  return keyInput({ ...withModifiers(e, held), repeat }, { mac: false });
}

/** A character the phone's keyboard typed, as the key event of the US
 * layout's key that types it; undefined for one no such key types (other
 * scripts), which goes as text. */
export function charKeyEvent(ch: string): BarKeyEvent | undefined {
  const k = usKey(ch);
  return k ? { key: ch, code: k.code, ...(k.shift ? { shiftKey: true } : {}) } : undefined;
}

/** What a tap on a modifier does: off → once (for the next key), once → off,
 * or locked when tapped again soon after; locked → off. */
export type ModifierState = 'off' | 'once' | 'locked';

/** Two taps of a modifier this close lock it. */
export const DOUBLE_TAP_MS = 350;

/** The bar's modifiers held on screen. */
export class StickyModifiers {
  private readonly state: Record<Modifier, ModifierState> = { ctrl: 'off', alt: 'off', shift: 'off' };
  private readonly lastTap: Partial<Record<Modifier, number>> = {};
  private readonly fns = new Set<() => void>();
  private readonly now: () => number;

  constructor(now: () => number = () => Date.now()) {
    this.now = now;
  }

  get(mod: Modifier): ModifierState {
    return this.state[mod];
  }

  /** The modifiers held for the next key. */
  held(): HeldModifiers {
    return { ctrl: this.state.ctrl !== 'off', alt: this.state.alt !== 'off', shift: this.state.shift !== 'off' };
  }

  /** Whether any is held. */
  any(): boolean {
    return this.state.ctrl !== 'off' || this.state.alt !== 'off' || this.state.shift !== 'off';
  }

  tap(mod: Modifier): void {
    const at = this.now();
    const last = this.lastTap[mod];
    this.lastTap[mod] = at;
    const s = this.state[mod];
    if (s === 'off') this.set(mod, 'once');
    else if (s === 'once' && last !== undefined && at - last <= DOUBLE_TAP_MS) this.set(mod, 'locked');
    else this.set(mod, 'off');
  }

  /** A key went with the modifiers: those held once are let go. */
  consume(): void {
    for (const mod of ['ctrl', 'alt', 'shift'] as const) if (this.state[mod] === 'once') this.set(mod, 'off');
  }

  /** Lets go of every modifier. */
  reset(): void {
    for (const mod of ['ctrl', 'alt', 'shift'] as const) this.set(mod, 'off');
  }

  /** Calls fn on every change; returns the stop. */
  readonly subscribe = (fn: () => void): (() => void) => {
    this.fns.add(fn);
    return () => void this.fns.delete(fn);
  };

  private set(mod: Modifier, s: ModifierState): void {
    if (this.state[mod] === s) return;
    this.state[mod] = s;
    for (const fn of [...this.fns]) fn();
  }
}

/** A held key repeats after this long, as a keyboard's does… */
export const REPEAT_DELAY_MS = 400;
/** …first this often, faster with each repeat down to REPEAT_MIN_MS. */
export const REPEAT_START_MS = 110;
export const REPEAT_MIN_MS = 35;

/** How long after the n-th repeat (0 the first) the next one comes. */
export function repeatInterval(n: number): number {
  return Math.max(REPEAT_MIN_MS, Math.round(REPEAT_START_MS * 0.85 ** n));
}

/** Fires fire now and, while held, again after REPEAT_DELAY_MS, then
 * faster; returns the release. */
export function holdToRepeat(fire: (repeat: boolean) => void): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let n = 0;
  const next = (ms: number) => {
    timer = setTimeout(() => {
      fire(true);
      if (timer !== undefined) next(repeatInterval(n++));
    }, ms);
  };
  fire(false);
  next(REPEAT_DELAY_MS);
  return () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  };
}
