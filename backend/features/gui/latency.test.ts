// How fast program windows come and keep coming, on a real display through
// the machine side and the GUI helper (extended: it waits on real time and
// programs). A browser is simulated at the end of a link of fixed bandwidth
// and round trip: it receives the window manager's frames in order,
// acknowledges each once it arrived and was drawn, and decodes video only
// from a key frame of a stream it was told of. The X program
// (e2e/fakes/xclient.ts) draws all the time, or for a few seconds after a
// key press after having been idle.
//
//   EXTENDED_TESTS=1 bun test features/gui/latency.test.ts   (Linux, Xvfb)
//   scripts/gui-it.sh features/gui/latency.test.ts           (in Docker)
//
// The video encoder is GUI_TEST_ENCODER (the gzip-compressed encoder of
// veldr-encoder for the architecture), else a stand-in that takes
// GUI_TEST_ENCODER_START_MS (default 1500: a GPU encoder starting on a busy
// GPU) to start. GUI_LATENCY_REPORT=1 prints each scenario's measurements.
// On a machine with a GPU: GUI_LATENCY_DISPLAY=xwayland draws on the GPU
// display, GUI_LATENCY_CODECS the kinds the browser decodes (vp8 by
// default; avc1,vp8 for H.264 from the GPU), and GUI_LATENCY_GLXGEARS the
// path of glxgears, which then draws all the time in a scenario of its
// own.
import { afterAll, describe, expect, test } from 'bun:test';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { posix } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { GUIDisplay, GUIEnc, GUIMessage, parseFrameHeader, readGUI, writeGUI, type GUIEvent } from '#shared/proto/agentproto/index.ts';
import { allowConsole } from '#shared/testdata/console-guard.ts';
import { machineOf, rig, until, type Rig } from '#machine/testing.ts';
import { machineAgent } from './agent.ts';
import { guiMachine } from './machine.ts';
import { lookPath } from './machine/gpu.ts';

const arch = process.arch === 'x64' ? 'amd64' : process.arch;
const helperBin =
  process.env.GUI_TEST_HELPER ?? posix.join(import.meta.dir, '..', '..', '..', 'dist', 'native', `gui-helper-linux-${arch}`);
const linux = process.platform === 'linux';
const haveXvfb = linux && ((await lookPath('Xvfb')) !== null || existsSync('/usr/bin/Xvfb'));
const haveHelper = existsSync(helperBin);
const display = process.env.GUI_LATENCY_DISPLAY === GUIDisplay.Xwayland ? GUIDisplay.Xwayland : GUIDisplay.Xvfb;
const codecs = (process.env.GUI_LATENCY_CODECS ?? 'vp8').split(',').filter(Boolean);
const glxgears = process.env.GUI_LATENCY_GLXGEARS ?? '';
const why = !linux ? 'Linux only' : !haveXvfb && display === GUIDisplay.Xvfb ? 'no Xvfb' : !haveHelper ? `no ${helperBin}` : '';

/** A stand-in for veldr-encoder: VP8 only, starting after
 * GUI_TEST_ENCODER_START_MS, a packet per frame of about the size a
 * real one makes. */
const STAND_IN_ENCODER = `#!/usr/bin/env bun
const a = process.argv.slice(2);
const arg = (k) => a[a.indexOf(k) + 1];
const w = Number(arg('-w')), h = Number(arg('-h')), kinds = arg('-kinds').split(',');
if (!kinds.includes('vp8')) {
  process.stdout.write('error no encoder for ' + kinds + '\\n');
  process.exit(0);
}
await new Promise((r) => setTimeout(r, Number(process.env.GUI_TEST_ENCODER_START_MS ?? 1500)));
process.stdout.write('ok libvpx ' + w + ' ' + h + '\\n');
const need = 4 + w * h * 4;
let parts = [], have = 0, n = 0;
for await (const c of process.stdin) {
  parts.push(c);
  have += c.length;
  while (have >= need) {
    let buf = Buffer.concat(parts);
    const key = (buf.readUInt32LE(0) & 1) || n === 0 ? 1 : 0;
    buf = buf.subarray(need);
    parts = [buf];
    have = buf.length;
    n++;
    const p = Buffer.alloc(Math.max(64, Math.trunc((w * h) / (key ? 10 : 60))), n & 0xff);
    const hdr = Buffer.alloc(8);
    hdr.writeUInt32LE(p.length, 0);
    hdr.writeUInt32LE(key, 4);
    process.stdout.write(Buffer.concat([hdr, p]));
  }
}
`;

