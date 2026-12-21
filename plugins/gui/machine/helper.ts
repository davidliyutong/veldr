// The GUI helper (native/gui-helper): the native part of program windows
// on Linux machines, one static executable per architecture that the
// machine build carries. This module puts it on the machine (extracted
// into the instance's data directory, checked by its digest before each
// start), runs its commands and speaks its window manager's protocol
// (native/gui-helper/src/proto.zig): over its stdin and stdout, each
// message [u32 little-endian n][u8 type][n-1 bytes], numbers little-endian.
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, open, readdir, readFile, rename, rm, stat, utimes } from 'node:fs/promises';
import { posix } from 'node:path';
import type { Writable } from 'node:stream';
import { HUB_BIN } from '../../../backend/shared/lib/brand.ts';
import type { Logger } from '../../../backend/shared/lib/log.ts';
import { Reader, write } from '../../../backend/shared/lib/streamio.ts';

/** The helper this build carries: the executable and its SHA-256. */
export interface Carried {
  bytes: Uint8Array;
  digest: string;
}

/** Messages to the helper (native/gui-helper/src/proto.zig). */
export const In = {
  Focus: 1,
  Close: 2,
  Pointer: 3,
  Button: 4,
  Wheel: 5,
  Key: 6,
  Release: 7,
  Capture: 8,
  VideoClose: 9,
  Encoder: 10,
  /** Sets the X11 CLIPBOARD selection: [u32 nonzero seq][u32 len][utf8 bytes]. */
  ClipboardSet: 11,
  /** Requests the current X11 CLIPBOARD selection: [u32 nonzero seq]. */
  ClipboardRequest: 12,
  /** Maps a transient X11 keycode to a KeySym via ChangeKeyboardMapping: [u8 keycode][u32 keysym]. */
  KeySymMap: 13,
  /** Starts a stream's encoder: [u32 stream][u16 w][u16 h][u8 nkinds][kinds[2]],
   * optionally [u8 n][CUDA_VISIBLE_DEVICES for it] and then [u8 the minor
   * of the render node VA-API tries first]. Out.VideoReady answers once it
   * runs or failed; batches go on meanwhile. */
  VideoOpen: 14,
} as const;

/** Messages of the helper (native/gui-helper/src/proto.zig). */
export const Out = {
  Ready: 1,
  Window: 2,
  Gone: 3,
  Layer: 4,
  LayerGone: 5,
  Damage: 6,
  Cursor: 7,
  Frame: 8,
  BatchDone: 9,
  /** X11 CLIPBOARD selection change (XFIXES) or reply to ClipboardRequest:
   * [u32 seq][u32 ownerWin][u32 len][utf8 bytes]. */
  Clipboard: 10,
  /** External X11 MappingNotify invalidated transient keycode mappings:
   * optional [u8 freeCount][u8... freeKeycodes]. */
  KeymapReset: 11,
  /** A stream's encoder started, or not: [u32 stream][u8 ok][u8 n, name]
   * [u16 coded w][u16 coded h][u16 n, error]. */
  VideoReady: 12,
} as const;

/** Capability bits advertised in Out.Ready's optional trailing u32 field, at
 * startup and after Unicode availability changes
 * (older GUI helper builds send the 5-byte Ready without caps,
 * decoded as caps = 0). */
export const HelperCaps = {
  /** Helper implements X11 CLIPBOARD selection and XFIXES notifications. */
  Clipboard: 1 << 0,
  /** Helper implements In.KeySymMap (XChangeKeyboardMapping) for transient Unicode KeySyms. */
  UnicodeKeymap: 1 << 1,
} as const;

/** Frame encodings (agentproto's GUIEnc; 0: nothing to send). */
export const Enc = { None: 0, JPEG: 1, PNG: 2, Video: 3, VideoKey: 4 } as const;

/** Video stream kinds as the helper numbers them. */
const KIND: Record<string, number> = { avc1: 1, vp8: 2 };

