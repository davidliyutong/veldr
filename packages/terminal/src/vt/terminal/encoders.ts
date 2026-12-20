// Key, mouse, paste, and focus encoders backed by libghostty-vt.

import { OUT_OF_SPACE, SUCCESS, type Vt } from '../runtime';
import { flattenPasteNewlines, keyName, type KeyInput, type MouseInput } from './types';

export class TerminalEncoders {
  private keyEncoder = 0;
  private keyEvent = 0;
  private mouseEncoder = 0;
  private mouseEvent = 0;
  /** Text of the last key, kept alive until the next (the event borrows it). */
  private keyText = 0;
  private keyTextLen = 0;

  constructor(
    private readonly vt: Vt,
    private readonly t: number,
    private readonly scratch: number,
  ) {}

  dispose() {
    const x = (n: string) => this.vt.fn(n);
    if (this.keyEvent) x('ghostty_key_event_free')(this.keyEvent);
    if (this.keyEncoder) x('ghostty_key_encoder_free')(this.keyEncoder);
    if (this.mouseEvent) x('ghostty_mouse_event_free')(this.mouseEvent);
    if (this.mouseEncoder) x('ghostty_mouse_encoder_free')(this.mouseEncoder);
    this.vt.free(this.keyText, this.keyTextLen);
  }

  /** The bytes a key sends, empty for none. */
  encodeKey(k: KeyInput): Uint8Array {
    const vt = this.vt;
    const x = (n: string) => vt.fn(n);
    if (!this.keyEncoder) {
      this.keyEncoder = vt.handle((s) => x('ghostty_key_encoder_new')(0, s));
      this.keyEvent = vt.handle((s) => x('ghostty_key_event_new')(0, s));
    }
    const enc = this.keyEncoder;
    const ev = this.keyEvent;
    x('ghostty_key_encoder_set_from_terminal')(enc, this.t);
    // set_from_terminal resets Option-as-Alt: set it again.
    const opt = this.scratch;
    vt.dv().setInt32(opt, vt.enumValue('GhosttyOptionAsAlt', k.optionAsAlt ? 'TRUE' : 'FALSE'), true);
    x('ghostty_key_encoder_set')(enc, vt.enumValue('GhosttyKeyEncoderOption', 'MACOS_OPTION_AS_ALT'), opt);
    x('ghostty_key_event_set_action')(ev, vt.enumValue('GhosttyKeyAction', k.action.toUpperCase()));
    const keys = vt.enumValues('GhosttyKey');
    x('ghostty_key_event_set_key')(ev, keys[keyName(k.code)] ?? 0);
    x('ghostty_key_event_set_mods')(ev, k.mods);
    x('ghostty_key_event_set_consumed_mods')(ev, k.consumed ?? 0);
    x('ghostty_key_event_set_composing')(ev, 0);
    x('ghostty_key_event_set_unshifted_codepoint')(ev, k.unshifted ?? 0);
    // The event borrows the text until it is set again.
    vt.free(this.keyText, this.keyTextLen);
    this.keyText = 0;
    this.keyTextLen = 0;
    const text = k.text ? vt.encode(k.text) : new Uint8Array();
    if (text.length) {
      this.keyText = vt.copyIn(text);
      this.keyTextLen = Math.max(1, text.length);
    }
    const S = 'GhosttyString';
    const str = this.scratch + 16;
    vt.dv().setUint32(str + vt.off(S, 'ptr'), this.keyText, true);
    vt.dv().setUint32(str + vt.off(S, 'len'), text.length, true);
    x('ghostty_key_event_set_utf8')(ev, str);
    return this.encodeInto((buf, cap, out) => x('ghostty_key_encoder_encode')(enc, ev, buf, cap, out));
  }

  /** Updates mouse encoder geometry when grid or cell size changes. */
  updateMouseSize(cols: number, rows: number, cellW: number, cellH: number) {
    if (!this.mouseEncoder) return;
    const vt = this.vt;
    const T = 'GhosttyMouseEncoderSize';
    const p = this.scratch;
    vt.u8().fill(0, p, p + vt.size(T));
    const d = vt.dv();
    d.setUint32(p + vt.off(T, 'size'), vt.size(T), true);
    d.setUint32(p + vt.off(T, 'screen_width'), cols * cellW, true);
    d.setUint32(p + vt.off(T, 'screen_height'), rows * cellH, true);
    d.setUint32(p + vt.off(T, 'cell_width'), cellW, true);
    d.setUint32(p + vt.off(T, 'cell_height'), cellH, true);
    vt.fn('ghostty_mouse_encoder_set')(this.mouseEncoder, vt.enumValue('GhosttyMouseEncoderOption', 'SIZE'), p);
  }

