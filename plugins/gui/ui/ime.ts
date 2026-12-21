import { commandWindow } from '@workspace/ui/window';
// Chinese / CJK IME composition isolation for remote GUI program windows
// (docs/features/14-gui-windows.md): uses imeKey() (packages/ui/src/ime.ts) to keep
// IME composition keys strictly separate from raw physical X11 keycodes,
// captures committed Unicode text through a hidden focusable textarea placed
// near the active pointer position, and supports toggling between remote
// dynamic Unicode KeySym injection ('keysym', default) and clipboard-paste
// fallback ('paste') for applications incompatible with synthetic KeySyms.

import { sliceUtf8Head } from '@workspace/client-core/bytes';
import { storage } from '@workspace/client-core/brand';
import { imeKey, trackComposition } from '@workspace/ui/ime';
import { MAX_GUI_IME_TEXT_BYTES } from './clipboard';

export type GuiImeMode = 'keysym' | 'paste';

const IME_MODE_KEY = 'gui.imeMode';

export function loadGuiImeMode(): GuiImeMode {
  return storage.get(IME_MODE_KEY) === 'paste' ? 'paste' : 'keysym';
}

export function saveGuiImeMode(mode: GuiImeMode): void {
  storage.set(IME_MODE_KEY, mode);
}

export interface GuiImeOptions {
  host: HTMLElement;
  canControl: () => boolean;
  mode?: GuiImeMode;
  ariaLabel?: string;
  onCommit: (text: string, mode: GuiImeMode) => void;
}

export class GuiImeController {
  readonly input: HTMLTextAreaElement;
  private mode: GuiImeMode;
  private readonly composition: ReturnType<typeof trackComposition>;
  private readonly lifetime = new AbortController();
  private readonly suppressedCodes = new Set<string>();

  constructor(private readonly o: GuiImeOptions) {
    this.mode = o.mode ?? loadGuiImeMode();
    const el = commandWindow()?.document.createElement('textarea');
    el.className = 'gui-ime-input';
    el.autocomplete = 'off';
    el.autocapitalize = 'off';
    el.spellcheck = false;
    el.tabIndex = 0;
    el.setAttribute('aria-label', o.ariaLabel ?? 'IME input');
    el.setAttribute('autocorrect', 'off');
    el.setAttribute('data-gui-ime', 'true');
    o.host.appendChild(el);
    this.input = el;

    const opts = { signal: this.lifetime.signal };
    this.composition = trackComposition(el, opts);
    el.addEventListener(
      'compositionend',
      ({ data }) => {
        el.value = '';
        if (data) this.commit(data);
      },
      opts,
    );
    el.addEventListener(
      'input',
      (e) => {
        const ie = e as InputEvent;
        if (this.isComposing() || ie.isComposing) return;
        const text = el.value || ie.data || '';
        el.value = '';
        // Paste events belong to GuiClipboardBridge.
        if (!this.composition.consumeEcho(text) && ie.inputType !== 'insertFromPaste') this.commit(text);
      },
      opts,
    );
    el.addEventListener('blur', () => this.reset(), opts);
  }

  getMode(): GuiImeMode {
    return this.mode;
  }

  setMode(mode: GuiImeMode, persist = true): void {
    this.mode = mode;
    if (persist) saveGuiImeMode(mode);
  }

  isComposing(): boolean {
    return this.composition.composing;
  }

  /** Moves the hidden IME textarea near (x, y) in host coordinates and focuses
   * it so the system IME candidate popup appears inside the GUI window. */
  focus(x?: number, y?: number): void {
    if (!this.o.canControl()) return;
    if (x !== undefined && y !== undefined) {
      const w = Math.max(1, this.o.host.clientWidth);
      const h = Math.max(1, this.o.host.clientHeight);
      this.input.style.left = `${Math.max(0, Math.min(w - 1, Math.round(x)))}px`;
      this.input.style.top = `${Math.max(0, Math.min(h - 1, Math.round(y)))}px`;
    }
    this.input.focus({ preventScroll: true });
  }

  /** Returns true when a keydown belongs to an active IME composition
   * (imeKey(e) or active composition session) and must NOT be sent as a raw
   * physical X11 keycode. Records the key code so its matching keyup is also
   * suppressed. */
  shouldIgnoreKeyDown(e: Pick<KeyboardEvent, 'isComposing' | 'keyCode' | 'code'>): boolean {
    if (imeKey(e) || this.isComposing()) {
      if (e.code) this.suppressedCodes.add(e.code);
      return true;
    }
    return false;
  }

  /** Returns true when a keyup belongs to an IME composition or completes a
   * keydown that was suppressed for IME composition. */
  shouldIgnoreKeyUp(e: Pick<KeyboardEvent, 'isComposing' | 'keyCode' | 'code'>): boolean {
    return this.suppressedCodes.delete(e.code) || imeKey(e) || this.isComposing();
  }

  /** Clears stale composition state (e.g. on disconnect or control loss). */
  reset(): void {
    this.composition.reset();
    this.suppressedCodes.clear();
    this.input.value = '';
  }

  dispose(): void {
    this.reset();
    this.lifetime.abort();
    this.input.remove();
  }

  private commit(raw: string): void {
    if (!this.o.canControl()) return;
    const text = sliceUtf8Head(raw, MAX_GUI_IME_TEXT_BYTES);
    if (!text) return;
    this.o.onCommit(text, this.mode);
  }
}
