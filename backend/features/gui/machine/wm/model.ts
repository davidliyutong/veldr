// Core domain models, constants, client stream queue and event builders for
// the machine-side GUI window manager.
import { GUIMessage } from '#shared/proto/agentproto/index.ts';
import type { Logger } from '#shared/lib/log.ts';
import { Flow, NO_RECT, type Rect } from '../flow.ts';

/** The shortest interval between frames (60 per second). */
export const TICK = 16;
/** How long a window must stay unchanged before areas sent as JPEG are
 * sent again losslessly. */
export const SETTLE = 400;
/** Smaller updates are sent as PNG. */
export const PNG_AREA = 128 * 128;
/** How often a watched window's costs are reported. */
export const STATS_EVERY = 1000;
/** A window is sent as video once VIDEO_MOTION_TICKS of the last 12 ticks
 * changed at least 1/VIDEO_MOTION_SHARE of it, until it was unchanged for
 * VIDEO_IDLE. Smaller windows stay pictures. */
export const VIDEO_MOTION_TICKS = 8;
export const VIDEO_MOTION_SHARE = 4;
/** Its encoder starts once half of that many ticks changed so much: it
 * runs by the time the window is sent as video. A window whose encoder is
 * warm goes back to video at its first tick of such a change. */
export const VIDEO_OPEN_TICKS = 4;
export const VIDEO_IDLE = 5000;
/** A stream that ended because its window was still (or no longer
 * watched) keeps its encoder this long: when the window moves again the
 * stream resumes with a key frame instead of starting an encoder. */
export const VIDEO_WARM = 60_000;
export const VIDEO_MIN_SIDE = 64;
/** Larger windows stay pictures: encoders take at most 4096 (NVENC's
 * H.264). */
export const VIDEO_MAX_SIDE = 4096;
/** After the encoder failed, pictures for VIDEO_RETRY, doubling up to
 * VIDEO_RETRY_MAX. */
export const VIDEO_RETRY = 5000;
export const VIDEO_RETRY_MAX = 5 * 60_000;
/** A client's queued messages: frames wait (the pacer's) or are dropped
 * (another client's) beyond QUEUE; events go on beyond it up to
 * EVENT_SLACK more, and a client whose events do not fit even then (it
 * reads nothing) is closed. */
export const QUEUE = 256;
export const EVENT_SLACK = 1024;

/** A window whose contents are captured. */
export class XWin {
  /** Changed, not sent yet. */
  dirty: Rect = NO_RECT;
  /** Sent as JPEG since the last lossless update. */
  lossy: Rect = NO_RECT;
  /** When it last changed (0: never). */
  changed = 0;

  readonly id: number;
  w: number;
  h: number;

  constructor(id: number, w: number, h: number) {
    this.id = id;
    this.w = w;
    this.h = h;
  }

  all(): Rect {
    return { x: 0, y: 0, w: this.w, h: this.h };
  }
}

/** A video stream: the helper's encoder of one window size. */
export interface Vid {
  id: number;
  w: number;
  h: number;
  /** What it was started for, in order. */
  kinds: string[];
  /** h264_nvenc, h264_vaapi, libvpx ('' while it starts). */
  name: string;
  /** Its coded size (even). */
  cw?: number;
  ch?: number;
  /** The WebCodecs codec string, from its first key frame. */
  codec?: string;
}

export interface Stats {
  window: number;
  interval_us: number;
  updates: number;
  frames: number;
  jpeg: number;
  png: number;
  pixels: number;
  bytes: number;
  capture_us: number;
  convert_us: number;
  encode_us: number;
  waits: number;
  budget?: number;
  rtt_us?: number;
  latency_us: number;
  acked: number;
  video?: number;
  encoder?: string;
  fallback?: string;
}

export const noStats = (): Stats => ({
  window: 0,
  interval_us: 0,
  updates: 0,
  frames: 0,
  jpeg: 0,
  png: 0,
  pixels: 0,
  bytes: 0,
  capture_us: 0,
  convert_us: 0,
  encode_us: 0,
  waits: 0,
  latency_us: 0,
  acked: 0,
});

export class Win extends XWin {
  title = '';
  terminal = '';
  pid = 0;
  transient = 0;
  layers: number[] = [];
  watched = false;
  seq = 0;
  acked = 0;
  stats: Stats = noStats();
  /** Start of the stats interval. */
  since = 0;
  flow = new Flow();
  /** The stream kinds all viewers decode. */
  codecs: string[] = [];
  /** Whose acknowledgements pace the window. */
  pacer: Client | null = null;
  vid: Vid | null = null;
  /** A stream whose encoder starts (pictures go meanwhile), and one kept
   * after the window was still until warmUntil. */
  opening: (Vid & { at: number }) | null = null;
  warm: Vid | null = null;
  warmUntil = 0;
  /** When the controller last sent the window input. */
  inputAt = -Infinity;
  /** Which recent ticks changed much of the window, a bit each. */
  motion = 0;
  lastVideo = 0;
  keyWanted = false;
  vidRetry = 0;
  vidFails = 0;
  fallback = '';
}

export class Layer extends XWin {
  owner: number;
  x: number;
  y: number;