/** The bytes of one capture job (proto.zig job_len). */
export const JOB_LEN = 26;
/** The most jobs of one batch (proto.zig max_jobs). */
export const MAX_JOBS = 1024;
/** The most pixels of one batch (proto.zig max_batch_pixels). */
export const MAX_BATCH_PIXELS = 256 << 20;
/** Max UTF-8 bytes of one X11 CLIPBOARD payload (fits inside viewerMessageBytes=64 KiB JSON). */
export const MAX_CLIPBOARD_BYTES = 48 << 10;
/** Max transient keycode slots advertised by the helper. */
export const MAX_FREE_KEYCODES = 64;
/** The longest message the helper takes. */
export const MAX_IN = 1 << 20;
/** The longest message the helper sends: a frame of a whole window. */
export const MAX_OUT = 80 << 20;

export interface Job {
  window: number;
  /** The window or one of its layers. */
  drawable: number;
  x: number;
  y: number;
  w: number;
  h: number;
  seq: number;
  /** Enc.JPEG, Enc.PNG or Enc.Video. */
  enc: number;
  /** Video: the stream (opened by In.VideoOpen), whether to make a key
   * frame. */
  stream?: number;
  key?: boolean;
}

export function encodeJobs(jobs: readonly Job[]): Buffer {
  if (jobs.length === 0 || jobs.length > MAX_JOBS) throw new Error(`gui: ${jobs.length} jobs`);
  const b = Buffer.alloc(2 + jobs.length * JOB_LEN);
  b.writeUInt16LE(jobs.length, 0);
  jobs.forEach((j, i) => {
    const o = 2 + i * JOB_LEN;
    b.writeUInt32LE(j.window >>> 0, o);
    b.writeUInt32LE(j.drawable >>> 0, o + 4);
    b.writeInt16LE(j.x, o + 8);
    b.writeInt16LE(j.y, o + 10);
    b.writeUInt16LE(j.w, o + 12);
    b.writeUInt16LE(j.h, o + 14);
    b.writeUInt32LE(j.seq >>> 0, o + 16);
    b[o + 20] = j.enc;
    b.writeUInt32LE((j.stream ?? 0) >>> 0, o + 21);
    b[o + 25] = j.key ? 1 : 0;
  });
  return b;
}

/** What an encoder may be told of the GPUs it uses (CUDA_VISIBLE_DEVICES:
 * UUIDs, comma-separated; proto.zig checks the same). */
const CUDA_DEVICES = /^[A-Za-z0-9,-]{1,255}$/;

/** Whether minor is a render node's (/dev/dri/renderD128 to 255). */
export const isRenderMinor = (minor: number) => Number.isInteger(minor) && minor >= 128 && minor <= 255;

/** Starts the encoder of stream for a w×h window, of the first of kinds it
 * makes, on the NVIDIA GPUs gpus names ('': any), VA-API first on render
 * node render (0: the first that encodes). */
export function videoOpen(stream: number, w: number, h: number, kinds: readonly string[], gpus = '', render = 0): Buffer {
  const ks = kinds.map((k) => KIND[k]).filter((k): k is number => k !== undefined);
  if (ks.length === 0) throw new Error('gui: no stream kind to open');
  const dev = CUDA_DEVICES.test(gpus) ? Buffer.from(gpus) : Buffer.alloc(0);
  const node = isRenderMinor(render) ? render : 0;
  const b = Buffer.alloc(11 + (dev.length || node ? 1 + dev.length : 0) + (node ? 1 : 0));
  b.writeUInt32LE(stream >>> 0, 0);
  b.writeUInt16LE(w, 4);
  b.writeUInt16LE(h, 6);
  b[8] = Math.min(ks.length, 2);
  ks.slice(0, 2).forEach((k, n) => (b[9 + n] = k));
  if (dev.length || node) {
    b[11] = dev.length;
    dev.copy(b, 12);
  }
  if (node) b[12 + dev.length] = node;
  return message(In.VideoOpen, b);
}

/** One message to the helper. */
export function message(type: number, payload: Uint8Array = Buffer.alloc(0)): Buffer {
  if (payload.length + 1 > MAX_IN) throw new Error('gui: message too large');
  const h = Buffer.alloc(5);
  h.writeUInt32LE(payload.length + 1, 0);
  h[4] = type;
  return Buffer.concat([h, payload]);
}