/** The encoder to install: its gzip-compressed bytes and the digest of
 * what they decompress to. */
function encoder(): { gz: Buffer; digest: string; real: boolean } {
  const path = process.env.GUI_TEST_ENCODER;
  if (path) {
    const gz = readFileSync(path);
    return { gz, digest: createHash('sha256').update(gunzipSync(gz)).digest('hex'), real: true };
  }
  const script = Buffer.from(STAND_IN_ENCODER);
  return { gz: gzipSync(script), digest: createHash('sha256').update(script).digest('hex'), real: false };
}

interface Arrival {
  at: number;
  enc: number;
  seq: number;
  bytes: number;
  /** The frame starts an update of the window: its top left tile, or a
   * video frame. */
  top: boolean;
  /** Shown: a picture, or a video frame of a stream decoded from its key
   * frame. */
  shown: boolean;
}

const report = (name: string, v: Record<string, unknown>) => {
  if (process.env.GUI_LATENCY_REPORT) allowConsole(() => console.log(`gui latency ${name}: ${JSON.stringify(v)}`));
};

const round = (x: number) => Math.round(x);

const temps: string[] = [];
const rigs: Rig[] = [];
const kill: number[] = [];

afterAll(async () => {
  for (const pid of kill) {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      // gone
    }
  }
  for (const r of rigs) await r.close();
  for (const d of temps) rmSync(d, { recursive: true, force: true });
});