  constructor(id: number, owner: number, x: number, y: number, w: number, h: number) {
    super(id, w, h);
    this.owner = owner;
    this.x = x;
    this.y = y;
  }
}

/** One message of a client's stream. */
export interface Msg {
  kind: number;
  parts: Uint8Array[];
}

/** Writes a client's messages (its attach stream). */
export interface ClientConn {
  write(m: Msg): Promise<void>;
  close(): void;
}

/** One hub's attach stream. */
export class Client {
  readonly q: Msg[] = [];
  closed = false;
  private writing = false;
  private room: Array<() => void> = [];
  private ended: Array<() => void> = [];
  /** The windows it watches with the video codecs it decodes, the windows
   * whose frames were dropped (sent in full again once its queue has
   * room), and per window the first frame that is for it. */
  readonly watched = new Map<number, string[]>();
  /** Windows temporarily paused while hidden on the client side. */
  readonly paused = new Set<number>();
  readonly stale = new Set<number>();
  readonly from = new Map<number, number>();
  control = false;

  /** The agent session it came through, and its hub ("" unknown). */
  readonly session: number;
  readonly name: string;
  private readonly conn: ClientConn;

  constructor(session: number, name: string, conn: ClientConn) {
    this.session = session;
    this.name = name;
    this.conn = conn;
  }

  /** Queues m without waiting; false when the queue is full or the client
   * closed. */
  offer(m: Msg): boolean {
    if (this.closed || this.q.length >= QUEUE) return false;
    this.q.push(m);
    void this.writeLoop();
    return true;
  }

  /** Queues m, waiting for room; false when the client closed. */
  async put(m: Msg, wmEnded: () => boolean): Promise<boolean> {
    while (!this.closed && this.q.length >= QUEUE && !wmEnded()) await new Promise<void>((r) => this.room.push(r));
    if (this.closed || wmEnded()) return false;
    this.q.push(m);
    void this.writeLoop();
    return true;
  }

  /** Queues an event, also beyond QUEUE (frames give way, events are
   * never dropped); a client that cannot take it even then is closed. */
  event(ev: object): void {
    if (this.closed) return;
    if (this.q.length >= QUEUE + EVENT_SLACK) return this.close();
    this.q.push({ kind: GUIMessage.JSON, parts: [Buffer.from(JSON.stringify(ev))] });
    void this.writeLoop();
  }

  private wakeRoom(): void {
    const w = this.room;
    this.room = [];
    for (const f of w) f();
  }

  private async writeLoop(): Promise<void> {
    if (this.writing) return;
    this.writing = true;
    try {
      while (!this.closed && this.q.length > 0) {
        const m = this.q.shift()!;
        this.wakeRoom();
        await this.conn.write(m);
      }
    } catch {
      this.close();
    } finally {
      this.writing = false;
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.q.length = 0;
    this.wakeRoom();
    this.conn.close();
    for (const f of this.ended.splice(0)) f();
  }

  /** Resolves once the client closed. */
  done(): Promise<void> {
    return this.closed ? Promise.resolve() : new Promise((r) => this.ended.push(r));
  }
}

/** A capture taken this tick. */
export interface Capture {
  window: number;
  owner?: Win;
  layer: number;
  r: Rect;
  lossless: boolean;
  seq: number;
  /** A video frame of the whole window, of its stream vid; key asks for a
   * key frame. */
  video?: boolean;
  vid?: Vid | null;
  key?: boolean;
}

/** What capturing and encoding one frame took (the helper's frame). */
export interface FrameCost {
  window: number;
  owner?: Win;
  captureUs: number;
  convertUs: number;
  encodeUs: number;
  pixels: number;
  bytes: number;
  enc: number;
  /** Video: the stream used, or the error that ended the window's
   * video. */
  vid?: Vid | null;
  vidErr?: string;
}

export interface WMOptions {
  /** Sends a message to the helper. */
  send(b: Buffer): void;
  /** The encoder, the stream kinds it makes (none: pictures only), the
   * NVIDIA GPUs it may use (CUDA_VISIBLE_DEVICES; '' or absent: any) and
   * the render node VA-API tries first (its minor; 0 or absent: none). */
  tools?: () => { bin: string; kinds: string[]; gpus?: string; render?: number };
  logger: Logger;
  /** Milliseconds, monotonic. */
  now?: () => number;
}

export interface CursorImage {
  png: string;
  xhot: number;
  yhot: number;
}

/** A window event: pid, terminal and transient only when known. */
export function windowEvent(m: Win): object {
  const w: Record<string, unknown> = { id: m.id, title: m.title, w: m.w, h: m.h };
  if (m.pid) w.pid = m.pid;
  if (m.terminal) w.terminal = m.terminal;
  if (m.transient) w.transient = m.transient;
  return { ev: 'window', window: w };
}

export function videoEvent(window: number, codec = '', encoder = '', w = 0, h = 0): object {
  return { ev: 'video', video: { window, codec, encoder, w, h } };
}

export function layerEvent(wins: ReadonlyMap<number, Win>, l: Layer): object | null {
  if (!wins.has(l.owner)) return null;
  return { ev: 'layer', layer: { id: l.id, window: l.owner, x: l.x, y: l.y, w: l.w, h: l.h } };
}
