import { mainWindow } from '@workspace/client-core/window';
// Keyboard encoding, IME composition/preedit overlay, clipboard copy/paste,
// hidden textarea placement, and focus tracking for TermPane.

import type { Appearance } from '../appearance';
import { isCjkText } from '../../fonts';
import type { Metrics } from '../atlas';
import { forgetProgramClipboard, programClipboard, programClipboardCopied } from '../clipboard';
import { isMac, keyInput } from '../input';
import type { Frame, Terminal } from '../terminal';
import type { PaneOptions } from './types';

export interface PaneInputHost {
  readonly host: HTMLElement;
  readonly textarea: HTMLTextAreaElement;
  readonly o: PaneOptions;
  getTerm(): Terminal | undefined;
  getFrame(): Frame;
  getMetrics(): Metrics | undefined;
  getAppearance(): Appearance;
  getDpr(): number;
  getScrollOffsetPx(): number;
  getStream(): number | undefined;
  flushHistory(): void;
  send(bytes: Uint8Array, user?: boolean): void;
  paste(text: string, o?: { safeNewlines?: boolean }): void;
  type(text: string): void;
  selectAll(): void;
  hideMath(): void;
  onFocusTransition(focused: boolean): void;
  schedule(): void;
}

export class PaneInputController {
  focused = false;
  private composing = false;
  private readonly preedit: HTMLDivElement;
  private lastTaLeft = '';
  private lastTaTop = '';
  private lastTaHeight = '';

  constructor(private readonly h: PaneInputHost) {
    this.preedit = (this.h.host.ownerDocument ?? mainWindow().document).createElement('div');
    this.preedit.className = 'term-compose';
    h.host.appendChild(this.preedit);
  }

  install(signal: AbortSignal) {
    const ta = this.h.textarea;
    ta.addEventListener('keydown', this.onKeyDown, { signal });
    ta.addEventListener('keyup', this.onKeyUp, { signal });
    ta.addEventListener('compositionstart', this.onComposition, { signal });
    ta.addEventListener('compositionupdate', this.onComposition, { signal });
    ta.addEventListener('compositionend', this.onCompositionEnd, { signal });
    ta.addEventListener('input', this.onInput, { signal });
    ta.addEventListener('paste', this.onPaste, { signal });
    ta.addEventListener('copy', this.onCopy, { signal });
    ta.addEventListener('focus', this.onFocusChange, { signal });
    ta.addEventListener('blur', this.onFocusChange, { signal });
    const win = ta.ownerDocument?.defaultView ?? mainWindow();
    win.addEventListener('focus', this.onFocusChange, { signal });
    win.addEventListener('blur', this.onFocusChange, { signal });
    this.focused = this.isFocused();
  }

  isFocused(): boolean {
    const doc = this.h.textarea.ownerDocument ?? mainWindow()?.document;
    return doc.activeElement === this.h.textarea && doc.hasFocus();
  }

  focus() {
    const wasFocused = this.focused;
    this.h.textarea.focus({ preventScroll: true });
    this.onFocusChange();
    // Explicitly focusing an already-focused terminal (e.g. clicking an Inbox
    // item or clicking inside it after a turn completes) flushes focus so the
    // hub marks any newly finished turn seen without resending VT focus-in.
    const stream = this.h.getStream();
    if (wasFocused && this.focused && stream !== undefined) {
      this.h.o.connection.focus(stream, true);
    }
  }

  onFocusChange = () => {
    const f = this.isFocused();
    if (f === this.focused) return;
    this.focused = f;
    if (!f) this.showPreedit('');
    this.h.onFocusTransition(f);
  };

  /** Keeps the hidden textarea at the cursor, where input methods show their candidates. */
  placeTextarea() {
    const m = this.h.getMetrics();
    if (!m) return;
    const dpr = this.h.getDpr();
    const c = this.h.getFrame().cursor;
    const left = `${(c.x * m.cw) / dpr}px`;
    const top = `${(c.y * m.ch - this.h.getScrollOffsetPx()) / dpr}px`;
    const height = `${m.ch / dpr}px`;
    if (left !== this.lastTaLeft) {
      this.lastTaLeft = left;
      this.h.textarea.style.left = left;
    }
    if (top !== this.lastTaTop) {
      this.lastTaTop = top;
      this.h.textarea.style.top = top;
    }
    if (height !== this.lastTaHeight) {
      this.lastTaHeight = height;
      this.h.textarea.style.height = height;
    }
  }

  /** Copies the selection (the menu's Copy). */
  copySelection() {
    this.h.flushHistory();
    const text = this.h.getTerm()?.selectionText();
    if (text) void navigator.clipboard?.writeText(text).catch(() => {});
  }

