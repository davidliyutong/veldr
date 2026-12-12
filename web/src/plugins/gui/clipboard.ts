// Bidirectional clipboard bridge for remote GUI program windows
// (docs/features/14-gui-windows.md): gates remote -> local clipboard writes
// through the terminal clipboard policy (web/src/vt/clipboard.ts:
// terminal.programClipboard = auto | ask | off, with CLIP_AUTO_MS user-input
// gating) and forwards local browser/desktop pastes to the remote X11
// CLIPBOARD selection (falling back to Unicode text injection when connected
// to an older GUI helper without clipboard support).

import { getPrefs } from '../../prefs';
import { programClipboard, programClipboardCopied, programCopied, userInput, userRelease } from '../../vt/clipboard';
import { xKeycode } from './keycodes';

/** Max UTF-8 bytes of one clipboard transfer (matches agentproto MAX_GUI_CLIPBOARD_BYTES). */
export const MAX_GUI_CLIPBOARD_BYTES = 48 << 10;
/** Max UTF-8 bytes of one IME/text injection message (matches agentproto MAX_GUI_IME_TEXT_BYTES). */
export const MAX_GUI_IME_TEXT_BYTES = 16 << 10;

export interface GuiCaps {
  clipboard: boolean;
  unicode: boolean;
}

export type GuiClipboardMode = 'keysym' | 'paste';

export interface GuiClipboardOptions {
  machine: string;
  canControl: () => boolean;
  caps: () => GuiCaps;
  send: (cmd: Record<string, unknown>) => void;
}

const encoder = new TextEncoder();

/** Trims text to at most maxBytes UTF-8 bytes without splitting code points. */
export function utf8TrimToBytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || !text) return '';
  if (encoder.encode(text).byteLength <= maxBytes) return text;
  let out = '';
  let used = 0;
  for (const ch of text) {
    const n = encoder.encode(ch).byteLength;
    if (used + n > maxBytes) break;
    out += ch;
    used += n;
  }
  return out;
}

/** Whether a keydown is a remote X11 paste shortcut (Ctrl+V or Shift+Insert). */
export function isRemotePasteShortcut(e: Pick<KeyboardEvent, 'ctrlKey' | 'shiftKey' | 'altKey' | 'metaKey' | 'code'>): boolean {
  if (e.metaKey || e.altKey) return false;
  if (e.ctrlKey && !e.shiftKey && e.code === 'KeyV') return true;
  if (e.shiftKey && !e.ctrlKey && e.code === 'Insert') return true;
  return false;
}

const CTRL_L = xKeycode('ControlLeft') ?? 37;
const KEY_V = xKeycode('KeyV') ?? 55;

export class GuiClipboardBridge {
  constructor(private readonly o: GuiClipboardOptions) {}

  canSyncClipboard(): boolean {
    return this.o.canControl() && this.o.caps().clipboard && getPrefs().programClipboard !== 'off';
  }

  /** Sends committed IME text using the local clipboard policy and helper capabilities. */
  commitIme(text: string, mode: GuiClipboardMode): void {
    if (!this.o.canControl()) return;
    this.recordInput();
    const usePaste = this.canSyncClipboard() && (mode === 'paste' || !this.o.caps().unicode);
    this.o.send({ cmd: 'text', text, mode: usePaste ? 'paste' : 'keysym' });
  }

  /** Records user input into the GUI window so remote clipboard updates
   * triggered in response pass the vt/clipboard.ts automatic gate. */
  recordInput(): void {
    if (this.o.canControl()) userInput();
  }

  /** Records pointer/key release so copy-on-release passes the automatic gate. */
  recordRelease(): void {
    if (this.o.canControl()) userRelease();
  }

  /** Handles an incoming remote X11 CLIPBOARD update (XFIXES). Gated strictly
   * by web/src/vt/clipboard.ts (terminal.programClipboard policy). */
  onRemoteClipboard(text: string): boolean {
    if (!text || !this.o.canControl()) return false;
    return programCopied(this.o.machine, text);
  }

