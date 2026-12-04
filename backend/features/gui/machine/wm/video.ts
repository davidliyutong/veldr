// Video stream decisions, motion tracking, codec selection and encoder
// lifecycle for watched windows.
import type { Logger } from '#shared/lib/log.ts';
import { clip, isEmpty } from '../flow.ts';
import { In, message } from '../helper.ts';
import {
  VIDEO_IDLE,
  VIDEO_MAX_SIDE,
  VIDEO_MIN_SIDE,
  VIDEO_MOTION_SHARE,
  VIDEO_MOTION_TICKS,
  VIDEO_RETRY,
  VIDEO_RETRY_MAX,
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

/** Ends the window's stream: the helper closes the encoder, browsers drop
 * their decoder. */
export function stopVideo(m: Win, retired: Vid[], emit: (ev: object) => void): void {
  if (!m.vid) return;
  retired.push(m.vid);
  m.vid = null;
  emit(videoEvent(m.id));
}

/** The window's next video frame, if it is (or now becomes) sent as video
 * and has changed. */
export function videoJob(m: Win, now: number, tools: WMOptions['tools'] | undefined, onStop: (m: Win) => void): Capture | null {
  let kinds = videoKindsFor(m, tools);
  if (kinds.length > 0 && (m.w > VIDEO_MAX_SIDE || m.h > VIDEO_MAX_SIDE)) {
    kinds = [];
    m.fallback = 'too_large';
  }
  if (m.vid && (m.vid.w !== m.w || m.vid.h !== m.h || !sameList(kinds, m.vid.kinds))) {
    // Resized, or the kinds changed: the viewers now decode a preferred
    // stream, or a viewer does not decode this one. A stream of a later
    // kind because the first would not open (all NVENC sessions in use)
    // is kept until it ends.
    onStop(m);
  }
  if (kinds.length === 0) {
    onStop(m);
    return null;
  }
  if (!m.vid) {
    if (now < m.vidRetry) {
      m.fallback = 'failed';
      return null;
    }
    if (popcount12(m.motion) < VIDEO_MOTION_TICKS || m.w < VIDEO_MIN_SIDE || m.h < VIDEO_MIN_SIDE) return null;
  }
  if (isEmpty(clip(m.dirty, m.w, m.h))) {
    if (m.vid && now - m.lastVideo > VIDEO_IDLE) onStop(m);
    return null;
  }
  return {
    window: m.id,
    layer: m.id,
    r: m.all(),
    lossless: false,
    seq: 0,
    video: true,
    vid: m.vid,
    kinds,
    key: m.keyWanted || !m.vid,
  };
}

/** Ends the window's stream after VIDEO_IDLE without frames, also while
 * its flow holds frames back (a viewer that stopped acknowledging must
 * not keep an encoder and its GPU session). */
export function idleVideo(m: Win, now: number, onStop: (m: Win) => void): void {
  if (m.vid && now - m.lastVideo > VIDEO_IDLE) onStop(m);
}

/** Applies what sending a video frame did to window m (null when it is
 * gone): a started encoder becomes its stream, a failure sends it as
 * pictures until the retry delay. */
export function videoResult(
  m: Win | null,
  c: FrameCost,
  now: number,
  ctx: { retired: Vid[]; emit: (ev: object) => void; logger: Logger; stopVideo: (w: Win) => void },
): void {
  if (c.vidErr) {
    ctx.logger(`gui: video of window ${c.window}: ${c.vidErr}`);
    if (c.started) ctx.retired.push(c.started);
    if (!m) return;
    if (m.vid && c.vid && m.vid.id === c.vid.id) ctx.stopVideo(m);
    m.vidRetry = now + Math.min(VIDEO_RETRY * 2 ** Math.min(m.vidFails, 10), VIDEO_RETRY_MAX);
    m.vidFails++;
    m.fallback = 'failed';
    m.dirty = m.all();
    return;
  }
  if (!c.started) return;
  if (!m || !m.watched || m.vid) {
    ctx.retired.push(c.started);
    if (m && !m.vid) ctx.emit(videoEvent(m.id));
    return;
  }
  m.vid = c.started;
  m.vidFails = 0;
}

/** Sends close requests to the helper for all retired video streams. */
export function closeRetiredVideos(retired: Vid[], send: (b: Buffer) => void): void {
  for (const v of retired.splice(0)) {
    const b = Buffer.alloc(4);
    b.writeUInt32LE(v.id >>> 0);
    send(message(In.VideoClose, b));
  }
}
