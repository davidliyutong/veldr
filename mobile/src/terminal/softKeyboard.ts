// The phone's keyboard on the terminal's hidden textarea, ahead of the
// pane's own handlers (web/src/vt/pane/inputController.ts, which take a
// desktop keyboard's keys, input methods and pastes): every key goes to the
// terminal's encoder as a key event (web/src/vt/input.ts), so the program
// gets the bytes its modes ask for, whatever the keyboard reports.
//
//   - A key a soft keyboard sends without its physical key (iOS's `code` is
//     empty) is given the US layout's key that types it, or, for a character
//     no such key types, is typed as text.
//   - While the key bar holds a modifier (Ctrl, Alt, Shift), the next key
//     or character typed goes with it, and a modifier held once lets go.
//   - Text inserted without a key (`beforeinput`: a keyboard that reports no
//     keys, a prediction, a dictation) is typed, a line break is Enter, a
//     deletion Backspace or Delete; the textarea keeps nothing, so the
//     keyboard has nothing to correct or replace.
//   - An input method's composition is the pane's (only the committed text
//     is typed); what a keyboard inserts again right after the commit is
//     not typed twice.
//   - A desktop keyboard's keys (a physical `code`) go to the pane as on
//     the desktop.
import type { TermPane } from '../../../web/src/vt/pane.ts';
import { barKeyInput, charKeyEvent, type StickyModifiers } from './keys.ts';
import type { BarKeyEvent } from './keybar.ts';

/** The physical key of a named key a soft keyboard sends without one. */
const NAMED: Readonly<Record<string, string>> = {
  Backspace: 'Backspace',
  Enter: 'Enter',
  Tab: 'Tab',
  Escape: 'Escape',
  Delete: 'Delete',
  ArrowLeft: 'ArrowLeft',
  ArrowRight: 'ArrowRight',
  ArrowUp: 'ArrowUp',
  ArrowDown: 'ArrowDown',
  Home: 'Home',
  End: 'End',
  PageUp: 'PageUp',
  PageDown: 'PageDown',
};

/** What a keyboard inserts again this soon after a composition's commit is
 * the commit itself. */
export const COMMIT_ECHO_MS = 80;

export interface SoftKeyboardHost {
  /** The pane the keys go to (undefined while it is being made). */
  pane(): TermPane | undefined;
  readonly mods: StickyModifiers;
  /** A key went to the program (to bring the cursor into view). */
  onKey?(): void;
}

const oneChar = (s: string) => [...s].length === 1;

/** Installs the handlers on the terminal's textarea; returns their removal. */
export function installSoftKeyboard(ta: HTMLTextAreaElement, h: SoftKeyboardHost): () => void {
  const ctl = new AbortController();
  const opts = { capture: true, signal: ctl.signal };
  let composing = false;
  let commit = { text: '', at: 0 };

  /** Sends a key event with the modifiers held; whether it sent anything. */
  const sendKey = (e: BarKeyEvent): boolean => {
    const pane = h.pane();
    const k = barKeyInput(e, h.mods.held());
    if (!pane || !k) return false;
    const sent = pane.key(k);
    h.mods.consume();
    if (sent) h.onKey?.();
    return sent;
  };

  /** Types text: a character a US layout's key types as that key (with the
   * modifiers held), anything else as text, as an input method commits it. */
  const typeText = (text: string): void => {
    const pane = h.pane();
    if (!pane || !text) return;
    const e = oneChar(text) ? charKeyEvent(text) : undefined;
    if (e && sendKey(e)) return;
    h.mods.consume();
    pane.type(text);
    h.onKey?.();
  };

  const swallow = (ev: Event) => {
    ev.preventDefault();
    ev.stopImmediatePropagation();
  };

  ta.addEventListener(
    'keydown',
    (ev) => {
      if (ev.isComposing || ev.keyCode === 229 || composing || ev.metaKey) return;
      const soft = !ev.code || ev.code === 'Unidentified';
      if (!soft && !h.mods.any()) return; // a desktop keyboard: the pane's
      const code = soft ? NAMED[ev.key] : ev.code;
      if (code) {
        const e: BarKeyEvent = { key: ev.key, code, ctrlKey: ev.ctrlKey, altKey: ev.altKey, shiftKey: ev.shiftKey };
        if (sendKey(e)) swallow(ev);
        return;
      }
      if (!oneChar(ev.key)) return;
      const e = charKeyEvent(ev.key);
      if (e && !soft) {
        // A desktop keyboard's character with a modifier held on the bar.
        if (sendKey({ ...e, code: ev.code, ctrlKey: ev.ctrlKey, altKey: ev.altKey, shiftKey: ev.shiftKey })) swallow(ev);
        return;
      }
      swallow(ev);
      typeText(ev.key);
    },
    opts,
  );

  ta.addEventListener('compositionstart', () => void (composing = true), opts);
  ta.addEventListener(
    'compositionend',
    (ev) => {
      composing = false;
      commit = { text: ev.data ?? '', at: performance.now() };
    },
    opts,
  );

  ta.addEventListener(
    'beforeinput',
    (ev) => {
      const ie = ev as InputEvent;
      if (ie.isComposing || composing) return;
      const data = ie.data ?? '';
      switch (ie.inputType) {
        case 'insertText':
        case 'insertReplacementText': {
          const text = data || ie.dataTransfer?.getData('text/plain') || '';
          swallow(ev);
          if (text && text === commit.text && performance.now() - commit.at < COMMIT_ECHO_MS) return;
          typeText(text);
          return;
        }
        case 'insertLineBreak':
        case 'insertParagraph':
          swallow(ev);
          sendKey({ key: 'Enter', code: 'Enter' });
          return;
        case 'deleteContentBackward':
          swallow(ev);
          sendKey({ key: 'Backspace', code: 'Backspace' });
          return;
        case 'deleteContentForward':
          swallow(ev);
          sendKey({ key: 'Delete', code: 'Delete' });
          return;
        case 'deleteWordBackward':
          swallow(ev);
          sendKey({ key: 'Backspace', code: 'Backspace', altKey: true });
          return;
        case 'insertFromPaste':
        case 'insertFromDrop':
          // The pane's paste handler takes the clipboard's text.
          return;
        case 'insertCompositionText':
        case 'insertFromComposition':
        case 'deleteCompositionText':
          return;
        default:
          // Undo, formatting and the like: nothing for a terminal.
          if (ev.cancelable) ev.preventDefault();
      }
    },
    opts,
  );

  return () => ctl.abort();
}
