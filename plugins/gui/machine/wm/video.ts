// Video stream decisions, motion tracking, codec selection and encoder
// lifecycle for watched windows. A stream's encoder starts apart from the
// capture batches (In.VideoOpen; pictures go until Out.VideoReady says it
// runs), and a stream that ends because its window was still or no longer
// watched keeps its encoder for VIDEO_WARM: the window moving again
// resumes it with a key frame.
import type { Logger } from '../../../../backend/shared/lib/log.ts';
import { clip, isEmpty } from '../flow.ts';
import { In, message, type HVideoReady } from '../helper.ts';
import {
  VIDEO_IDLE,
  VIDEO_MAX_SIDE,
  VIDEO_MIN_SIDE,
  VIDEO_MOTION_SHARE,
  VIDEO_MOTION_TICKS,
  VIDEO_OPEN_TICKS,
  VIDEO_RETRY,
  VIDEO_RETRY_MAX,
  VIDEO_WARM,
  videoEvent,
  type Capture,
  type FrameCost,
  type Vid,
  type WMOptions,
  type Win,
} from './model.ts';

const popcount12 = (v: number) => {
  let n = 0;
  for (let b = v & 0xfff; b; b &= b - 1) n++;
  return n;
};

const sameList = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((x, i) => x === b[i]);

const hex = (b: number) => b.toString(16).padStart(2, '0');

/** The WebCodecs codec string of a stream of encoder name, from one of its
 * key frames: avc1's profile, constraints and level from its sequence
 * parameter set; vp8. */
export function codecOf(name: string, key: Uint8Array): string {
  if (!name.startsWith('h264')) return 'vp8';
  for (let i = 0; i + 6 < key.length; i++)
    if (key[i] === 0 && key[i + 1] === 0 && key[i + 2] === 1 && (key[i + 3] & 0x1f) === 7)
      return `avc1.${hex(key[i + 4])}${hex(key[i + 5])}${hex(key[i + 6])}`;
  return 'avc1.640033';
}

/** Records whether the window's pending changes cover a large part of it;
 * called once per tick. */
export function trackMotion(m: Win): void {
  const d = clip(m.dirty, m.w, m.h);
  const big = !isEmpty(d) && d.w * d.h * VIDEO_MOTION_SHARE >= m.w * m.h;
  m.motion = ((m.motion << 1) | (big ? 1 : 0)) & 0xffff;
}

/** The stream kinds both the viewers and the encoder handle, in the
 * viewers' order; notes why there are none. */
export function videoKindsFor(m: Win, tools?: WMOptions['tools']): string[] {
  m.fallback = '';
  if (m.codecs.length === 0) return [];
  const { bin, kinds } = tools?.() ?? { bin: '', kinds: [] };
  if (!bin) {
    m.fallback = 'unavailable';
    return [];
  }
  const out = m.codecs.filter((c) => kinds.includes(c));
  if (out.length === 0) m.fallback = 'no_codec';
  return out;
}

/** Ends the window's stream for good: browsers drop their decoder, the
 * helper closes the encoder (also one that starts). */
export function stopVideo(m: Win, retired: Vid[], emit: (ev: object) => void): void {
  if (m.opening) {
    retired.push(m.opening);
    m.opening = null;
  }
  if (!m.vid) return;
  retired.push(m.vid);
  m.vid = null;
  emit(videoEvent(m.id));
}

/** Ends the window's stream for its viewers and keeps its encoder for
 * VIDEO_WARM (one kept before is closed). */
export function parkVideo(m: Win, now: number, retired: Vid[], emit: (ev: object) => void): void {
  if (!m.vid) return;
  if (m.warm) retired.push(m.warm);
  m.warm = m.vid;
  m.warmUntil = now + VIDEO_WARM;
  m.vid = null;
  emit(videoEvent(m.id));
}

/** Closes every encoder of window m (it is gone, or the window manager
 * ends); its viewers are told by the caller. */
export function dropStreams(m: Win, retired: Vid[]): void {
  for (const v of [m.vid, m.opening, m.warm]) if (v) retired.push(v);
  m.vid = null;
  m.opening = null;
  m.warm = null;
}

/** Closes the encoder kept for window m once VIDEO_WARM passed. */
export function expireWarm(m: Win, now: number, retired: Vid[]): void {
  if (m.warm && now >= m.warmUntil) {
    retired.push(m.warm);
    m.warm = null;
  }
}

export interface VideoContext {
  /** Ends the stream for good, or for its viewers keeping the encoder. */
  stop(m: Win): void;
  park(m: Win): void;
  /** Starts an encoder for the window (In.VideoOpen). */
  open(m: Win, kinds: string[]): void;
  /** Closes an encoder no stream uses. */
  retire(v: Vid): void;
}

/** The window's next video frame, if it is sent as video and has changed.
 * A window that starts moving starts an encoder (VIDEO_OPEN_TICKS) and
 * goes as pictures until it runs; it is sent as video from then on, or at
 * once with the encoder kept warm. */