  pasteClipboard() {
    void navigator.clipboard
      ?.readText()
      .then((text) => this.h.paste(text))
      .catch(() => {});
  }

  dispose() {
    this.preedit.remove();
  }

  private onKeyDown = (ev: KeyboardEvent) => {
    this.h.hideMath();
    if (this.h.o.appKey(ev)) {
      ev.preventDefault();
      return;
    }
    if (isMac && ev.metaKey && !ev.ctrlKey && !ev.altKey && !ev.shiftKey && (ev.key ?? '').toLowerCase() === 'a') {
      ev.preventDefault();
      this.h.selectAll();
      return;
    }
    const term = this.h.getTerm();
    const k = keyInput(ev, { optionIsMeta: this.h.getAppearance().optionIsMeta });
    if (!k || !term) return;
    const bytes = term.encodeKey(k);
    if (!bytes.length) return;
    // Consumed here: no keypress or input event follows.
    ev.preventDefault();
    forgetProgramClipboard();
    // Typing ends a selection, as in Ghostty (marks only affected rows dirty).
    if (term.hasSelection) {
      term.clearSelection();
      this.h.schedule();
    }
    this.h.send(bytes);
  };

  private onKeyUp = (ev: KeyboardEvent) => {
    const term = this.h.getTerm();
    const k = keyInput(ev, { optionIsMeta: this.h.getAppearance().optionIsMeta });
    if (!k || !term) return;
    // Only programs that asked for releases (kitty's flags) get bytes.
    this.h.send(term.encodeKey({ ...k, action: 'release' }), false);
  };

  private onComposition = (ev: CompositionEvent) => {
    this.composing = true;
    this.showPreedit(ev.data ?? '');
  };

  /** Shows the composed text over the cells at the cursor, in the terminal's
   * font and colors; the program gets only the committed text. */
  private showPreedit(text: string) {
    const el = this.preedit;
    const m = this.h.getMetrics();
    if (!text || !m) {
      el.style.display = 'none';
      el.textContent = '';
      return;
    }
    const dpr = this.h.getDpr();
    const c = this.h.getFrame().cursor;
    const a = this.h.getAppearance();
    el.textContent = text;
    const family = m.cjkFamily && isCjkText(text) ? m.cjkFamily : m.family;
    Object.assign(el.style, {
      display: 'block',
      top: `${(c.y * m.ch - this.h.getScrollOffsetPx()) / dpr}px`,
      height: `${m.ch / dpr}px`,
      font: `${m.weight} ${m.fontPx / dpr}px ${family}`,
      lineHeight: `${m.ch / dpr}px`,
      color: a.colors.foreground,
      background: a.colors.background,
    });
    const left = (c.x * m.cw) / dpr;
    el.style.left = `${Math.max(0, Math.min(left, this.h.host.clientWidth - el.offsetWidth))}px`;
  }

  private onCompositionEnd = (ev: CompositionEvent) => {
    this.composing = false;
    this.showPreedit('');
    if (ev.data) this.h.type(ev.data);
    this.h.textarea.value = '';
  };

  /** Text the keydown handler did not send (dead keys, mobile keyboards). */
  private onInput = (ev: Event) => {
    const ie = ev as unknown as { data?: string | null; inputType?: string; isComposing?: boolean };
    if (this.composing || ie.isComposing) return;
    if (ie.inputType === 'insertText' && ie.data) this.h.type(ie.data);
    this.h.textarea.value = '';
  };

  private onPaste = (ev: ClipboardEvent) => {
    ev.preventDefault();
    const dt = ev.clipboardData;
    if (!dt) return;
    const own = this.h.o.onPasteData?.(dt);
    if (own) {
      void own.then((text) => text && this.h.paste(text));
      return;
    }
    const files = Array.from(dt.files);
    if (files.length && this.h.o.onPasteFiles) {
      void this.h.o.onPasteFiles(files).then((text) => text && this.h.paste(text));
      return;
    }
    const text = dt.getData('text/plain');
    if (text) this.h.paste(text);
  };

  private onCopy = (ev: ClipboardEvent) => {
    this.h.flushHistory();
    const text = this.h.getTerm()?.selectionText();
    if (text) {
      ev.preventDefault();
      ev.clipboardData?.setData('text/plain', text);
      return;
    }
    // Without a selection of the page, the program's own copy.
    const program = programClipboard(this.h.o.m);
    if (program) {
      ev.preventDefault();
      ev.clipboardData?.setData('text/plain', program);
      programClipboardCopied(program);
    }
  };
}
