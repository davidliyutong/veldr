// Capture batch scheduling, flow acknowledgement/encoding accounting,
// helper job/frame marshaling and periodic frame statistics reporting.
import { GUIEnc, GUIMessage, marshalFrameHeader, type GUIStats } from '../../../../backend/shared/proto/agentproto/index.ts';
import type { Logger } from '../../../../backend/shared/lib/log.ts';
import { NO_RECT, after, clip, isEmpty, tiles, union } from '../flow.ts';
import { Enc, MAX_BATCH_PIXELS, MAX_JOBS, type HFrame, type Job } from '../helper.ts';
import { repaceWindow, resendStale } from './clients.ts';
import {
  PNG_AREA,
  SETTLE,
  STATS_EVERY,
  noStats,
  videoEvent,
  type Capture,
  type Client,
  type FrameCost,
  type Layer,
  type Msg,
  type Vid,
  type WMOptions,
  type Win,
  type XWin,
} from './model.ts';
import { windowHasChanges } from './tree.ts';
import { codecOf, idleVideo, trackMotion, videoJob, videoResult, type VideoContext } from './video.ts';

/** Windows the controller sent input within this long are served first
 * when a batch cannot take every window's changes. */
export const INPUT_FIRST_MS = 1000;

/** Takes the frames up to seq off the inflight list, measuring the round
 * trip of seq and what was delivered meanwhile. */
export function ackedAt(m: Win, seq: number, now: number): void {
  const f = m.flow;
  let n = 0;
  for (const s of f.inflight) {
    if (after(s.seq, seq)) break;
    f.bytes -= s.bytes;
    f.delivered += s.bytes;
    if (s.seq === seq) {
      const rtt = now - s.at;
      m.stats.latency_us += Math.round(rtt * 1000);
      m.stats.acked++;
      const d = Math.max(now - s.deliveredAt, s.at - s.firstSent);
      if (rtt > 0 && d > 0) f.sample(rtt, ((f.delivered - s.delivered) * 1000) / d, now, s.appLimited);
      f.sentAt = s.at;
    }
    if (f.probing && s.seq === f.probeSeq) {
      // Sent once the queue drained: the round trip measured (above)
      // stands for the link until the budget holds frames back again.
      f.probing = false;
      f.probeSeq = 0;
      f.lowRTTAt = now;
    }
    n++;
  }
  f.inflight.splice(0, n);
  f.ackedAt = now;
}

/** Puts the size of an encoded frame in its window's flow, or takes a
 * frame that will not be sent off it (size null). */
export function recordEncoded(wins: ReadonlyMap<number, Win>, j: Capture, size: number | null, enc: number): void {
  const m = wins.get(j.window);
  if (!m) return;
  const f = m.flow;
  const i = f.inflight.findIndex((s) => s.seq === j.seq);
  if (i < 0) return;
  if (size === null) {
    f.bytes -= f.inflight[i].bytes;
    f.inflight.splice(i, 1);
    if (f.probeSeq === j.seq) f.probeSeq = 0; // the next frame probes
    return;
  }
  f.bytes += size - f.inflight[i].bytes;
  f.inflight[i].bytes = size;
  if (enc === Enc.Video || enc === Enc.VideoKey) f.videoBytes = size;
  else f.sized(size, j.r.w * j.r.h, enc === Enc.PNG);
}

/** The messages of a frame: a key frame of a video stream after the
 * stream's announcement (each key frame repeats it, so that a viewer that
 * missed the start, or whose decoder failed, decodes from there), then the
 * frame. */
export function frameMsgs(j: Capture, f: HFrame): Msg[] {
  const msgs: Msg[] = [];
  const v = j.vid;
  if (v && f.enc === Enc.VideoKey) {
    v.codec ??= codecOf(v.name, f.data);
    msgs.push({
      kind: GUIMessage.JSON,
      parts: [Buffer.from(JSON.stringify(videoEvent(j.window, v.codec, v.name, v.cw ?? v.w, v.ch ?? v.h)))],
    });
  }
  const enc = f.enc === Enc.VideoKey ? GUIEnc.VideoKey : f.enc;
  const h = marshalFrameHeader({ window: j.window, layer: j.layer, x: j.r.x, y: j.r.y, w: j.r.w, h: j.r.h, enc, seq: j.seq });
  msgs.push({ kind: GUIMessage.Frame, parts: [h, f.data] });
  return msgs;
}