describe.skipIf(!process.env.EXTENDED_TESTS || !!why)('latency of program windows', () => {
  let xprog = '';

  function xclient(): string {
    if (process.env.GUI_TEST_XCLIENT) return process.env.GUI_TEST_XCLIENT;
    const dir = mkdtempSync('/tmp/gx-');
    temps.push(dir);
    const out = posix.join(dir, 'e2e-xclient');
    const src = posix.join(import.meta.dir, '..', '..', '..', 'e2e', 'fakes', 'xclient.ts');
    const r = spawnSync(process.execPath, ['build', '--compile', src, '--outfile', out], { cwd: dir, encoding: 'utf8' });
    return r.status === 0 ? out : '';
  }

  /** A browser at the end of a link: frames arrive after the link carried
   * them (bandwidth) and half the round trip, are drawn, and acknowledged
   * (arriving half a round trip later). */
  class Browser {
    readonly arrivals: Arrival[] = [];
    readonly events: GUIEvent[] = [];
    private linkFree = 0;
    private stream = '';
    private decoding = false;
    private readonly t0 = performance.now();
    private readonly send: (c: object) => Promise<void>;
    private readonly link: { mbit: number; rttMs: number; drawMs: number };

    constructor(send: (c: object) => Promise<void>, link: { mbit: number; rttMs: number; drawMs: number }) {
      this.send = send;
      this.link = link;
    }

    now(): number {
      return performance.now() - this.t0;
    }

    event(ev: GUIEvent): void {
      this.events.push(ev);
      if (ev.ev === 'video') {
        this.stream = ev.video?.codec ?? '';
        this.decoding = false;
      }
    }

    frame(payload: Buffer): void {
      const h = parseFrameHeader(payload);
      const now = this.now();
      const start = Math.max(this.linkFree, now);
      this.linkFree = start + (payload.length * 8) / (this.link.mbit * 1000);
      const arrive = this.linkFree + this.link.rttMs / 2;
      const video = h.enc === GUIEnc.Video || h.enc === GUIEnc.VideoKey;
      let shown = !video;
      if (video && this.stream) {
        if (h.enc === GUIEnc.VideoKey) this.decoding = true;
        shown = this.decoding;
      }
      const drawn = arrive + this.link.drawMs;
      setTimeout(
        () => {
          this.arrivals.push({ at: drawn, enc: h.enc, seq: h.seq, bytes: payload.length, top: h.x === 0 && h.y === 0, shown });
          void this.send({ cmd: 'ack', id: h.window, seq: h.seq }).catch(() => {});
        },
        Math.max(0, drawn + this.link.rttMs / 2 - now),
      );
    }

    /** Updates of the window shown in [from, to) (pictures of one update
     * count once). */
    shown(from: number, to: number): Arrival[] {
      return this.arrivals.filter((a) => a.shown && a.top && a.at >= from && a.at < to).sort((a, b) => a.at - b.at);
    }

    /** The longest time without a frame shown within [from, to). */
    maxGap(from: number, to: number): number {
      let last = from;
      let gap = 0;
      for (const a of this.shown(from, to)) {
        gap = Math.max(gap, a.at - last);
        last = a.at;
      }
      return Math.max(gap, to - last);
    }

    stats(): Array<Record<string, unknown>> {
      return this.events.filter((e) => e.ev === 'stats').map((e) => e.stats as unknown as Record<string, unknown>);
    }
  }

  /** A display with an encoder and the X program on it, watched by a
   * browser. */
  async function scene(args: string[], o: { program?: string; title?: string } = {}, link = { mbit: 40, rttMs: 30, drawMs: 3 }) {
    const bytes = readFileSync(helperBin);
    const r = await rig({
      features: [guiMachine({ helper: async () => ({ bytes, digest: createHash('sha256').update(bytes).digest('hex') }) })],
    });
    rigs.push(r);
    const m = machineOf(r.session);
    const signal = new AbortController().signal;
    const enc = encoder();
    const vs = await machineAgent.installVideo(m, enc.digest, enc.gz, { signal, timeoutMs: 120_000 });
    expect(vs?.video_encoders).toContain('vp8');
    if (process.env.GUI_LATENCY_REPORT) allowConsole(() => console.log(`gui latency encoders: ${(vs?.video_encoders ?? []).join(',')}`));
    const st = await machineAgent.request(m, 'start', { args: [display], signal, timeoutMs: 60_000 });
    expect(st.kind).toBe(display);
    kill.push(JSON.parse(readFileSync(posix.join(r.dirs.run, 'gui.json'), 'utf8')).pid);
    const { conn } = await machineAgent.attach(m, signal);
    const send = (c: object) => writeGUI(conn.stream, GUIMessage.JSON, Buffer.from(JSON.stringify(c)));
    const b = new Browser(send, link);
    void (async () => {
      try {
        for (;;) {
          const msg = await readGUI(conn.reader);
          if (msg.kind === GUIMessage.JSON) b.event(JSON.parse(msg.payload.toString()));
          else b.frame(msg.payload);
        }
      } catch {
        // ended
      }
    })();
    const program = o.program ?? (xprog || (xprog = xclient()));
    if (!program) throw new Error('failed to build xclient');
    const prog: ChildProcess = spawn(program, args, {
      env: { PATH: '/usr/bin:/bin', DISPLAY: st.display!, XAUTHORITY: st.xauthority!, vblank_mode: '0' },
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    kill.push(prog.pid!);
    const out: string[] = [];
    prog.stdout!.setEncoding('utf8');
    prog.stdout!.on('data', (s: string) => out.push(...s.split('\n').filter(Boolean)));
    const title = o.title ?? 'e2e window';
    await until(() => b.events.some((e) => e.ev === 'window' && e.window?.title === title), 'the window', 20_000);
    const w = b.events.find((e) => e.ev === 'window' && e.window?.title === title)!.window!;
    return { b, w, send, out, real: enc.real, close: () => (prog.kill(), conn.stream.destroy()) };
  }

  // A window that keeps changing from the start: its first frame comes at
  // once, pictures go on while the encoder starts, video follows.
  test('a window drawing all the time', async () => {
    const s = await scene(['--anim', '--texture', '--size', '1280x720']);
    const t0 = s.b.now();
    await s.send({ cmd: 'watch', id: s.w.id, codecs });
    await new Promise((r) => setTimeout(r, 8000));
    const first = s.b.shown(t0, Infinity)[0]?.at ?? Infinity;
    const video = s.b.arrivals.find((a) => a.shown && (a.enc === GUIEnc.Video || a.enc === GUIEnc.VideoKey))?.at ?? Infinity;
    const end = s.b.now();
    const last3 = s.b.shown(end - 3000, end).length / 3;
    const m = {
      encoder: s.real ? 'real' : 'stand-in',
      first_frame_ms: round(first - t0),
      first_video_ms: round(video - t0),
      max_gap_ms: round(s.b.maxGap(first, end)),
      fps_last_3s: round(last3),
      video_streams: s.b.events.filter((e) => e.ev === 'video' && e.video?.codec).length,
      stats: s.b.stats().slice(-3),
    };
    report('continuous', m);
    s.close();
    expect(m.first_frame_ms).toBeLessThan(1000);
    // Pictures keep coming while the encoder starts.
    expect(m.max_gap_ms).toBeLessThan(400);
    expect(m.first_video_ms).toBeLessThan(6000);
    expect(m.fps_last_3s).toBeGreaterThan(20);
  }, 60_000);

  // A window idle for longer than a stream lasts, then drawn for a few
  // seconds after a key press: the first frame follows the key at once and
  // the frame rate comes back within a second, without a stall while the
  // encoder (re)starts, and the stream is not left frozen.
  test('a window idle, then drawing after a key press', async () => {
    const s = await scene(['--burst', '4000', '--texture', '--size', '1280x720']);
    await s.send({ cmd: 'watch', id: s.w.id, codecs });
    // A first burst, then idle for longer than a stream outlives its
    // window's last change.
    await s.send({ cmd: 'focus', id: s.w.id });
    await s.send({ cmd: 'key', id: s.w.id, keycode: 38, down: true });
    await s.send({ cmd: 'key', id: s.w.id, keycode: 38 });
    await until(() => s.out.includes('burst'), 'the first burst', 10_000);
    await new Promise((r) => setTimeout(r, 4000 + 10_000));
    const runs = s.out.filter((l) => l === 'burst').length;
    const k = s.b.now();
    await s.send({ cmd: 'key', id: s.w.id, keycode: 38, down: true });
    await s.send({ cmd: 'key', id: s.w.id, keycode: 38 });
    await until(() => s.out.filter((l) => l === 'burst').length > runs, 'the second burst', 10_000);
    await new Promise((r) => setTimeout(r, 4500));
    const first = s.b.shown(k, Infinity)[0]?.at ?? Infinity;
    const m = {
      encoder: s.real ? 'real' : 'stand-in',
      key_to_frame_ms: round(first - k),
      max_gap_ms: round(s.b.maxGap(first, k + 3800)),
      fps_first_s: s.b.shown(k, k + 1000).length,
      fps_s2_s4: round(s.b.shown(k + 1000, k + 3800).length / 2.8),
      video_in_burst: s.b.shown(k, k + 4000).filter((a) => a.enc === GUIEnc.Video || a.enc === GUIEnc.VideoKey).length,
      stats: s.b.stats().slice(-5),
    };
    report('idle-then-burst', m);
    s.close();
    expect(m.key_to_frame_ms).toBeLessThan(300);
    expect(m.max_gap_ms).toBeLessThan(400);
    expect(m.fps_first_s).toBeGreaterThan(15);
    expect(m.fps_s2_s4).toBeGreaterThan(20);
  }, 90_000);
  // glxgears on the display, drawing as fast as it can: video comes, and
  // keeps coming.
  test.skipIf(!glxgears)(
    'glxgears',
    async () => {
      const s = await scene(['-geometry', '1280x720'], { program: glxgears, title: 'glxgears' });
      const t0 = s.b.now();
      await s.send({ cmd: 'watch', id: s.w.id, codecs });
      await new Promise((r) => setTimeout(r, 12_000));
      const first = s.b.shown(t0, Infinity)[0]?.at ?? Infinity;
      const video = s.b.arrivals.find((a) => a.shown && (a.enc === GUIEnc.Video || a.enc === GUIEnc.VideoKey))?.at ?? Infinity;
      const end = s.b.now();
      const m = {
        encoder: s.real ? 'real' : 'stand-in',
        first_frame_ms: round(first - t0),
        first_video_ms: round(video - t0),
        max_gap_ms: round(s.b.maxGap(first, end)),
        max_gap_last_6s_ms: round(s.b.maxGap(end - 6000, end)),
        fps_last_6s: round(s.b.shown(end - 6000, end).length / 6),
        video_streams: s.b.events.filter((e) => e.ev === 'video' && e.video?.codec).length,
        stats: s.b.stats().slice(-3),
      };
      report('glxgears', m);
      s.close();
      expect(m.first_frame_ms).toBeLessThan(1000);
      expect(m.max_gap_last_6s_ms).toBeLessThan(500);
      expect(m.fps_last_6s).toBeGreaterThan(15);
    },
    60_000,
  );
});