  /** Handles browser `copy` events (e.g. Cmd+C on macOS): writes the recent
   * remote program copy to clipboardData if available, else asks the remote
   * helper for the current X11 CLIPBOARD selection. */
  handleCopyEvent(e: ClipboardEvent): boolean {
    if (!this.o.canControl() || getPrefs().programClipboard === 'off') return false;
    const clip = programClipboard(this.o.machine);
    if (clip && e.clipboardData) {
      e.clipboardData.setData('text/plain', clip);
      e.preventDefault();
      programClipboardCopied(clip);
      return true;
    }
    if (this.o.caps().clipboard) {
      this.o.send({ cmd: 'clipboard_request' });
    }
    return false;
  }

  /** Handles browser `paste` events (e.g. Cmd+V on macOS or Edit -> Paste). */
  handlePasteEvent(e: ClipboardEvent, imeMode: GuiClipboardMode = 'paste'): boolean {
    if (!this.o.canControl()) return false;
    const raw = e.clipboardData?.getData('text/plain');
    if (!raw) return false;
    e.preventDefault();
    return this.pasteText(raw, imeMode);
  }

  /** Pastes local text into the focused remote GUI window. Uses atomic remote
   * clipboard+Ctrl+V when the helper supports X11 CLIPBOARD (and clipboard
   * access is not disabled), falling back to Unicode KeySym injection for
   * older helpers or when clipboard access is off. */
  pasteText(raw: string, imeMode: GuiClipboardMode = 'paste'): boolean {
    if (!this.o.canControl() || !raw) return false;
    this.recordInput();
    if (this.canSyncClipboard()) {
      const text = utf8TrimToBytes(raw, MAX_GUI_CLIPBOARD_BYTES);
      if (!text) return false;
      if (encoder.encode(text).byteLength <= MAX_GUI_IME_TEXT_BYTES) {
        this.o.send({ cmd: 'text', text, mode: 'paste' });
      } else {
        this.o.send({ cmd: 'clipboard', text });
        this.o.send({ cmd: 'key', keycode: CTRL_L, down: true });
        this.o.send({ cmd: 'key', keycode: KEY_V, down: true });
        this.o.send({ cmd: 'key', keycode: KEY_V, down: false });
        this.o.send({ cmd: 'key', keycode: CTRL_L, down: false });
      }
      return true;
    }
    const text = utf8TrimToBytes(raw, MAX_GUI_IME_TEXT_BYTES);
    if (!text) return false;
    this.o.send({ cmd: 'text', text, mode: imeMode === 'paste' ? 'keysym' : imeMode });
    return true;
  }

  /** Syncs the local browser/desktop clipboard to the remote X11 CLIPBOARD
   * before forwarding Ctrl+V / Shift+Insert, gated by programClipboard policy. */
  async syncLocalToRemote(stillCurrent: () => boolean = () => true): Promise<boolean> {
    if (!this.canSyncClipboard()) return false;
    const readText = navigator.clipboard?.readText;
    if (typeof readText !== 'function') return false;
    try {
      const raw = await readText.call(navigator.clipboard);
      if (!raw || !stillCurrent() || !this.canSyncClipboard()) return false;
      const text = utf8TrimToBytes(raw, MAX_GUI_CLIPBOARD_BYTES);
      if (!text) return false;
      this.o.send({ cmd: 'clipboard', text });
      return true;
    } catch {
      return false;
    }
  }

  /** Explicitly pushes text to the remote X11 CLIPBOARD selection without
   * synthesizing a paste keystroke. */
  setRemoteClipboard(raw: string): boolean {
    if (!this.o.canControl() || !this.o.caps().clipboard) return false;
    if (getPrefs().programClipboard === 'off') return false;
    const text = utf8TrimToBytes(raw, MAX_GUI_CLIPBOARD_BYTES);
    if (!text) return false;
    this.o.send({ cmd: 'clipboard', text });
    return true;
  }
}