/** Translates planned captures into helper wire jobs. */
export function buildHelperJobs(jobs: readonly Capture[]): Job[] {
  return jobs.map((j) => {
    if (j.video)
      return {
        window: j.window,
        drawable: j.layer,
        x: 0,
        y: 0,
        w: j.r.w,
        h: j.r.h,
        seq: j.seq,
        enc: Enc.Video,
        stream: j.vid!.id,
        key: !!j.key,
      };
    const enc = j.lossless || j.r.w * j.r.h < PNG_AREA ? Enc.PNG : Enc.JPEG;
    return { window: j.window, drawable: j.layer, x: j.r.x, y: j.r.y, w: j.r.w, h: j.r.h, seq: j.seq, enc };
  });
}

/** Whether any watched window or layer has pending work for the pump. */
export function hasPendingCapture(wins: ReadonlyMap<number, Win>, layers: ReadonlyMap<number, Layer>, clients: readonly Client[]): boolean {
  const pending = (w: XWin) => !isEmpty(clip(w.dirty, w.w, w.h)) || !isEmpty(clip(w.lossy, w.w, w.h));
  for (const m of wins.values()) {
    if (!m.watched) continue;
    if (m.vid || m.opening || m.motion || pending(m) || clients.some((c) => c.stale.has(m.id))) return true;
    for (const id of m.layers) {
      const l = layers.get(id);
      if (l && pending(l)) return true;
    }
  }
  return false;
}

/** Adds frame costs to their windows' stats and reports the stats of
 * watched windows every STATS_EVERY. */
export function accountFrameCosts(
  wins: ReadonlyMap<number, Win>,
  costs: readonly FrameCost[],
  now: number,
  ctx: { emit: (ev: object) => void; logger: Logger; stopVideo: (w: Win) => void },
): void {
  for (const c of costs) {
    let m = wins.get(c.window) ?? null;
    if (c.owner && c.owner !== m) m = null;
    videoResult(m, c, now, ctx);
    if (!m || c.enc === Enc.None) continue;
    const st = m.stats;
    st.frames++;
    if (c.enc === Enc.JPEG) st.jpeg++;
    else if (c.enc === Enc.PNG) st.png++;
    else st.video = (st.video ?? 0) + 1;
    st.pixels += c.pixels;
    st.bytes += c.bytes;
    st.capture_us += c.captureUs;
    st.convert_us += c.convertUs;
    st.encode_us += c.encodeUs;
  }
  for (const m of wins.values()) {
    if (!m.watched || now - m.since < STATS_EVERY) continue;
    const s = m.stats;
    const budget = m.flow.budget();
    const rtt = Math.round(m.flow.minRTT * 1000);
    const ev: GUIStats = {
      window: m.id,
      interval_us: Math.round((now - m.since) * 1000),
      updates: s.updates,
      frames: s.frames,
      jpeg: s.jpeg,
      png: s.png,
      pixels: s.pixels,
      bytes: s.bytes,
      capture_us: s.capture_us,
      convert_us: s.convert_us,
      encode_us: s.encode_us,
      waits: s.waits,
      ...(budget && { budget }),
      ...(rtt && { rtt_us: rtt }),
      latency_us: s.latency_us,
      acked: s.acked,
    };
    if (s.video) ev.video = s.video;
    if (m.vid) ev.encoder = m.vid.name;
    if (m.fallback) ev.fallback = m.fallback;
    ctx.emit({ ev: 'stats', stats: ev });
    m.stats = noStats();
    m.since = now;
  }
}

export interface CollectContext extends VideoContext {
  readonly wins: Map<number, Win>;
  readonly layers: ReadonlyMap<number, Layer>;
  readonly clients: readonly Client[];
  readonly tools?: WMOptions['tools'];
  readonly retired: Vid[];
  captureWindows?: MapIterator<Win>;
  refresh(m: Win): void;
}

/** Decides what each watched window sends this tick within MAX_JOBS and
 * MAX_BATCH_PIXELS: windows the controller sent input lately first, then
 * the others, resuming across windows when a batch fills. */
export function collectCaptures(ctx: CollectContext, now: number): Capture[] {
  const jobs: Capture[] = [];
  const left = { pixels: MAX_BATCH_PIXELS };
  const served = new Set<number>();
  for (const m of ctx.wins.values()) {
    if (!m.watched || now - m.inputAt > INPUT_FIRST_MS) continue;
    served.add(m.id);
    if (collectWindow(ctx, m, now, jobs, left)) return jobs;
  }
  // Resume after the last window served when a batch fills, so windows
  // later in the map still get their turn under constant damage.
  for (const m of (ctx.captureWindows ??= ctx.wins.values())) {
    if (served.has(m.id)) continue;
    if (!m.watched) {
      ctx.park(m);
      continue;
    }
    if (collectWindow(ctx, m, now, jobs, left)) return jobs;
  }
  ctx.captureWindows = undefined;
  return jobs;
}

