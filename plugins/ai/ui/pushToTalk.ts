import { commandWindow, isTag } from '@workspace/ui/window';
// Push-to-talk: the keys of the command ai.pushToTalk (keybindings.ts),
// wherever the keyboard is in the page (editors and composers included),
// seen before anything else on the window's capture phase:
// - a modifier held alone ("alt", the default: Option/Alt held for
//   GESTURE_HOLD_MS with no other key, wheel or click) listens while it is
//   held; letting it go pauses;
// - a modifier tapped twice ("alt alt") starts listening, which goes on
//   until the modifier is tapped once more (or Enter, or the HUD's Pause);
// - a key ("cmd+shift+space") held longer than KEY_HOLD_MS listens while it
//   is held; pressed briefly it starts listening until it is pressed again.
//   Its presses never reach the terminal or the editor. A chord of several
//   strokes is keymap.ts's (from editors and fields too, handleFieldChord),
//   and so is a key a browser pane forwards: it runs the command, which
//   starts or pauses.
// A key pressed or a modifier tapped twice while dictation listens (started
// any way) pauses it. Esc while a key is held ends the dictation. Nothing
// starts in a password field, a modifier combined with another key, a click
// or the wheel stays a normal Alt/Option key (Meta in terminals), and the
// window losing the focus lets a held key go. While keys are recorded
// (keymap.ts recordKeys: a shortcut recorder has the keyboard) it leaves
// them alone, takes and starts nothing, and lets a held key go.
import { create } from 'zustand';
import { host } from '@host/desktop';
import { useKeys, type Binding } from '@host/keybindings';
import { applies, keyContext, keysRecording, pendingChord, type KeyContext } from '@host/keymap';
import {
  GESTURE_DOUBLE_MS,
  GESTURE_HOLD_MS,
  GESTURE_TAP_MS,
  modifierOfKey,
  parseKeys,
  strokeOf,
  type Modifier,
} from '@workspace/input/keys';

/** The command whose keys push-to-talk follows. */
export const PUSH_TO_TALK = 'ai.pushToTalk';

/** A key held at least this long listens only while held; a shorter press
 * starts listening until the key is pressed again. */
export const KEY_HOLD_MS = 400;

export interface PushToTalkOptions {
  /** How long a modifier is held alone before it listens. */
  holdMs?: number;
  /** The bindings in effect (default: the page's). */
  bindings?: () => readonly Binding[];
  isEnabled: () => boolean;
  /** Whether dictation listens now: a key pressed then pauses it. */
  isListening?: () => boolean;
  onStart: () => void;
  onStop: () => void;
  onCancel: () => void;
  target?: Window;
}

/** What push-to-talk does now, for the HUD's hint: a key held ("held"),
 * listening until a key is pressed again ("latched"), with that key. */
export const usePushToTalk = create<{ mode?: 'held' | 'latched'; key?: string }>(() => ({}));

function isPasswordInputFocused(): boolean {
  if (typeof commandWindow()?.document === 'undefined') return false;
  const el = commandWindow()?.document.activeElement;
  return isTag(el, 'input') && el.type.toLowerCase() === 'password';
}

/** Where the keyboard is, as keymap.ts names it. */
function context(): KeyContext {
  if (keyContext() === 'dialog') return 'dialog';
  const el = typeof commandWindow()?.document === 'undefined' ? null : commandWindow()?.document.activeElement;
  return el?.closest?.('.term-host') ? 'shell' : 'terminal';
}

/** The modifier a key press is when no other modifier is held with it. */
function aloneModifier(ev: KeyboardEvent): Modifier | undefined {
  const mod = modifierOfKey(ev.key);
  if (!mod) return undefined;
  const held = { cmd: ev.metaKey, ctrl: ev.ctrlKey, alt: ev.altKey, shift: ev.shiftKey };
  return (Object.keys(held) as Modifier[]).every((m) => m === mod || !held[m]) ? mod : undefined;
}

/** A key held: a modifier held alone, or a binding's key with its
 * modifiers; started when this press started listening (else it paused). */
type Held =
  | { kind: 'hold'; mod: Modifier; key: string }
  | { kind: 'key'; key: string; code: string; mods: readonly Modifier[]; at: number; started: boolean };

