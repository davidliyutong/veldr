// Run once per build inside an isolated comparison container. Time the same
// client endpoint and payload on both builds, including a real terminal reply
// while a bulk download has outstanding data. Only counters go to stdout.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { existsSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { smokeDesktop, type DesktopProbe } from '../../backend/scripts/desktop-smoke.ts';
import { creditFrame, decodeFrame, encodeFrame, FrameKind } from '../../packages/hub-contract/src/terminal.ts';
import { reconnected } from './reconnect.ts';
import { runRemote } from './remote.ts';
import { waitForLocal } from './workspace.ts';

const source = Buffer.alloc((8 << 20) + 19);
for (let i = 0; i < source.length; i++) source[i] = (i * 17 + (i >> 16)) % 251;
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const digest = sha(source);
export const results: Record<string, unknown> = {};
const candidate = process.argv.includes('--candidate');

const scenarios = ['single', 'parallel', 'slow'] as const;
type Scenario = (typeof scenarios)[number];

export function sample(link: string, machine = 'local'): DesktopProbe {
  return async (...args) => {
    for (const scenario of scenarios) {
      await transfer(link, machine, scenario)(...args);
      if (!process.argv.includes('--scenarios')) break;
    }
  };
}

function transfer(link: string, machine: string, scenario: Scenario): DesktopProbe {
  return async (home, request, signal, connect, core) => {
    if (process.argv.includes('--trace-p0')) {
      assert.ok(!candidate && existsSync('/.dockerenv'));
      writeFileSync('/tmp/hie-phase.next', link, { flag: 'wx', mode: 0o644 });
      renameSync('/tmp/hie-phase.next', '/tmp/hie-phase');
    }
    if (machine === 'local') await waitForLocal(request, signal);
    const id = scenario === 'single' ? link : link + '_' + scenario;
    const files = [source];
    if (scenario === 'parallel') files.push(Buffer.from(source).reverse());
    const paths = files.map((_, i) => new URLSearchParams({ path: join(home, id + (i || '') + '.bin') }));
    const digests = files.map((data, i) => (i ? sha(data) : digest));
    const ready = Promise.withResolvers<void>();
    const exit = Promise.withResolvers<void>();
    const echoed = Promise.withResolvers<number>();
    const failed = Promise.withResolvers<never>();
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(45_000)]);
    deadline.addEventListener('abort', () => failed.reject(Error(link + ' timed out')), { once: true });
    const wait = <T>(p: Promise<T>) => Promise.race([p, failed.promise]);
    let stream = 0,
      text = '',
      sent = 0,
      started = false,
      ended = false;
    const send = (body: object) => channel.send(JSON.stringify(body));
    const channel = connect('/api/v1/term', {
      open() {
        send({ t: 'sub', m: machine });
      },
      close(code, reason) {
        if (!ended) failed.reject(Error('unexpected close ' + code + ' ' + reason));
      },
      message(raw) {
        try {
          if (typeof raw !== 'string') {
            const frame = decodeFrame(raw);
            assert.ok(frame);
            if (frame.kind === FrameKind.Resize) return;
            assert.equal(frame.stream, stream);
            text += Buffer.from(frame.payload).toString();
            channel.send(creditFrame(stream, frame.payload.byteLength));
            if (text.includes('READY')) ready.resolve();
            if (sent && text.includes('ACK:17029')) echoed.resolve(performance.now() - sent);
            return;
          }
          const m = JSON.parse(raw);
          if (m.error) throw Error(m.error.code ?? 'terminal error');
          if (m.t === 'backend' && m.state === 'ready' && !started) {
            started = true;
            send({
              t: 'call',
              rid: 1,
              m: machine,
              method: 'terminal.run',
              params: {
                argv: ['/bin/sh', '-c', 'stty -echo; printf "READY\\n"; read line; printf "ACK:%s\\n" "$line"; exit 23'],
                cwd: home,
              },
            });
          } else if (m.t === 'res' && m.rid === 1) {
            assert.ok(m.result.address);
            send({ t: 'attach', rid: 2, m: machine, terminal: m.result.address, cols: 80, rows: 24, observe: false });
          } else if (m.t === 'attached' && m.rid === 2) stream = m.s;
          else if (m.t === 'closed' && m.s === stream) {
            assert.ok(text.includes('ACK:17029'));
            assert.equal(m.exit_code, 23);
            ended = true;
            exit.resolve();
          }
        } catch (err) {
          failed.reject(err);
        }
      },
    });
    try {
      await wait(ready.promise);
      const t0 = performance.now();
      await Promise.all(
        files.map(async (data, i) => {
          const uploaded = await request('POST', '/api/m/' + machine + '/p/files/upload?' + paths[i], data, [
            ['content-length', String(data.length)],
          ]);
          assert.ok(uploaded.ok, id + ' upload ' + uploaded.status);
          await uploaded.json();
        }),
      );
      const t1 = performance.now();
      const downloaded = await Promise.all(
        paths.map(async (path) => {
          const body = await request('GET', '/api/m/' + machine + '/file?' + path);
          assert.equal(body.status, 200);
          const chunks: Uint8Array[] = [];
          const reader = body.body!.getReader();
          let count = 0,
            pauseAt = 512 << 10;
          for (;;) {
            const chunk = await wait(reader.read());
            if (chunk.done) break;
            chunks.push(chunk.value);
            count += chunk.value.length;
            if (!sent && count >= source.length / 4) {
              assert.ok(count < source.length);
              sent = performance.now();
              channel.send(encodeFrame(stream, FrameKind.Data, Buffer.from('17029\n')));
            }
            // Pace by bytes, independently of the provider's framing.
            while (scenario === 'slow' && count >= pauseAt && pauseAt < source.length) {
              pauseAt += 512 << 10;
              await delay(16, undefined, { signal: deadline });
            }
          }
          assert.equal(count, source.length);
          return chunks;
        }),
      );
      const t2 = performance.now();
      const bytes = source.length * files.length;
      assert.deepEqual(
        downloaded.map((parts) => sha(Buffer.concat(parts))),
        digests,
      );
      const echoMs = await wait(echoed.promise);
      await wait(exit.promise);
      const report = candidate ? await core.report(true) : undefined;
      if (report) {
        assert.equal(report.traffic.workspaceChunks, 0);
        assert.equal(report.traffic.workspaceBinary, 0);
        assert.equal(report.traffic.workspaceChunkBytes, 0);
        assert.equal(report.traffic.workspaceBinaryBytes, 0);
        assert.ok(report.traffic.downloads! >= bytes);
        assert.ok(report.traffic.uploads! >= bytes);
        assert.ok(report.traffic.viewerInput! >= 6);
        assert.equal(report.nodes?.length, report.machines);
        const node = report.nodes?.find((n) => n.traffic && n.traffic.uploads >= bytes && n.traffic.downloads >= bytes);
        assert.ok(node?.traffic, JSON.stringify(report.nodes));
        assert.equal(node.transport, link === 'quic' ? 'quic' : 'yamux');
        assert.ok(
          node.traffic.terminalStreams > 0 && node.traffic.terminalBytes > 0 && node.traffic.transfers >= 2,
          id + ' ' + JSON.stringify(report.nodes),
        );
        assert.equal(node.traffic.extensionChunks, 0);
        assert.equal(node.traffic.extensionBytes, 0);
        assert.ok(report.sessions.some((s) => s.peakStreamBytes > 0 && s.peakSessionBytes > 0));
        for (const s of report.sessions) {
          assert.ok(s.peakStreamBytes <= s.maxStreamBytes && s.peakSessionBytes <= s.maxSessionBytes);
        }
      }
      results[id] = {
        bytes,
        sha256: digests.join(','),
        files: files.length,
        uploadMs: t1 - t0,
        downloadMs: t2 - t1,
        echoMs,
        traffic: report?.traffic,
        nodes: report?.nodes,
        stats: report?.sessions,
      };
    } finally {
      ended = true;
      channel.close();
    }
  };
}
if (import.meta.main) {
  const exe = resolve(process.argv[2]!);
  if (!process.argv[2]) throw Error('missing core');
  if (!process.argv.includes('--remote-only')) await smokeDesktop(exe, undefined, sample('stdio'));
  if (!process.argv.includes('--stdio-only')) {
    const home = mkdtempSync('/tmp/hie-flow-');
    try {
      results.forward = await runRemote(exe, home, sample);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }
  console.log(JSON.stringify({ ...results, reconnected }));
}