  /** The bytes a mouse event sends to a program that asked for them. */
  encodeMouse(m: MouseInput, cols: number, rows: number, cellW: number, cellH: number): Uint8Array {
    const vt = this.vt;
    const x = (n: string) => vt.fn(n);
    if (!this.mouseEncoder) {
      this.mouseEncoder = vt.handle((s) => x('ghostty_mouse_encoder_new')(0, s));
      this.mouseEvent = vt.handle((s) => x('ghostty_mouse_event_new')(0, s));
      this.updateMouseSize(cols, rows, cellW, cellH);
    }
    const enc = this.mouseEncoder;
    const ev = this.mouseEvent;
    x('ghostty_mouse_encoder_set_from_terminal')(enc, this.t);
    const flag = this.scratch;
    vt.dv().setUint8(flag, m.held ? 1 : 0);
    x('ghostty_mouse_encoder_set')(enc, vt.enumValue('GhosttyMouseEncoderOption', 'ANY_BUTTON_PRESSED'), flag);
    vt.dv().setUint8(flag, 1);
    x('ghostty_mouse_encoder_set')(enc, vt.enumValue('GhosttyMouseEncoderOption', 'TRACK_LAST_CELL'), flag);
    x('ghostty_mouse_event_set_action')(ev, vt.enumValue('GhosttyMouseAction', m.action.toUpperCase()));
    if (m.button) x('ghostty_mouse_event_set_button')(ev, m.button);
    else x('ghostty_mouse_event_clear_button')(ev);
    x('ghostty_mouse_event_set_mods')(ev, m.mods);
    const pos = this.scratch + 8;
    const P = 'GhosttyMousePosition';
    vt.dv().setFloat32(pos + vt.off(P, 'x'), m.x, true);
    vt.dv().setFloat32(pos + vt.off(P, 'y'), m.y, true);
    x('ghostty_mouse_event_set_position')(ev, pos);
    return this.encodeInto((buf, cap, out) => x('ghostty_mouse_encoder_encode')(enc, ev, buf, cap, out));
  }

  /** Pasted text as the program should get it. */
  encodePaste(text: string, bracketed: boolean, o?: { safeNewlines?: boolean }): Uint8Array {
    const vt = this.vt;
    const flag = bracketed ? 1 : 0;
    const payload = !flag && o?.safeNewlines ? flattenPasteNewlines(text) : text;
    const data = vt.encode(payload);
    if (!data.length) return data;
    const p = vt.copyIn(data);
    try {
      return this.encodeInto((buf, cap, out) => vt.fn('ghostty_paste_encode')(p, data.length, flag, buf, cap, out));
    } finally {
      vt.free(p, Math.max(1, data.length));
    }
  }

  /** Encodes a focus gain/loss report. */
  encodeFocus(focused: boolean): Uint8Array {
    const v = this.vt.enumValue('GhosttyFocusEvent', focused ? 'GAINED' : 'LOST');
    return this.encodeInto((buf, cap, out) => this.vt.fn('ghostty_focus_encode')(v, buf, cap, out));
  }

  /** Runs an encoder writing into scratch memory; returns its bytes. */
  private encodeInto(encode: (buf: number, cap: number, out: number) => number): Uint8Array {
    const vt = this.vt;
    const out = this.scratch + 32;
    const buf = this.scratch + 64;
    const cap = 1024;
    let r = encode(buf, cap, out);
    if (r === OUT_OF_SPACE) {
      const need = vt.dv().getUint32(out, true);
      const big = vt.alloc(need);
      try {
        r = encode(big, need, out);
        return r === SUCCESS ? vt.u8().slice(big, big + vt.dv().getUint32(out, true)) : new Uint8Array();
      } finally {
        vt.free(big, need);
      }
    }
    return r === SUCCESS ? vt.u8().slice(buf, buf + vt.dv().getUint32(out, true)) : new Uint8Array();
  }
}
