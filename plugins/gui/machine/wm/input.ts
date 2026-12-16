// Controller-only input, Caps Lock synchronization, bidirectional clipboard
// routing (with echo suppression) and IME/Unicode text injection.
import type { GUICommand, GUITextMode } from '../../../../backend/shared/proto/agentproto/index.ts';
import { MAX_CLIPBOARD_BYTES, input, type HelperMessage, type Out } from '../helper.ts';
import {
  MAX_IME_TEXT_BYTES,
  UnicodeKeycodePool,
  X11_CAPS_LOCK_KEYCODE,
  X11_CTRL_L_KEYCODE,
  X11_KEY_V_KEYCODE,
  X11_SHIFT_L_KEYCODE,
  asciiKeystrokes,
  textToKeysyms,
} from '../keymap.ts';
import type { Client, Win } from './model.ts';

export interface InputContext {
  readonly wins: ReadonlyMap<number, Win>;
  readonly keymap: UnicodeKeycodePool;
  send(b: Buffer): void;
  now(): number;
  hasClipboard(): boolean;
  hasUnicode(): boolean;
  controller(): Client | null;
}

export class InputRouter {
  /** The display's Lock as this window manager set it (off on a new
   * display, and when an earlier window manager ended: releaseLock). Only
   * it presses Caps Lock on the display: a client's own Caps Lock key is
   * dropped, each key press says whether Caps Lock is on where it was typed
   * (capsLock), and text is typed with the Lock off. */
  private capsLock = false;
  /** The window the Lock was last set in. */
  private capsLockWin = 0;
  private clipboardSeq = 0;
  private clipboardRequest?: { seq: number; client: Client };
  private lastClipboardSent?: { text: string; at: number };

  private readonly ctx: InputContext;

  constructor(ctx: InputContext) {
    this.ctx = ctx;
  }

  clearClipboardRequest(): void {
    this.clipboardRequest = undefined;
  }

  clearClipboardRequestFor(c: Client): void {
    if (this.clipboardRequest?.client === c) this.clipboardRequest = undefined;
  }

  /** Handles Out.Clipboard from the helper: suppresses own-write echoes and
   * forwards genuine clipboard updates or matching requests to the controller. */
  onHelperClipboard(m: Extract<HelperMessage, { t: typeof Out.Clipboard }>): void {
    const controller = this.ctx.controller();
    if (m.seq !== 0) {
      // Tagged messages are write echoes or replies to a clipboard request.
      const request = this.clipboardRequest;
      if (m.seq !== request?.seq) return;
      this.clipboardRequest = undefined;
      if (request.client !== controller) return;
    } else {
      const own = this.lastClipboardSent;
      if (own && m.text === own.text && this.ctx.now() - own.at < 2000) return;
    }
    if (m.text) controller?.event({ ev: 'clipboard', clipboard: { text: m.text } });
  }

  /** Handles a controller-only clipboard write command. */
  handleClipboardSet(cl: Client, text: unknown): void {
    if (!cl.control || !this.ctx.hasClipboard() || typeof text !== 'string') return;
    if (Buffer.byteLength(text, 'utf8') > MAX_CLIPBOARD_BYTES) return;
    this.setRemoteClipboard(text);
  }

  /** Handles a controller-only clipboard read request command. */
  handleClipboardRequest(cl: Client): void {
    if (!cl.control || !this.ctx.hasClipboard()) return;
    const seq = this.nextClipboardSeq();
    this.clipboardRequest = { seq, client: cl };
    this.ctx.send(input.clipboardRequest(seq));
  }

  /** Routes a controller-only window input/focus/close command to the helper. */
  handleWindowInput(cl: Client, m: Win, c: GUICommand): void {
    if (!cl.control) return; // input is the controller's
    const x = c.x ?? 0;
    const y = c.y ?? 0;
    switch (c.cmd) {
      case 'focus':
        this.ctx.send(input.focus(m.id));
        return;
      case 'close':
        this.ctx.send(input.close(m.id));
        return;
      case 'pointer':
        this.ctx.send(input.pointer(m.id, x, y));
        return;
      case 'button':
        this.ctx.send(input.button(m.id, x, y, c.button ?? 0, !!c.down));
        return;
      case 'wheel':
        this.ctx.send(input.wheel(m.id, x, y, c.dx ?? 0, c.dy ?? 0));
        return;
      case 'key': {
        const k = c.keycode ?? 0;
        if (k < 8 || k > 255 || k === X11_CAPS_LOCK_KEYCODE) return;
        if (c.down && c.capsLock !== undefined) this.setCapsLock(m.id, c.capsLock);
        this.ctx.send(input.key(m.id, k, !!c.down));
        return;
      }
      case 'text': {
        const text = c.text;
        if (typeof text !== 'string' || text.length === 0) return;
        if (Buffer.byteLength(text, 'utf8') > MAX_IME_TEXT_BYTES) return;
        this.injectText(m.id, text, c.mode);
        return;
      }
    }
  }

