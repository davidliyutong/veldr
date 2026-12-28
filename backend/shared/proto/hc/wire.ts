// herdr-core's framing (protocol generation 1): after the hello, frames of
// [channel u32 LE][kind u8][length u32 LE][payload]. Channel 0 carries the
// JSON-RPC calls; every attached terminal or event subscription has a
// channel of its own. The core sends stream bytes only against credit: a
// channel starts with WINDOW bytes and the receiver returns what it has
// passed on.
import { EOFError, type Reader } from '#shared/lib/streamio.ts';

/** The protocol generation spoken here. */
export const GENERATION = 1;
export const HEADER_LEN = 9;
/** The largest payload of one frame. */
export const MAX_PAYLOAD = 16 << 20;
/** The credit a stream starts with. */
export const WINDOW = 256 << 10;
/** Bounds the reply to the hello, the one line read in plain mode. */
export const MAX_HELLO = 1 << 20;
/** Bounds the bytes of one channel waiting in memory: a core that honors
 * credit never has more than WINDOW outstanding; the rest is room for the
 * frames that carry no credit (resizes, the close). */
export const MAX_QUEUED = 2 * WINDOW;

export const Kind = {
  Data: 0,
  Credit: 1,
  Close: 2,
  Resize: 3,
  Focus: 4,
  Facts: 5,
  AutomaticInput: 6,
} as const;

export const EMPTY_BUF = Buffer.alloc(0);

export interface Frame {
  channel: number;
  kind: number;
  payload: Buffer;
}

export function encodeFrame(channel: number, kind: number, payload: Uint8Array = EMPTY_BUF): Buffer {
  const b = Buffer.allocUnsafe(HEADER_LEN + payload.length);
  b.writeUInt32LE(channel >>> 0, 0);
  b[4] = kind;
  b.writeUInt32LE(payload.length, 5);
  b.set(payload, HEADER_LEN);
  return b;
}

/** Reads one frame; null only when the stream ends between two frames. */
export async function readFrame(r: Pick<Reader, 'readHeader' | 'exactly'>): Promise<Frame | null> {
  const h = await r.readHeader(HEADER_LEN);
  if (h === null) return null;
  const n = h.readUInt32LE(5);
  if (n > MAX_PAYLOAD) throw new Error(`hc: frame of ${n} bytes exceeds ${MAX_PAYLOAD}`);
  const payload = n ? await r.exactly(n) : EMPTY_BUF;
  return { channel: h.readUInt32LE(0), kind: h[4]!, payload };
}

/** Synchronous frame decoder for event-driven reads (`Conn`). Avoids per-frame
 * Promises and flags when a frame's payload slices a larger backing chunk so
 * queued frames can copy instead of pinning large read buffers. */
export class HcFramer {
  private readonly hdr = Buffer.allocUnsafe(HEADER_LEN);
  private hdrLen = 0;
  private channel = 0;
  private kind = 0;
  private body: Buffer | null = null;
  private bodyLen = 0;

  /** Feeds `chunk` and synchronously invokes `onFrame` for each complete frame
   * in wire order. Returning `false` from `onFrame` stops parsing immediately.
   *
   * `shared` is true when `frame.payload` is a subarray of a larger backing
   * chunk (multiple frames in one chunk or `payload.length * 2 < chunk.length`),
   * signaling callers that queue frames to copy via `Buffer.from(frame.payload)`. */
  push(chunk: Buffer, onFrame: (frame: Frame, shared: boolean) => boolean | void): void {
    let off = 0;
    const len = chunk.length;
    while (off < len) {
      if (this.body === null && this.hdrLen === 0) {
        if (len - off < HEADER_LEN) {
          chunk.copy(this.hdr, 0, off, len);
          this.hdrLen = len - off;
          return;
        }
        const frameStart = off;
        const channel = chunk.readUInt32LE(off);
        const kind = chunk[off + 4]!;
        const n = chunk.readUInt32LE(off + 5);
        if (n > MAX_PAYLOAD) throw new Error(`hc: frame of ${n} bytes exceeds ${MAX_PAYLOAD}`);
        off += HEADER_LEN;
        if (n === 0) {
          if (onFrame({ channel, kind, payload: EMPTY_BUF }, false) === false) return;
          continue;
        }
        if (len - off >= n) {
          const payload = chunk.subarray(off, off + n);
          off += n;
          const shared = frameStart > 0 || off < len || n * 2 < len || n * 2 < chunk.buffer.byteLength;
          if (onFrame({ channel, kind, payload }, shared) === false) return;
          continue;
        }
        const body = Buffer.allocUnsafe(n);
        const take = len - off;
        if (take > 0) chunk.copy(body, 0, off, len);
        this.channel = channel;
        this.kind = kind;
        this.body = body;
        this.bodyLen = take;
        return;
      }

      if (this.body === null) {
        const need = HEADER_LEN - this.hdrLen;
        const take = Math.min(need, len - off);
        chunk.copy(this.hdr, this.hdrLen, off, off + take);
        this.hdrLen += take;
        off += take;
        if (this.hdrLen < HEADER_LEN) return;
        const channel = this.hdr.readUInt32LE(0);
        const kind = this.hdr[4]!;
        const n = this.hdr.readUInt32LE(5);
        this.hdrLen = 0;
        if (n > MAX_PAYLOAD) throw new Error(`hc: frame of ${n} bytes exceeds ${MAX_PAYLOAD}`);
        if (n === 0) {
          if (onFrame({ channel, kind, payload: EMPTY_BUF }, false) === false) return;
          continue;
        }
        if (len - off >= n) {
          const payload = chunk.subarray(off, off + n);
          off += n;
          const shared = off < len || n * 2 < len || n * 2 < chunk.buffer.byteLength;
          if (onFrame({ channel, kind, payload }, shared) === false) return;
          continue;
        }
        const body = Buffer.allocUnsafe(n);
        const takeBody = len - off;
        if (takeBody > 0) chunk.copy(body, 0, off, len);
        this.channel = channel;
        this.kind = kind;
        this.body = body;
        this.bodyLen = takeBody;
        return;
      }

      const need = this.body.length - this.bodyLen;
      const take = Math.min(need, len - off);
      chunk.copy(this.body, this.bodyLen, off, off + take);
      this.bodyLen += take;
      off += take;
      if (this.bodyLen < this.body.length) return;
      const payload = this.body;
      const channel = this.channel;
      const kind = this.kind;
      this.body = null;
      this.bodyLen = 0;
      if (onFrame({ channel, kind, payload }, false) === false) return;
    }
  }

  /** Asserts the stream ended on a clean frame boundary; throws `EOFError(true)`
   * if partial header or payload bytes remain. */
  finish(): void {
    if (this.hdrLen > 0 || this.body !== null) {
      throw new EOFError(true);
    }
  }
}

export const u32le = (n: number): Buffer => {
  const b = Buffer.allocUnsafe(4);
  b.writeUInt32LE(n >>> 0);
  return b;
};
