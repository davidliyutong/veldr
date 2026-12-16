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