/** Keeps one pointer update while the helper is busy. Commands that must
 * arrive in order are queued up to a hard limit, then the helper ends. */
export class HelperInput {
  private pointer?: Buffer;
  private waiting = false;
  private readonly pipe: Writable;
  private readonly full: () => void;

  constructor(pipe: Writable, full: () => void) {
    this.pipe = pipe;
    this.full = full;
  }

  send(b: Buffer): void {
    if (this.pipe.destroyed || this.pipe.writableEnded) return;
    if (b[4] === In.Pointer && this.pipe.writableNeedDrain) {
      this.pointer = b;
      if (!this.waiting) {
        this.waiting = true;
        this.pipe.once('drain', this.flush);
      }
      return;
    }
    if (b[4]! <= In.Release || b[4] === In.KeySymMap) this.pointer = undefined;
    if (this.pipe.writableLength + b.length > 2 * MAX_IN) {
      this.close();
      this.full();
      return;
    }
    this.pipe.write(b);
  }

  private readonly flush = () => {
    const b = this.pointer;
    this.pointer = undefined;
    this.waiting = false;
    if (b) this.send(b);
  };

  close(): void {
    this.pointer = undefined;
    this.waiting = false;
    this.pipe.off('drain', this.flush);
  }
}

const u32s = (...v: number[]) => {
  const b = Buffer.alloc(v.length * 4);
  v.forEach((x, i) => b.writeInt32LE(x | 0, i * 4));
  return b;
};

const u32u = (...v: number[]) => {
  const b = Buffer.alloc(v.length * 4);
  v.forEach((x, i) => b.writeUInt32LE(x >>> 0, i * 4));
  return b;
};

/** The input messages (the window manager's commands of the controller). */
export const input = {
  focus: (win: number) => message(In.Focus, u32s(win)),
  close: (win: number) => message(In.Close, u32s(win)),
  pointer: (win: number, x: number, y: number) => message(In.Pointer, u32s(win, x, y)),
  button: (win: number, x: number, y: number, button: number, down: boolean) =>
    message(In.Button, Buffer.concat([u32s(win, x, y), Buffer.from([button & 0xff, down ? 1 : 0])])),
  wheel: (win: number, x: number, y: number, dx: number, dy: number) => message(In.Wheel, u32s(win, x, y, dx, dy)),
  key: (win: number, keycode: number, down: boolean) =>
    message(In.Key, Buffer.concat([u32s(win), Buffer.from([keycode & 0xff, down ? 1 : 0])])),
  release: () => message(In.Release),
  clipboardSet: (seq: number, text: string) => {
    const data = Buffer.from(text, 'utf8');
    if (data.length > MAX_CLIPBOARD_BYTES) throw new Error(`gui: clipboard payload of ${data.length} bytes exceeds limit`);
    return message(In.ClipboardSet, Buffer.concat([u32u(seq, data.length), data]));
  },
  clipboardRequest: (seq: number) => message(In.ClipboardRequest, u32u(seq)),
  keysymMap: (keycode: number, keysym: number) => {
    const b = Buffer.alloc(5);
    b[0] = keycode & 0xff;
    b.writeUInt32LE(keysym >>> 0, 1);
    return message(In.KeySymMap, b);
  },
};

// What the helper says.

export interface HWindow {
  t: typeof Out.Window;
  id: number;
  w: number;
  h: number;
  pid: number;
  transient: number;
  title: string;
  terminal: string;
}

export interface HFrame {
  t: typeof Out.Frame;
  window: number;
  drawable: number;
  x: number;
  y: number;
  w: number;
  h: number;
  seq: number;
  enc: number;
  captureUs: number;
  encodeUs: number;
  stream: number;
  error: string;
  data: Buffer;
}

export interface HVideoReady {
  t: typeof Out.VideoReady;
  stream: number;
  ok: boolean;
  /** The encoder's name and coded size, or why it did not start. */
  name: string;
  w: number;
  h: number;
  error: string;
}

export interface HClipboard {
  t: typeof Out.Clipboard;
  seq: number;
  owner: number;
  text: string;
}