  /** Turns the display's Lock off before an orderly end, so that the next
   * window manager on the display finds it as it assumes. Without a window
   * left to type in it stays. */
  releaseLock(): void {
    if (!this.capsLock) return;
    const win = this.ctx.wins.has(this.capsLockWin) ? this.capsLockWin : this.ctx.wins.keys().next().value;
    if (win !== undefined) this.setCapsLock(win, false);
  }

  private nextClipboardSeq(): number {
    this.clipboardSeq = (this.clipboardSeq + 1) >>> 0;
    if (this.clipboardSeq === 0) this.clipboardSeq = 1;
    return this.clipboardSeq;
  }

  private setRemoteClipboard(text: string): void {
    const seq = this.nextClipboardSeq();
    this.clipboardRequest = undefined;
    this.lastClipboardSent = { text, at: this.ctx.now() };
    this.ctx.send(input.clipboardSet(seq, text));
  }

  /** Sets the display's Lock by a press and release of Caps Lock, which
   * toggles it on the display's US layout, typed in window win: the helper
   * sends keys to a window it manages. */
  private setCapsLock(win: number, on: boolean): void {
    if (this.capsLock === on) return;
    this.ctx.send(input.key(win, X11_CAPS_LOCK_KEYCODE, true));
    this.ctx.send(input.key(win, X11_CAPS_LOCK_KEYCODE, false));
    this.capsLock = on;
    this.capsLockWin = win;
  }

  private sendClipboardPaste(winId: number, text: string): void {
    this.setRemoteClipboard(text);
    this.ctx.send(input.key(winId, X11_CTRL_L_KEYCODE, true));
    this.ctx.send(input.key(winId, X11_KEY_V_KEYCODE, true));
    this.ctx.send(input.key(winId, X11_KEY_V_KEYCODE, false));
    this.ctx.send(input.key(winId, X11_CTRL_L_KEYCODE, false));
  }

  /** Injects committed IME/Unicode text into winId:
   * - mode === 'paste' (when helper supports Clipboard): sets CLIPBOARD + Ctrl+V
   * - default 'keysym' (when helper supports UnicodeKeymap): dynamic KeySym keycode pool
   * - omitted mode allows paste fallback when only Clipboard is available
   * - when neither the selected mode nor KeySyms can be used: physical ASCII */
  private injectText(winId: number, text: string, mode?: GUITextMode): void {
    if (this.ctx.hasClipboard() && (mode === 'paste' || (mode === undefined && !this.ctx.hasUnicode()))) {
      this.sendClipboardPaste(winId, text);
      return;
    }
    // The text is typed as it is: the Lock would change the case of its
    // letters. The next key press sets it again.
    this.setCapsLock(winId, false);
    if (this.ctx.hasUnicode()) {
      for (const ks of textToKeysyms(text)) {
        const { keycode, remap } = this.ctx.keymap.allocate(ks);
        if (remap) this.ctx.send(input.keysymMap(keycode, ks));
        this.ctx.send(input.key(winId, keycode, true));
        this.ctx.send(input.key(winId, keycode, false));
      }
      return;
    }
    // Explicit keysym mode must not touch the clipboard, even on a clipboard-only helper.
    for (const stroke of asciiKeystrokes(text)) {
      if (stroke.shift) this.ctx.send(input.key(winId, X11_SHIFT_L_KEYCODE, true));
      this.ctx.send(input.key(winId, stroke.keycode, true));
      this.ctx.send(input.key(winId, stroke.keycode, false));
      if (stroke.shift) this.ctx.send(input.key(winId, X11_SHIFT_L_KEYCODE, false));
    }
  }
}