export function videoJob(m: Win, now: number, tools: WMOptions['tools'] | undefined, ctx: VideoContext): Capture | null {
  let kinds = videoKindsFor(m, tools);
  if (kinds.length > 0 && (m.w > VIDEO_MAX_SIDE || m.h > VIDEO_MAX_SIDE)) {
    kinds = [];
    m.fallback = 'too_large';
  }
  // A stream fits while the window keeps its size and the viewers decode
  // what it was started for. A stream of a later kind because the first
  // would not open (all NVENC sessions in use) is kept until it ends.
  const fits = (v: Vid) => v.w === m.w && v.h === m.h && sameList(kinds, v.kinds);
  if (m.vid && !fits(m.vid)) ctx.stop(m);
  if (m.opening && !fits(m.opening)) {
    ctx.retire(m.opening);
    m.opening = null;
  }
  if (m.warm && !fits(m.warm)) {
    ctx.retire(m.warm);
    m.warm = null;
  }
  if (kinds.length === 0) {
    ctx.stop(m);
    return null;
  }
  if (!m.vid) {
    if (now < m.vidRetry) {
      m.fallback = 'failed';
      return null;
    }
    if (m.w < VIDEO_MIN_SIDE || m.h < VIDEO_MIN_SIDE) return null;
    const moving = popcount12(m.motion);
    if (m.warm && m.motion & 1) {
      m.vid = m.warm;
      m.warm = null;
      m.keyWanted = true;
    } else {
      if (moving >= VIDEO_OPEN_TICKS && !m.opening && !m.warm) ctx.open(m, kinds);
      if (moving >= VIDEO_MOTION_TICKS && m.opening) m.fallback = 'starting';
      return null;
    }
  }
  if (isEmpty(clip(m.dirty, m.w, m.h))) {
    if (now - m.lastVideo > VIDEO_IDLE) ctx.park(m);
    return null;
  }
  return { window: m.id, layer: m.id, r: m.all(), lossless: false, seq: 0, video: true, vid: m.vid, key: m.keyWanted };
}

/** Ends the window's stream after VIDEO_IDLE without frames, also while
 * its flow holds frames back (a viewer that stopped acknowledging must
 * not keep a stream going); its encoder stays warm. */
export function idleVideo(m: Win, now: number, park: (m: Win) => void): void {
  if (m.vid && now - m.lastVideo > VIDEO_IDLE) park(m);
}

/** Applies the helper's answer to a stream's start: the window's stream
 * once it runs (announced with its first key frame), else pictures until
 * the retry delay. An answer for a stream no window waits for closes it. */
export function videoReady(m: Win | undefined, r: HVideoReady, now: number, ctx: { retire(v: Vid): void; logger: Logger }): void {
  const v = m?.opening;
  if (!m || !v || v.id !== r.stream) {
    if (r.ok) ctx.retire({ id: r.stream, w: 0, h: 0, kinds: [], name: r.name });
    return;
  }
  m.opening = null;
  if (!r.ok) {
    ctx.logger(`gui: video of window ${m.id}: ${r.error || 'the encoder did not start'}`);
    failed(m, now);
    return;
  }
  const vid: Vid = { id: v.id, w: v.w, h: v.h, kinds: v.kinds, name: r.name, cw: r.w || v.w, ch: r.h || v.h };
  if (!m.watched) {
    if (m.warm) ctx.retire(m.warm);
    m.warm = vid;
    m.warmUntil = now + VIDEO_WARM;
    return;
  }
  m.vid = vid;
  m.keyWanted = true;
  m.lastVideo = now;
}

/** Pictures until the retry delay, doubling with each failure in a row. */
function failed(m: Win, now: number): void {
  m.vidRetry = now + Math.min(VIDEO_RETRY * 2 ** Math.min(m.vidFails, 10), VIDEO_RETRY_MAX);
  m.vidFails++;
  m.fallback = 'failed';
  m.dirty = m.all();
}

/** Applies what sending a video frame did to window m (null when it is
 * gone): a failure ends the stream and sends pictures until the retry
 * delay; a frame encoded resets the failures. */
export function videoResult(m: Win | null, c: FrameCost, now: number, ctx: { logger: Logger; stopVideo: (w: Win) => void }): void {
  if (c.vidErr) {
    ctx.logger(`gui: video of window ${c.window}: ${c.vidErr}`);
    if (!m) return;
    if (m.vid && c.vid && m.vid.id === c.vid.id) ctx.stopVideo(m);
    failed(m, now);
    return;
  }
  if (m && c.vid) m.vidFails = 0;
}

/** Sends close requests to the helper for all retired video streams. */
export function closeRetiredVideos(retired: Vid[], send: (b: Buffer) => void): void {
  for (const v of retired.splice(0)) {
    const b = Buffer.alloc(4);
    b.writeUInt32LE(v.id >>> 0);
    send(message(In.VideoClose, b));
  }
}