export type HelperMessage =
  | { t: typeof Out.Ready; shm: boolean; width: number; height: number; caps: number; freeKeycodes: number[] }
  | HWindow
  | { t: typeof Out.Gone; id: number }
  | { t: typeof Out.Layer; id: number; owner: number; x: number; y: number; w: number; h: number }
  | { t: typeof Out.LayerGone; id: number; owner: number }
  | { t: typeof Out.Damage; rects: Array<{ drawable: number; x: number; y: number; w: number; h: number }> }
  | { t: typeof Out.Cursor; xhot: number; yhot: number; png: Buffer }
  | HFrame
  | { t: typeof Out.BatchDone }
  | HClipboard
  | { t: typeof Out.KeymapReset; freeKeycodes: number[] }
  | HVideoReady;

const utf8 = new TextDecoder();

/** Decodes one message of the helper; throws on one that does not parse. */
export function decode(type: number, p: Buffer): HelperMessage {
  let o = 0;
  const need = (n: number) => {
    if (o + n > p.length) throw new Error(`gui: short message ${type}`);
  };
  const u8 = () => (need(1), p[o++]);
  const u16 = () => (need(2), (o += 2), p.readUInt16LE(o - 2));
  const i16 = () => (need(2), (o += 2), p.readInt16LE(o - 2));
  const u32 = () => (need(4), (o += 4), p.readUInt32LE(o - 4));
  const i32 = () => (need(4), (o += 4), p.readInt32LE(o - 4));
  const str = (n: number) => (need(n), (o += n), utf8.decode(p.subarray(o - n, o)));
  const readKeycodes = (): number[] => {
    if (o >= p.length) return [];
    const n = u8();
    if (n > MAX_FREE_KEYCODES) throw new Error(`gui: too many free keycodes (${n})`);
    need(n);
    const out: number[] = [];
    for (let i = 0; i < n; i++) {
      const kc = u8();
      if (kc >= 8 && kc <= 255) out.push(kc);
    }
    return out;
  };
  switch (type) {
    case Out.Ready: {
      const shm = u8() === 1;
      const width = u16();
      const height = u16();
      // Backward compatible with older GUI helper builds that send a 5-byte Ready.
      const caps = o + 4 <= p.length ? u32() : 0;
      const freeKeycodes = readKeycodes();
      return { t: Out.Ready, shm, width, height, caps, freeKeycodes };
    }
    case Out.Window: {
      const id = u32();
      const w = u16();
      const h = u16();
      const pid = u32();
      const transient = u32();
      const title = str(u16());
      return { t: Out.Window, id, w, h, pid, transient, title, terminal: str(u16()) };
    }
    case Out.Gone:
      return { t: Out.Gone, id: u32() };
    case Out.Layer:
      return { t: Out.Layer, id: u32(), owner: u32(), x: i32(), y: i32(), w: u16(), h: u16() };
    case Out.LayerGone:
      return { t: Out.LayerGone, id: u32(), owner: u32() };
    case Out.Damage: {
      const n = u16();
      const rects = [];
      for (let i = 0; i < n; i++) rects.push({ drawable: u32(), x: i32(), y: i32(), w: i32(), h: i32() });
      return { t: Out.Damage, rects };
    }
    case Out.Cursor:
      return { t: Out.Cursor, xhot: u16(), yhot: u16(), png: p.subarray(o) };
    case Out.Frame: {
      const f = {
        t: Out.Frame,
        window: u32(),
        drawable: u32(),
        x: i16(),
        y: i16(),
        w: u16(),
        h: u16(),
        seq: u32(),
        enc: u8(),
        captureUs: u32(),
        encodeUs: u32(),
        stream: u32(),
      } as HFrame;
      f.error = str(u16());
      f.data = p.subarray(o);
      return f;
    }
    case Out.BatchDone:
      return { t: Out.BatchDone };
    case Out.Clipboard: {
      const seq = u32();
      const owner = u32();
      const len = u32();
      if (len > MAX_CLIPBOARD_BYTES) throw new Error(`gui: clipboard message of ${len} bytes exceeds limit`);
      return { t: Out.Clipboard, seq, owner, text: str(len) };
    }
    case Out.KeymapReset:
      return { t: Out.KeymapReset, freeKeycodes: readKeycodes() };
    case Out.VideoReady: {
      const stream = u32();
      const ok = u8() === 1;
      const name = str(u8());
      const w = u16();
      const h = u16();
      return { t: Out.VideoReady, stream, ok, name, w, h, error: str(u16()) };
    }
  }
  throw new Error(`gui: unknown message ${type} of the helper`);
}