export function installPushToTalk(opts: PushToTalkOptions): () => void {
  const win = opts.target ?? commandWindow();
  const holdMs = opts.holdMs ?? GESTURE_HOLD_MS;
  const bindings = opts.bindings ?? (() => useKeys.getState().effective);
  const listening = opts.isListening ?? (() => false);

  // A modifier down alone, spoiled once anything else happens while it is.
  let down: { mod: Modifier; at: number; spoiled: boolean } | undefined;
  // The last tap of a modifier alone, for a second one.
  let lastTap: { mod: Modifier; at: number } | undefined;
  let held: Held | undefined;
  // Listening until the key is pressed again: a key, or a modifier tapped
  // twice (tapped once more ends it).
  let latched: { key: string; mod?: Modifier } | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  // A key whose press was push-to-talk's, let go after its modifier: its
  // own release is taken too.
  let swallowUp: string | undefined;

  const show = () => {
    const live = held?.kind === 'hold' || (held?.kind === 'key' && held.started);
    const mode = live ? ('held' as const) : latched ? ('latched' as const) : undefined;
    const key = live ? held!.key : latched?.key;
    const cur = usePushToTalk.getState();
    if (cur.mode !== mode || cur.key !== key) usePushToTalk.setState({ mode, key });
  };

  /** The keys of push-to-talk that apply where the keyboard is now. */
  const keys = (): string[] => {
    const ctx = context();
    return bindings()
      .filter((b) => b.command === PUSH_TO_TALK && applies(b.when, ctx))
      .map((b) => b.key);
  };

  const may = () => !keysRecording() && !isPasswordInputFocused() && opts.isEnabled();

  const clearTimer = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  const spoil = () => {
    if (down) down.spoiled = true;
    lastTap = undefined;
    clearTimer();
  };

  /** Lets a held key go: listening pauses unless a short press of a key
   * latched it. */
  const release = () => {
    const h = held;
    held = undefined;
    if (!h) return;
    if (h.kind === 'hold') {
      opts.onStop();
    } else if (h.started) {
      if (Date.now() - h.at >= KEY_HOLD_MS) opts.onStop();
      else latched = { key: h.key };
    }
    show();
  };

  const stopAll = () => {
    clearTimer();
    down = undefined;
    lastTap = undefined;
    swallowUp = undefined;
    release();
  };

  /** A press of a modifier tapped twice: listening starts, or stops. */
  const doubleTap = (mod: Modifier, key: string) => {
    if (listening()) {
      latched = undefined;
      opts.onStop();
    } else {
      latched = { key, mod };
      opts.onStart();
    }
    show();
  };

  const onKeyDown = (ev: KeyboardEvent) => {
    // The recorder's keys: nothing goes on.
    if (keysRecording()) return stopAll();
    // Pressed again: its next release is this press's.
    if (ev.code === swallowUp) swallowUp = undefined;
    if (ev.key === 'Escape' && held && (held.kind === 'hold' || held.started)) {
      ev.preventDefault();
      ev.stopPropagation();
      clearTimer();
      held = undefined;
      latched = undefined;
      down = undefined;
      show();
      opts.onCancel();
      return;
    }
    // A held key's repeats are push-to-talk's too.
    if (held?.kind === 'key' && ev.code === held.code) {
      ev.preventDefault();
      ev.stopPropagation();
      return;
    }

    const mod = modifierOfKey(ev.key);
    if (mod) {
      if (ev.repeat || down?.mod === mod) return;
      const alone = aloneModifier(ev);
      // With another modifier held: a chord, no gesture.
      if (!alone) return spoil();
      if (lastTap?.mod !== alone) lastTap = undefined;
      down = { mod: alone, at: Date.now(), spoiled: false };
      if (!keys().includes(alone) || !may()) return;
      timer = setTimeout(() => {
        timer = undefined;
        if (!down || down.spoiled || down.mod !== alone || !may()) return;
        held = { kind: 'hold', mod: alone, key: alone };
        latched = undefined;
        show();
        opts.onStart();
      }, holdMs);
      return;
    }

    // Any other key while a modifier is down makes it a normal chord.
    spoil();
    const stroke = strokeOf(ev);
    if (!stroke || pendingChord() || !keys().includes(stroke) || !may()) return;
    ev.preventDefault();
    ev.stopPropagation();
    if (ev.repeat) return;
    const mods = parseKeys(stroke)[0];
    const strokeMods = (['cmd', 'ctrl', 'alt', 'shift'] as const).filter((m) => mods[m]);
    if (listening()) {
      // Pressed while listening: it pauses, and letting it go does nothing.
      latched = undefined;
      held = { kind: 'key', key: stroke, code: ev.code, mods: strokeMods, at: Date.now(), started: false };
      opts.onStop();
    } else {
      latched = undefined;
      held = { kind: 'key', key: stroke, code: ev.code, mods: strokeMods, at: Date.now(), started: true };
      opts.onStart();
    }
    show();
  };

  const onKeyUp = (ev: KeyboardEvent) => {
    if (keysRecording()) return stopAll();
    const mod = modifierOfKey(ev.key);
    if (swallowUp !== undefined && ev.code === swallowUp) {
      swallowUp = undefined;
      ev.preventDefault();
      ev.stopPropagation();
      return;
    }
    if (held?.kind === 'key') {
      // The key let go, or one of its modifiers (macOS sends no key up for
      // a key let go while Cmd is down).
      if (ev.code === held.code) {
        ev.preventDefault();
        ev.stopPropagation();
        release();
      } else if (mod && held.mods.includes(mod)) {
        swallowUp = held.code;
        release();
      }
      return;
    }
    if (!mod) return;
    if (held?.kind === 'hold' && held.mod === mod) {
      down = undefined;
      release();
      return;
    }
    const d = down;
    if (!d || d.mod !== mod) return;
    down = undefined;
    clearTimer();
    const now = Date.now();
    if (d.spoiled || now - d.at >= GESTURE_TAP_MS) {
      lastTap = undefined;
      return;
    }
    // A tap: once more after a double tap ends its listening.
    if (latched?.mod === mod) {
      latched = undefined;
      show();
      if (listening()) {
        lastTap = undefined;
        opts.onStop();
        return;
      }
    }
    const twice = `${mod} ${mod}`;
    if (lastTap?.mod === mod && d.at - lastTap.at <= GESTURE_DOUBLE_MS && keys().includes(twice) && may()) {
      lastTap = undefined;
      doubleTap(mod, twice);
      return;
    }
    lastTap = { mod, at: now };
  };

  // Alt+wheel (Windows/Linux swipe) and Option+click/drag are no gesture.
  const onPointer = () => spoil();

  const onBlur = () => stopAll();

  const onVisibility = () => {
    if (typeof commandWindow()?.document !== 'undefined' && commandWindow()?.document.hidden) stopAll();
  };

  win.addEventListener('keydown', onKeyDown, true);
  win.addEventListener('keyup', onKeyUp, true);
  win.addEventListener('wheel', onPointer, { capture: true, passive: true });
  win.addEventListener('pointerdown', onPointer, true);
  win.addEventListener('mousedown', onPointer, true);
  win.addEventListener('blur', onBlur);
  if (typeof commandWindow()?.document !== 'undefined') commandWindow()?.document.addEventListener('visibilitychange', onVisibility);
  // A browser pane's keys reach the page only as Cmd's or Alt's release.
  const offWebviewKeyUp = host().browser.onKeyUp((key) => {
    const mod = modifierOfKey(key);
    if (!mod) return;
    if (down?.mod === mod) down = undefined;
    if (held?.kind === 'hold' ? held.mod === mod : held?.mods.includes(mod)) release();
  });

  return () => {
    clearTimer();
    held = undefined;
    latched = undefined;
    show();
    win.removeEventListener('keydown', onKeyDown, true);
    win.removeEventListener('keyup', onKeyUp, true);
    win.removeEventListener('wheel', onPointer, true);
    win.removeEventListener('pointerdown', onPointer, true);
    win.removeEventListener('mousedown', onPointer, true);
    win.removeEventListener('blur', onBlur);
    if (typeof commandWindow()?.document !== 'undefined') commandWindow()?.document.removeEventListener('visibilitychange', onVisibility);
    offWebviewKeyUp();
  };
}
