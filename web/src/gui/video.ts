// Video frames of a program window (--gui-video): a window that keeps
// changing is sent by its machine as a video stream instead of pictures and
// decoded here with WebCodecs. Only browsers that have it, in a secure
// context (localhost, HTTPS, the desktop app), ask for video; the others
// keep getting pictures.

/** The stream kinds the machine may send, with a codec string to probe:
 * the machine's H.264 is High profile, which a browser that decodes it at
 * level 4 (1080p) takes; each stream is configured with its own string. */
const PROBES: [kind: string, codec: string][] = [
  ['avc1', 'avc1.640028'],
  ['vp8', 'vp8'],
];

let probed: Promise<string[]> | undefined;

/** The kinds of video streams this browser decodes ('avc1', 'vp8'), checked once. */
export function videoCodecs(): Promise<string[]> {
  probed ??= (async () => {
    if (!globalThis.isSecureContext || typeof VideoDecoder === 'undefined') return [];
    const out: string[] = [];
    for (const [kind, codec] of PROBES) {
      try {
        const r = await VideoDecoder.isConfigSupported({ codec, codedWidth: 1920, codedHeight: 1080 });
        if (r.supported) out.push(kind);
      } catch {
        // Unknown codec string: not supported.
      }
    }
    return out;
  })();
  return probed;
}

/** The start of a window's video stream (agentproto.GUIVideo). */
export interface VideoConfig {
  window: number;
  codec: string;
  encoder: string;
  w: number;
  h: number;
}

/** Whether a and b describe the same stream. */
export const sameStream = (a: VideoConfig, b: VideoConfig) => a.codec === b.codec && a.encoder === b.encoder && a.w === b.w && a.h === b.h;

// A frame that does not come out of the decoder in HOLD_MS is acknowledged
// anyway: a decoder may hold frames until more come, and with frames
// acknowledged once drawn none would. It is drawn when it comes out
// (onLate). A decoder that puts nothing out for DECODE_TIMEOUT while
// frames wait is started over; one that fails MAX_FAILURES times in a row
// without putting a frame out cannot decode the stream (onBroken).
export const HOLD_MS = 150;
export const DECODE_TIMEOUT = 1000;
export const MAX_FAILURES = 3;

export interface VideoStreamEvents {
  /** It starts over at the next key frame. */
  error(): void;
  /** A frame that was given up as held came out after all. */
  late?(f: VideoFrame): void;
  /** It cannot decode the stream. */
  broken?(): void;
}

/** Decodes one stream of a window, a frame at a time. */
export class VideoStream {
  private decoder?: VideoDecoder;
  private waiting = new Map<number, (f: VideoFrame | undefined) => void>();
  private lastOutput = 0;
  private stall?: ReturnType<typeof setTimeout>;
  private failures = 0;
  /** Delta frames cannot be decoded until the next key frame. */
  needKey = true;
  /** It failed MAX_FAILURES times in a row: it decodes nothing more. */
  broken = false;

  constructor(
    readonly config: VideoConfig,
    private on: VideoStreamEvents,
  ) {
    this.open();
  }

  private open() {
    this.needKey = true;
    this.lastOutput = performance.now();
    try {
      this.decoder = new VideoDecoder({
        output: (f) => {
          this.lastOutput = performance.now();
          this.failures = 0;
          const done = this.waiting.get(f.timestamp);
          this.waiting.delete(f.timestamp);
          if (done) done(f);
          else f.close();
        },
        error: () => this.fail(),
      });
      this.decoder.configure({
        codec: this.config.codec,
        codedWidth: this.config.w,
        codedHeight: this.config.h,
        optimizeForLatency: true,
      });
    } catch {
      this.decoder = undefined;
      queueMicrotask(() => this.fail());
    }
  }

  /** Drops what is being decoded and starts over at the next key frame, or
   * gives up after MAX_FAILURES in a row. */
  private fail() {
    if (this.broken) return;
    for (const done of this.waiting.values()) done(undefined);
    this.waiting.clear();
    clearTimeout(this.stall);
    this.stall = undefined;
    try {
      this.decoder?.close();
    } catch {
      // Already closed by the error.
    }
    this.decoder = undefined;
    if (++this.failures >= MAX_FAILURES) {
      this.broken = true;
      this.on.broken?.();
      return;
    }
    this.open();
    this.on.error();
  }

  /** Starts over when nothing came out for DECODE_TIMEOUT while frames wait. */
  private watch() {
    if (this.stall !== undefined) return;
    this.stall = setTimeout(() => {
      this.stall = undefined;
      if (!this.waiting.size) return;
      if (performance.now() - this.lastOutput >= DECODE_TIMEOUT) this.fail();
      else this.watch();
    }, DECODE_TIMEOUT);
  }

  /** The decoded frame seq, or undefined when it cannot be decoded or was
   * held back by the decoder (it then comes to on.late). */
  decode(data: Uint8Array, key: boolean, seq: number): Promise<VideoFrame | undefined> {
    const d = this.decoder;
    if (!d || this.broken || (this.needKey && !key)) return Promise.resolve(undefined);
    this.needKey = false;
    return new Promise((resolve) => {
      const hold = setTimeout(() => {
        if (!this.waiting.has(seq)) return;
        this.waiting.set(seq, (f) => {
          if (f && this.on.late) this.on.late(f);
          else f?.close();
        });
        resolve(undefined);
      }, HOLD_MS);
      this.waiting.set(seq, (f) => {
        clearTimeout(hold);
        resolve(f);
      });
      this.watch();
      try {
        d.decode(new EncodedVideoChunk({ type: key ? 'key' : 'delta', timestamp: seq, data }));
      } catch {
        this.waiting.delete(seq);
        clearTimeout(hold);
        resolve(undefined);
        this.fail();
      }
    });
  }

  close() {
    for (const done of this.waiting.values()) done(undefined);
    this.waiting.clear();
    clearTimeout(this.stall);
    this.stall = undefined;
    try {
      this.decoder?.close();
    } catch {
      // Already closed.
    }
    this.decoder = undefined;
  }
}