/** Reads the helper's messages from its stdout. */
export async function* messages(r: Reader): AsyncGenerator<HelperMessage> {
  for (;;) {
    let h: Buffer;
    try {
      h = await r.exactly(5);
    } catch {
      return;
    }
    const n = h.readUInt32LE(0);
    if (n < 1 || n > MAX_OUT) throw new Error(`gui: helper message of ${n} bytes`);
    const p = n > 1 ? await r.exactly(n - 1) : Buffer.alloc(0);
    yield decode(h[4], p);
  }
}

// Placing the executable.

/** Extractions not finished for this long are removed. */
export const STAGING_RETENTION_MS = 60 * 60_000;
/** Other builds' helpers unused for this long are removed. */
export const VERSION_RETENTION_MS = 14 * 24 * 60 * 60_000;
const MAX_BINARY = 64 << 20;

/** The directory of the helpers below an instance's data directory. */
export const helperRoot = (base: string) => posix.join(base, 'gui');

async function sha256File(p: string): Promise<string> {
  const b = await readFile(p);
  if (b.length > MAX_BINARY) return '';
  return createHash('sha256').update(b).digest('hex');
}

/** The helper of an instance, extracted from what the build carries into
 * <base>/gui/<digest prefix>/<bin>-gui (0700) and checked by its SHA-256
 * before each use (hashed again when the file changed). */
export class HelperFile {
  private hashed: { path: string; size: number; mtimeMs: number } | null = null;
  private placing: Promise<string> | null = null;

  private readonly base: string;
  private readonly carried: () => Promise<Carried | null>;

  constructor(base: string, carried: () => Promise<Carried | null>) {
    this.base = base;
    this.carried = carried;
  }

  /** The helper's path, placing it first; throws when the build carries
   * none or it cannot be placed. */
  async path(): Promise<string> {
    const c = await this.carried();
    if (!c) throw new Error('this build carries no GUI helper for the machine');
    const dir = posix.join(helperRoot(this.base), c.digest.slice(0, 16));
    const p = posix.join(dir, `${HUB_BIN}-gui`);
    if (await this.ok(p, c.digest)) {
      const now = new Date();
      await utimes(dir, now, now).catch(() => {}); // in use
      return p;
    }
    this.placing ??= this.place(dir, p, c).finally(() => (this.placing = null));
    return this.placing;
  }

  /** Whether p is the helper of digest: a regular file, executable, whose
   * contents hash to it (cached while its size and time stay). */
  private async ok(p: string, digest: string): Promise<boolean> {
    let st;
    try {
      st = await lstat(p);
    } catch {
      return false;
    }
    if (!st.isFile() || (st.mode & 0o100) === 0 || st.uid !== process.getuid?.()) return false;
    const h = this.hashed;
    if (h && h.path === p && h.size === st.size && h.mtimeMs === st.mtimeMs) return true;
    if ((await sha256File(p).catch(() => '')) !== digest) return false;
    this.hashed = { path: p, size: st.size, mtimeMs: st.mtimeMs };
    return true;
  }

