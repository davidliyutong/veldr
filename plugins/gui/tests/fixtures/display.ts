// GUI attach streams and private display instances for the Linux suites.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { posix } from 'node:path';
import { gzipSync } from 'node:zlib';
import type { AgentStream } from '../../../../backend/kernel/machines/transport/session.ts';
import { GUIMessage, readGUI, writeGUI, type GUIEvent } from '../../../../backend/shared/proto/agentproto/index.ts';
import { rig, type Rig } from '../../../../backend/machine/testing.ts';
import { startToken } from '../../../../backend/machine/sys/proc.ts';
import { tempDir } from '../../../../backend/shared/testdata/tempdir.ts';
import { guiMachine } from '../../machine/index.ts';

const root = posix.join(import.meta.dir, '..', '..', '..', '..');
const arch = process.arch === 'x64' ? 'amd64' : process.arch;
export const helperBin = process.env.GUI_TEST_HELPER ?? posix.join(root, 'dist', 'native', `gui-helper-linux-${arch}`);
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

/** Hub side of an attached display. Only one reader consumes the stream,
 * including when a test is waiting for the display to end. */
export function displayStream(conn: AgentStream) {
  const send = (c: object) => writeGUI(conn.stream, GUIMessage.JSON, Buffer.from(JSON.stringify(c)));
  async function read(event: (e: GUIEvent) => void, frame: (data: Buffer) => void) {
    try {
      for (;;) {
        const msg = await readGUI(conn.reader).catch(() => undefined);
        if (!msg) return;
        if (msg.kind === GUIMessage.JSON) event(JSON.parse(msg.payload.toString()));
        else frame(msg.payload);
      }
    } finally {
      conn.reader.release();
    }
  }
  return { send, read };
}

export function displaySuite() {
  const rigs: Rig[] = [];
  const stops: (() => void)[] = [];
  let program = process.env.GUI_TEST_XCLIENT;

  function xclient() {
    if (program) return program;
    // Bun leaves a .<hash>.bun-build copy in the working directory.
    const dir = tempDir('/tmp/gx-');
    const out = posix.join(dir, 'e2e-xclient');
    const src = posix.join(root, 'e2e', 'fakes', 'xclient.ts');
    const r = spawnSync(process.execPath, ['build', '--compile', src, '--outfile', out], { cwd: dir, encoding: 'utf8' });
    if (r.status !== 0) return '';
    program = out;
    return out;
  }

  async function guiRig(o: Parameters<typeof guiMachine>[0] = {}) {
    const bytes = readFileSync(helperBin);
    const helper = { bytes, digest: digest(bytes) };
    const r = await rig({ features: [guiMachine({ helper: async () => helper, ...o })] });
    rigs.push(r);
    return r;
  }

  // The display can restart and an X client can exit before suite teardown.
  function track(pid: number) {
    const token = startToken(pid);
    function stop() {
      if (!token || startToken(pid) !== token) return;
      try {
        process.kill(pid, 'SIGTERM');
      } catch {
        // The process exited in the meantime.
      }
    }
    stops.push(stop);
    return stop;
  }

  function server(r: Rig) {
    const { pid } = JSON.parse(readFileSync(posix.join(r.dirs.run, 'gui.json'), 'utf8'));
    if (!Number.isSafeInteger(pid) || pid <= 1) throw new Error('missing display pid');
    return { pid, stop: track(pid) };
  }

  async function close() {
    for (const stop of stops) stop();
    await Promise.all(rigs.map((r) => r.close()));
  }

  return { xclient, guiRig, track, server, close };
}

/** VP8 packets. Only the latency scenarios model startup and encoded sizes. */
export function standInEncoder(mode: 'integration' | 'latency') {
  const script = Buffer.from(`#!/usr/bin/env bun
const a = process.argv.slice(2);
const arg = (k) => a[a.indexOf(k) + 1];
const w = Number(arg('-w')), h = Number(arg('-h')), kinds = arg('-kinds').split(',');
if (!kinds.includes('vp8')) {
  process.stdout.write('error no encoder for ' + kinds + '\\n');
  process.exit(0);
}
const latency = ${mode === 'latency'};
if (latency) await new Promise((r) => setTimeout(r, Number(process.env.GUI_TEST_ENCODER_START_MS ?? 1500)));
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
    const p = latency ? Buffer.alloc(Math.max(64, Math.trunc((w * h) / (key ? 10 : 60))), (n + 1) & 0xff) : Buffer.from('frame ' + n);
    n++;
    const hdr = Buffer.alloc(8);
    hdr.writeUInt32LE(p.length, 0);
    hdr.writeUInt32LE(key, 4);
    process.stdout.write(Buffer.concat([hdr, p]));
  }
}
`);
  return { gz: gzipSync(script), digest: digest(script) };
}
