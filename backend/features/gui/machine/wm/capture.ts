// Capture batch scheduling, flow acknowledgement/encoding accounting,
// helper job/frame marshaling and periodic frame statistics reporting.
import { GUIEnc, GUIMessage, marshalFrameHeader } from '#shared/proto/agentproto/index.ts';
import type { Logger } from '#shared/lib/log.ts';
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
  type Stats,
  type Vid,
  type WMOptions,
  type Win,
  type XWin,
} from './model.ts';
import { windowHasChanges } from './tree.ts';
import { idleVideo, trackMotion, videoJob, videoResult } from './video.ts';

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
      if (rtt > 0 && d > 0) f.sample(rtt, ((f.delivered - s.delivered) * 1000) / d, now);
      f.sentAt = s.at;
    }
    if (f.probing && s.seq === f.probeSeq) {
      // Sent with nothing else on its way: the round trip without a
      // queue, shorter or longer than before.
      f.minRTT = now - s.at;
      f.minRTTAt = now;
      f.probing = false;
      f.probeSeq = 0;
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
  if (enc === Enc.Video || enc === Enc.VideoKey) {
    f.videoBytes = size;
  } else {
    const bpp = size / (j.r.w * j.r.h);
    f.bpp = f.bpp === 0 ? bpp : 0.8 * f.bpp + 0.2 * bpp;
  }
}

/** The messages of a frame: the announcement of a video stream it
 * starts, then the frame. */
export function frameMsgs(j: Capture, f: HFrame): Msg[] {
  const msgs: Msg[] = [];
  if (f.started)
    msgs.push({
      kind: GUIMessage.JSON,
      parts: [Buffer.from(JSON.stringify(videoEvent(j.window, f.started.codec, f.started.name, f.started.w, f.started.h)))],
    });
  const enc = f.enc === Enc.VideoKey ? GUIEnc.VideoKey : f.enc;
  const h = marshalFrameHeader({ window: j.window, layer: j.layer, x: j.r.x, y: j.r.y, w: j.r.w, h: j.r.h, enc, seq: j.seq });
  msgs.push({ kind: GUIMessage.Frame, parts: [h, f.data] });
  return msgs;
}

/** Translates planned captures into helper wire jobs, assigning stream IDs. */
export function buildHelperJobs(jobs: readonly Capture[], nextStreamId: () => number): Job[] {
  return jobs.map((j) => {
    if (j.video) {
      if (!j.vid) j.stream = nextStreamId();
      else j.stream = j.vid.id;
      return {
        window: j.window,
        drawable: j.layer,
        x: 0,
        y: 0,
        w: j.r.w,
        h: j.r.h,
        seq: j.seq,
        enc: Enc.Video,
        stream: j.stream,
        key: !!j.key,
        kinds: j.vid ? [] : (j.kinds ?? []),
      };
    }
    const enc = j.lossless || j.r.w * j.r.h < PNG_AREA ? Enc.PNG : Enc.JPEG;
    return { window: j.window, drawable: j.layer, x: j.r.x, y: j.r.y, w: j.r.w, h: j.r.h, seq: j.seq, enc };
  });
}

/** Whether any watched window or layer has pending work for the pump. */
export function hasPendingCapture(wins: ReadonlyMap<number, Win>, layers: ReadonlyMap<number, Layer>, clients: readonly Client[]): boolean {
  const pending = (w: XWin) => !isEmpty(clip(w.dirty, w.w, w.h)) || !isEmpty(clip(w.lossy, w.w, w.h));
  for (const m of wins.values()) {
    if (!m.watched) continue;
    if (m.vid || m.motion || pending(m) || clients.some((c) => c.stale.has(m.id))) return true;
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
  ctx: { retired: Vid[]; emit: (ev: object) => void; logger: Logger; stopVideo: (w: Win) => void },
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
    const ev = {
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
    } as Stats;
    const budget = m.flow.budget();
    if (budget) ev.budget = budget;
    const rtt = Math.round(m.flow.minRTT * 1000);
    if (rtt) ev.rtt_us = rtt;
    ev.latency_us = s.latency_us;
    ev.acked = s.acked;
    if (s.video) ev.video = s.video;
    if (m.vid) ev.encoder = m.vid.name;
    if (m.fallback) ev.fallback = m.fallback;
    ctx.emit({ ev: 'stats', stats: ev });
    m.stats = noStats();
    m.since = now;
  }
}

export interface CollectContext {
  readonly wins: Map<number, Win>;
  readonly layers: ReadonlyMap<number, Layer>;
  readonly clients: readonly Client[];
  readonly tools?: WMOptions['tools'];
  captureWindows?: MapIterator<Win>;
  stopVideo(m: Win): void;
  refresh(m: Win): void;
}

/** Decides what each watched window sends this tick within MAX_JOBS and
 * MAX_BATCH_PIXELS, resuming across windows when a batch fills. */
export function collectCaptures(ctx: CollectContext, now: number): Capture[] {
  const jobs: Capture[] = [];
  let pixelsLeft = MAX_BATCH_PIXELS;
  // Resume after the last window served when a batch fills, so windows
  // later in the map still get their turn under constant damage.
  for (const m of (ctx.captureWindows ??= ctx.wins.values())) {
    if (!m.watched) {
      ctx.stopVideo(m);
      continue;
    }
    repaceWindow(ctx.clients, m);
    resendStale(ctx.clients, m, ctx.refresh);
    trackMotion(m);
    let [room, slots] = m.flow.room(now);
    if (room <= 0 || slots <= 0) {
      if (windowHasChanges(ctx.layers, m)) m.stats.waits++;
      idleVideo(m, now, ctx.stopVideo);
      continue;
    }
    const f = m.flow;
    const take = (j: Capture, est: number) => {
      m.seq = (m.seq + 1) >>> 0;
      j.seq = m.seq;
      j.owner = m;
      // After a pause the rate is measured from now, not from the last
      // acknowledgement.
      let from = f.ackedAt;
      let first = f.sentAt;
      if (f.inflight.length === 0 || from === 0) {
        from = now;
        first = now;
      }
      f.inflight.push({ seq: m.seq, at: now, bytes: est, delivered: f.delivered, deliveredAt: from, firstSent: first });
      if (f.probing && f.probeSeq === 0) f.probeSeq = m.seq;
      f.bytes += est;
      room -= est;
      slots--;
      jobs.push(j);
      pixelsLeft -= j.r.w * j.r.h;
    };
    let sent = false;
    let ws: XWin[] = [m];
    const v = videoJob(m, now, ctx.tools, ctx.stopVideo);
    if (v) {
      if (v.r.w * v.r.h > pixelsLeft) return jobs;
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
    for (const w of ws) {
      if (room <= 0 || slots <= 0 || jobs.length === MAX_JOBS) break;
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
      // What does not fit is sent at a later tick.
      let rest = NO_RECT;
      let full = false;
      for (const t of tiles(r)) {
        full ||= jobs.length === MAX_JOBS || t.w * t.h > pixelsLeft;
        if (room <= 0 || slots <= 0 || full) {
          rest = union(rest, t);
          continue;
        }
        take({ window: m.id, layer: w.id, r: t, lossless, seq: 0 }, f.estimate(t));
        if (!lossless && t.w * t.h >= PNG_AREA) w.lossy = union(w.lossy, t);
      }
      if (lossless) w.lossy = rest;
      else w.dirty = rest;
      if (full) return jobs;
    }
    if (jobs.length === MAX_JOBS || pixelsLeft === 0) return jobs;
  }
  ctx.captureWindows = undefined;
  return jobs;
}
