import { snapshot } from '../src/vt/snapshot';
import type { Appearance } from '@workspace/terminal/vt/appearance';
import { vtFromBytes } from '@workspace/terminal/vt/module';
import type { AttachOptions, StreamHandler } from '@workspace/terminal/connection';
import type { PaneOptions, TermLink } from '@workspace/terminal/vt/pane';

// Node's file system, without its types in the browser project; under jsdom
// the module's URL is no file's, so the library is found from the web UI's
// directory, where the tests run.
const fsModule = 'node:fs';
const fs = (await import(/* @vite-ignore */ fsModule)) as { readFileSync(p: string): Uint8Array<ArrayBuffer> };
const cwd = (globalThis as unknown as { process: { cwd(): string } }).process.cwd();
export const vt = vtFromBytes(fs.readFileSync(`${cwd}/../packages/terminal/src/vt/ghostty-vt.wasm`));

// A headless sender, with no view, selection or callbacks.
export function capture(text: string, cols = 100, rows = 25) {
  const t = vt.handle((slot) => vt.fn('ghostty_terminal_new')(0, slot, cols, rows));
  const input = vt.encode(text);
  const p = vt.copyIn(input);
  const limit = vt.alloc(4);
  try {
    vt.dv().setUint32(limit, 4 << 20, true);
    for (const name of ['SCROLLBACK_MAX_BYTES', 'CONTINUATION_MAX_BYTES'])
      vt.fn('ghostty_terminal_set')(t, vt.enumValue('GhosttyTerminalOption', name), limit);
    vt.fn('ghostty_terminal_vt_write')(t, p, input.length);
    return snapshot(vt, t);
  } finally {
    vt.free(p, input.length);
    vt.free(limit, 4);
    vt.fn('ghostty_terminal_free')(t);
  }
}

/** A link to a hub that takes every attach as stream 1 and records the
 * rest; held, an attach is answered only when release (or refuse) is
 * called. */
export class PaneLink implements TermLink {
  connection?: (up: boolean) => void;
  options(address = 't1'): PaneOptions {
    return {
      m: 'a',
      address,
      connection: this,
      onConnection: (fn) => {
        this.connection = fn;
        return () => {
          this.connection = undefined;
        };
      },
      appKey: () => false,
      activate: () => {},
      linkContext: () => ({ m: 'a', pane: address }),
      mathHover: () => false,
      copyOnSelect: () => false,
      scrollback: () => 1000,
      setTitle: () => {},
      onFind: () => {},
      onClosed: () => {},
      onBell: () => {},
    };
  }
  connected = true;
  attaches: AttachOptions[] = [];
  handler?: StreamHandler;
  written: string[] = [];
  resized: Array<[number, number]> = [];
  focused: Array<[number, boolean]> = [];
  detached: number[] = [];
  acked = 0;
  held = false;
  release?: () => void;
  refuse?: () => void;
  attach(o: AttachOptions, handler: StreamHandler) {
    this.attaches.push(o);
    this.handler = handler;
    if (!this.held) return Promise.resolve(1);
    return new Promise<number>((resolve, reject) => {
      this.release = () => resolve(1);
      this.refuse = () => reject(new Error('unavailable'));
    });
  }
  write(_s: number, data: Uint8Array) {
    this.written.push(new TextDecoder().decode(data));
  }
  ack(_s: number, n: number) {
    this.acked += n;
  }
  resize(_s: number, cols: number, rows: number) {
    this.resized.push([cols, rows]);
  }
  focus(s: number, focused: boolean) {
    this.focused.push([s, focused]);
  }
  detach(s: number) {
    this.detached.push(s);
  }
}

export const DEFAULT_APPEARANCE: Appearance = {
  theme: 'dark',
  colors: {
    foreground: '#e5e5e5',
    background: '#0a0a0a',
    cursor: '#e5e5e5',
    selection: '#334455',
    palette: [
      '#000000',
      '#cd0000',
      '#00cd00',
      '#cdcd00',
      '#0000ee',
      '#cd00cd',
      '#00cdcd',
      '#e5e5e5',
      '#7f7f7f',
      '#ff0000',
      '#00ff00',
      '#ffff00',
      '#5c5cff',
      '#ff00ff',
      '#00ffff',
      '#ffffff',
    ],
  },
  fontFamily: '',
  cjkFontFamily: '',
  fontSize: 13,
  fontWeight: 400,
  lineHeight: 1.05,
  optionIsMeta: false,
  boldIsBright: false,
  cursorStyle: 'bar',
  cursorWidth: 1,
  cursorBlink: true,
  backgroundAlpha: 1,
};