/** Adds what window m sends this tick to jobs; true once the batch is
 * full. */
function collectWindow(ctx: CollectContext, m: Win, now: number, jobs: Capture[], left: { pixels: number }): boolean {
  repaceWindow(ctx.clients, m);
  resendStale(ctx.clients, m, ctx.refresh);
  trackMotion(m);
  const f = m.flow;
  let [room, slots] = f.room(now);
  if (room <= 0 || slots <= 0) {
    if (windowHasChanges(ctx.layers, m)) {
      m.stats.waits++;
      f.limited(now);
    }
    idleVideo(m, now, (w) => ctx.park(w));
    return false;
  }
  const first = f.inflight.length;
  const take = (j: Capture, est: number) => {
    m.seq = (m.seq + 1) >>> 0;
    j.seq = m.seq;
    j.owner = m;
    // After a pause the rate is measured from now, not from the last
    // acknowledgement.
    let from = f.ackedAt;
    let firstSent = f.sentAt;
    if (f.inflight.length === 0 || from === 0) {
      from = now;
      firstSent = now;
    }
    // Room left after it: the budget did not hold it back (unless the
    // window turns out to have more than fits, below).
    const appLimited = room - est > 0;
    f.inflight.push({ seq: m.seq, at: now, bytes: est, delivered: f.delivered, deliveredAt: from, firstSent, appLimited });
    if (f.probing && f.probeSeq === 0) f.probeSeq = m.seq;
    f.bytes += est;
    room -= est;
    slots--;
    jobs.push(j);
    left.pixels -= j.r.w * j.r.h;
  };
  let sent = false;
  let limited = false;
  let ws: XWin[] = [m];
  const v = videoJob(m, now, ctx.tools, ctx);
  if (v) {
    if (v.r.w * v.r.h > left.pixels) return true;
    m.keyWanted = false;
    m.lastVideo = now;
    m.dirty = NO_RECT;
    m.lossy = m.all(); // sent again as PNG once the window settles
    take(v, Math.max(f.videoBytes, 1));
    sent = true;
    m.stats.updates++;
    ws = []; // only its layers, as pictures
  }
  for (const id of m.layers) {
    const l = ctx.layers.get(id);
    if (l) ws.push(l);
  }
  let full = false;
  for (const w of ws) {
    if (room <= 0 || slots <= 0 || jobs.length === MAX_JOBS) {
      limited ||= !isEmpty(clip(w.dirty, w.w, w.h));
      break;
    }
    let r = clip(w.dirty, w.w, w.h);
    let lossless = false;
    if (isEmpty(r)) {
      // Settled: replace what was sent as JPEG.
      if (isEmpty(w.lossy) || now - w.changed < SETTLE) continue;
      r = clip(w.lossy, w.w, w.h);
      lossless = true;
      if (isEmpty(r)) {
        w.lossy = NO_RECT;
        continue;
      }
    }
    if (!sent) {
      sent = true;
      m.stats.updates++;
    }
    // What does not fit is sent at a later tick. A lossless tile waits
    // for room for all of it: it replaces what was shown already and must
    // not hold back the next change.
    let rest = NO_RECT;
    for (const t of tiles(r)) {
      full ||= jobs.length === MAX_JOBS || t.w * t.h > left.pixels;
      const est = f.estimate(t, lossless || t.w * t.h < PNG_AREA);
      // (Before a lossless picture was measured, one goes on any room.)
      const fits = lossless ? room >= est || f.inflight.length === 0 || (f.pngBpp === 0 && room > 0) : room > 0;
      if (!fits || slots <= 0 || full) {
        rest = union(rest, t);
        continue;
      }
      take({ window: m.id, layer: w.id, r: t, lossless, seq: 0 }, est);
      if (!lossless && t.w * t.h >= PNG_AREA) w.lossy = union(w.lossy, t);
    }
    if (lossless) w.lossy = rest;
    else {
      w.dirty = rest;
      limited ||= !isEmpty(rest);
    }
    if (full) break;
  }
  if (limited) {
    // The budget, not the window, held changes back: what was sent
    // measures the link.
    f.limited(now);
    for (const s of f.inflight.slice(first)) s.appLimited = false;
  }
  return full || jobs.length === MAX_JOBS || left.pixels === 0;
}