  private async place(dir: string, p: string, c: Carried): Promise<string> {
    const root = helperRoot(this.base);
    await mkdir(root, { recursive: true, mode: 0o700 });
    await chmod(root, 0o700);
    const tmp = await mkdtemp(posix.join(root, '.fetch-'));
    try {
      const staged = posix.join(tmp, `${HUB_BIN}-gui`);
      const f = await open(staged, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o700);
      try {
        await f.writeFile(c.bytes);
        await f.sync();
      } finally {
        await f.close();
      }
      if ((await sha256File(staged)) !== c.digest) throw new Error('gui: the written helper does not match its digest');
      await rm(dir, { recursive: true, force: true }); // a damaged copy
      await rename(tmp, dir);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
    if (!(await this.ok(p, c.digest))) throw new Error('gui: the placed helper is not usable');
    return p;
  }
}

/** Removes helpers of other builds unused for VERSION_RETENTION_MS and
 * extractions that did not finish. */
export async function pruneHelpers(base: string, keep: string, now: number): Promise<void> {
  const root = helperRoot(base);
  let names: string[];
  try {
    names = await readdir(root);
  } catch {
    return;
  }
  for (const name of names) {
    if (name === keep) continue;
    const p = posix.join(root, name);
    const st = await stat(p).catch(() => null);
    if (!st) continue;
    const limit = name.startsWith('.fetch-') ? STAGING_RETENTION_MS : VERSION_RETENTION_MS;
    if (now - st.mtimeMs > limit) await rm(p, { recursive: true, force: true }).catch(() => {});
  }
}

// Running it.

/** A running command of the helper: its stdin, a reader of its stdout,
 * the last lines it wrote on stderr, and its end. */
export interface Proc {
  readonly child: ChildProcess;
  readonly reader: Reader;
  /** Resolves with the exit code (null: killed) once it ended. */
  readonly exited: Promise<number | null>;
  /** The last lines of its standard error. */
  stderr(): string;
  send(b: Buffer): Promise<void>;
  /** Closes its stdin: the window manager ends. */
  end(): void;
  kill(): void;
}

/** Starts a command of the helper at path. Its stderr is logged and kept. */
export function startHelper(
  path: string,
  args: string[],
  o: { env: Record<string, string>; cwd: string; logger: Logger; stdin?: boolean },
): Proc {
  const child = spawn(path, args, { env: o.env, cwd: o.cwd, stdio: [o.stdin === false ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
  const lines: string[] = [];
  let partial = '';
  child.stderr!.setEncoding('utf8');
  child.stderr!.on('data', (s: string) => {
    const parts = (partial + s).split('\n');
    partial = parts.pop() ?? '';
    if (partial.length > 4096) partial = partial.slice(-4096);
    for (const l of parts) {
      if (!l) continue;
      o.logger(`gui: ${l}`);
      lines.push(l);
      if (lines.length > 8) lines.shift();
    }
  });
  child.stdin?.on('error', () => {});
  const exited = new Promise<number | null>((res) => {
    child.once('error', (e) => {
      lines.push(e.message);
      res(-1);
    });
    child.once('close', (code) => res(code));
  });
  return {
    child,
    reader: new Reader(child.stdout!),
    exited,
    stderr: () => [...lines, partial].filter(Boolean).join('\n'),
    send: async (b) => {
      if (!child.stdin || child.stdin.destroyed) throw new Error('gui: the helper has ended');
      await write(child.stdin, b);
    },
    end: () => child.stdin?.end(),
    kill: () => child.kill('SIGKILL'),
  };
}

/** Runs a command of the helper that prints one line of JSON and exits,
 * within timeoutMs. One that fails here (it prints too much) is killed:
 * nothing reads its output any more. */
export async function runHelper<T>(
  path: string,
  args: string[],
  o: { env: Record<string, string>; cwd: string; logger: Logger; timeoutMs: number },
): Promise<T> {
  const p = startHelper(path, args, { ...o, stdin: false });
  let ended = false;
  void p.exited.then(() => (ended = true));
  const t = setTimeout(() => p.kill(), o.timeoutMs);
  try {
    const parts: Buffer[] = [];
    let n = 0;
    for (let b; (b = await p.reader.chunk()) !== null;) {
      if ((n += b.length) > 1 << 20) throw new Error('gui: the helper printed too much');
      parts.push(b);
    }
    const code = await p.exited;
    if (code !== 0) throw new Error(lastLine(p.stderr()) || `the GUI helper exited with ${code}`);
    return JSON.parse(Buffer.concat(parts).toString('utf8')) as T;
  } finally {
    clearTimeout(t);
    if (!ended) p.kill();
  }
}

/** The last line of s without the helper's command prefix. */
export function lastLine(s: string): string {
  const l = s.trim().split('\n').pop() ?? '';
  return l.replace(/^gui-[a-z]+: /, '');
}
