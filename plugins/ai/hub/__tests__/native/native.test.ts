import { writeFileSync } from 'node:fs';
import { tempDir } from '../../../../../backend/shared/testdata/tempdir.ts';
import { SLUG } from '../../../../../backend/shared/lib/brand.ts';
import { join } from 'node:path';
import { describe, expect, test } from 'bun:test';
import { discard } from '../../../../../backend/shared/lib/log.ts';
import { waitFor } from '../../../../../backend/kernel/testing.ts';
import { LlamaWorkerManager } from '../../native/llama.ts';
import type { EngineStatus } from '../../native/worker.ts';
import {
  canAcceptSpeechPcm,
  closeSpeechChannel,
  createSpeechChannelLifecycle,
  markSpeechChannelReady,
  MAX_PCM_FRAME_BYTES,
  requestSpeechChannelStop,
  SPEECH_BYTES_PER_MS,
  speechChannelStoppedAt,
  SpeechWorkerManager,
  type SpeechSessionInfo,
} from '../../native/speech.ts';

function worker(source: string, idleMs = 0) {
  const script = join(tempDir('ai-worker-'), 'fake.ts');
  writeFileSync(script, source);
  return { workerBin: process.execPath, workerArgs: ['run', script], idleMs, logger: discard };
}

function fim(mgr: LlamaWorkerManager, prefix: string, sessionKey?: string, signal = AbortSignal.timeout(5_000)) {
  return mgr.completeFim({
    prefix,
    sessionKey,
    signal,
    suffix: ';',
    modelPath: '/models/fim.gguf',
    modelVersion: 'fim@1',
    fimTokens: { prefix: '<|fim_prefix|>', suffix: '<|fim_suffix|>', middle: '<|fim_middle|>' },
    maxTokens: 32,
  });
}

const FAKE_LLAMA_SCRIPT = `
import { createInterface } from 'node:readline';
const rl = createInterface({ input: process.stdin });
let loads = 0;
let fimCalls = 0;
function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n');
}
rl.on('line', (line) => {
  const m = JSON.parse(line);
  if (m.op === 'hello') {
    send({ id: m.id, ok: true, activeBackend: 'cpu', fallback: true, fallbackReason: 'cuda_init_failed' });
  } else if (m.op === 'load') {
    loads++;
    send({ id: m.id, ok: true, loads, ctxSize: m.ctxSize, gpuLayers: m.gpuLayers, activeBackend: 'cpu', fallback: true, fallbackReason: 'cuda_init_failed' });
  } else if (m.op === 'unload') {
    send({ id: m.id, ok: true });
  } else if (m.op === 'shutdown') {
    process.exit(0);
  } else if (m.op === 'fim') {
    if (m.prefix === 'CRASH_NOW') process.exit(1);
    send({ id: m.id, ok: true, text: 'fim:' + m.prefix + '|loads=' + loads + '|calls=' + (++fimCalls) });
  } else if (m.op === 'generate') {
    send({ id: m.id, ok: true, text: 'gen:' + m.user + ':' + loads, inputTokens: 12, outputTokens: 6 });
  }
});
rl.on('close', () => process.exit(0));
`;

const FAKE_SPEECH_SCRIPT = `
function sendJson(obj) {
  const payload = Buffer.from(JSON.stringify(obj), 'utf8');
  const hdr = Buffer.allocUnsafe(5);
  hdr.writeUInt32BE(payload.length, 0);
  hdr.writeUInt8(0, 4);
  process.stdout.write(Buffer.concat([hdr, payload]));
}
let buf = Buffer.alloc(0);
const bytesPerSid = new Map();
process.stdin.on('data', (chunk) => {
  buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
  while (buf.length >= 5) {
    const len = buf.readUInt32BE(0);
    const kind = buf.readUInt8(4);
    if (buf.length < 5 + len) break;
    const payload = buf.subarray(5, 5 + len);
    buf = buf.subarray(5 + len);
    if (kind === 0) {
      const m = JSON.parse(payload.toString('utf8'));
      if (m.op === 'init') {
        sendJson({ t: 'init', ok: true, activeBackend: 'cpu', fallback: true, fallbackReason: 'no_cuda' });
      } else if (m.op === 'shutdown') {
        process.exit(0);
      } else if (m.op === 'session.start') {
        bytesPerSid.set(m.sid, 0);
      } else if (m.op === 'session.flush') {
        const total = bytesPerSid.get(m.sid) || 0;
        bytesPerSid.delete(m.sid);
        if (total === 640) {
          // Acknowledge the flush but hold the final until disconnect.
          sendJson({ t: 'segment', sid: m.sid, text: 'flushing' });
        } else {
          sendJson({ t: 'final', sid: m.sid, text: 'tail-' + total });
        }
      } else if (m.op === 'session.cancel') {
        bytesPerSid.delete(m.sid);
      }
    } else if (kind === 1) {
      const sid = payload.readUInt32BE(0);
      const pcmLen = payload.length - 4;
      const next = (bytesPerSid.get(sid) || 0) + pcmLen;
      bytesPerSid.set(sid, next);
      if (next === 1280) {
        sendJson({ t: 'segment', sid, text: 'hello world' });
      }
    }
  }
});
process.stdin.on('end', () => process.exit(0));
`;

describe('Native worker managers', () => {
  test('cold completions supersede one another, reuse weights, unload and recover after a crash', async () => {
    const mgr = new LlamaWorkerManager(worker(FAKE_LLAMA_SCRIPT));
    try {
      expect(mgr.status()).toEqual({ available: true });
      const first = fim(mgr, 'first');
      const latest = fim(mgr, 'latest');
      await expect(first).rejects.toMatchObject({ code: 'cancelled', status: 499 });
      expect(await latest).toEqual({ text: 'fim:latest|loads=1|calls=1', modelVersion: 'fim@1' });
      expect(mgr.status()).toEqual({ available: true, activeBackend: 'cpu', fallback: true, fallbackReason: 'cuda_init_failed' });
      expect((await fim(mgr, 'next')).text).toBe('fim:next|loads=1|calls=2');

      const generate = (user: string, signal = AbortSignal.timeout(5_000)) =>
        mgr.generateText({
          task: 'explain',
          model: 'qwen2.5-1.5b-instruct',
          modelPath: '/models/text.gguf',
          system: 'sys',
          user,
          maxOutputTokens: 64,
          signal,
        });
      const ac = new AbortController();
      const active = generate('first');
      const queued = generate('cancelled', ac.signal);
      const last = generate('last');
      ac.abort();
      await expect(Promise.race([queued, active])).rejects.toMatchObject({ code: 'cancelled', status: 499 });
      expect((await active).text).toBe('gen:first:2');
      expect((await last).text).toBe('gen:last:2');

      await mgr.unloadModel('fim');
      expect((await fim(mgr, 'reload')).text).toContain('loads=3');
      await expect(fim(mgr, 'CRASH_NOW')).rejects.toMatchObject({ code: 'provider_error', status: 502 });
      expect((await fim(mgr, 'recovered')).text).toBe('fim:recovered|loads=1|calls=1');
    } finally {
      await mgr.close();
    }
  });

  test('a llama worker stops on idle or after a hello timeout', async () => {
    const idle = new LlamaWorkerManager(worker(FAKE_LLAMA_SCRIPT, 60));
    const hang = new LlamaWorkerManager({ ...worker('process.stdin.resume();'), helloTimeoutMs: 80 });
    try {
      await fim(idle, 'x');
      expect(idle.isRunning()).toBe(true);
      await waitFor('idle worker stopped', () => !idle.isRunning());
      await expect(fim(hang, 'x')).rejects.toMatchObject({ code: 'cancelled' });
      expect(hang.isRunning()).toBe(false);
    } finally {
      await Promise.all([idle.close(), hang.close()]);
    }
  });

  test('speech channel lifecycle models starting, active, stopping, closed including stop before init completes', () => {
    const starting = createSpeechChannelLifecycle();
    expect(starting).toEqual({ phase: 'starting' });
    expect(canAcceptSpeechPcm(starting)).toBe(true);
    expect(speechChannelStoppedAt(starting)).toBeUndefined();

    // Closing while still starting does not cancel a worker session that was never started.
    expect(closeSpeechChannel(starting)).toEqual({ transitioned: true, state: { phase: 'closed' }, cancelWorkerSession: false });

    // Normal path: starting -> active -> stopping -> closed.
    const ready = markSpeechChannelReady(starting);
    expect(ready).toEqual({ transitioned: true, state: { phase: 'active' }, shouldFlush: false });
    expect(markSpeechChannelReady(ready.state).transitioned).toBe(false);
    expect(canAcceptSpeechPcm(ready.state)).toBe(true);

    const stop = requestSpeechChannelStop(ready.state, 1000);
    expect(stop).toEqual({ transitioned: true, state: { phase: 'stopping', stoppedAt: 1000 }, flushNow: true });
    expect(canAcceptSpeechPcm(stop.state)).toBe(false);
    expect(speechChannelStoppedAt(stop.state)).toBe(1000);
    // Duplicate stop is ignored.
    expect(requestSpeechChannelStop(stop.state, 2000).transitioned).toBe(false);

    const closedActive = closeSpeechChannel(ready.state);
    expect(closedActive).toEqual({ transitioned: true, state: { phase: 'closed' }, cancelWorkerSession: true });
    const closedStopping = closeSpeechChannel(stop.state);
    expect(closedStopping).toEqual({ transitioned: true, state: { phase: 'closed' }, cancelWorkerSession: true });
    expect(closeSpeechChannel(closedStopping.state)).toEqual({ transitioned: false, state: { phase: 'closed' } });
    expect(canAcceptSpeechPcm(closedStopping.state)).toBe(false);
    expect(requestSpeechChannelStop(closedStopping.state, 3000).transitioned).toBe(false);

    // Stop arriving while still starting defers flush until ready and blocks further PCM.
    const earlyStop = requestSpeechChannelStop(starting, 500);
    expect(earlyStop).toEqual({ transitioned: true, state: { phase: 'starting', stoppedAt: 500 }, flushNow: false });
    expect(canAcceptSpeechPcm(earlyStop.state)).toBe(false);
    expect(speechChannelStoppedAt(earlyStop.state)).toBe(500);
    expect(requestSpeechChannelStop(earlyStop.state, 600).transitioned).toBe(false);
    expect(closeSpeechChannel(earlyStop.state)).toEqual({ transitioned: true, state: { phase: 'closed' }, cancelWorkerSession: false });

    const readyAfterStop = markSpeechChannelReady(earlyStop.state);
    expect(readyAfterStop).toEqual({ transitioned: true, state: { phase: 'stopping', stoppedAt: 500 }, shouldFlush: true });
    expect(speechChannelStoppedAt(readyAfterStop.state)).toBe(500);
  });

  test('speech reserves slots before startup, validates audio and cancels a pending flush on disconnect', async () => {
    const mgr = new SpeechWorkerManager({ ...worker(FAKE_SPEECH_SCRIPT, 80), maxConcurrent: 2, maxAudioBytes: 8192 });
    const models = { vadModel: '/m/vad.onnx', asrModel: '/m/asr.onnx', tokens: '/m/tokens.txt' };
    function session() {
      const sent: unknown[] = [];
      const done = Promise.withResolvers<SpeechSessionInfo>();
      const channel = mgr.serveChannel(
        {
          send: (d) => sent.push(JSON.parse(String(d))),
          buffered: 0,
          close() {},
        },
        models,
        { now: Date.now, onDone: done.resolve },
      );
      return { channel, sent, done: done.promise };
    }
    try {
      const first = session(),
        other = session();
      expect((await session().done).errorCode).toBe('busy');
      expect(mgr.activeSessions).toBe(2);
      const stop = JSON.stringify({ t: 'stop' });
      first.channel.message(new Uint8Array(1280));
      first.channel.message(new Uint8Array(1280));
      first.channel.message(stop);
      expect(await first.done).toMatchObject({ outcome: 'ok', audioMs: Math.round(2560 / SPEECH_BYTES_PER_MS) });
      expect(first.sent).toEqual([
        { t: 'ready', backend: 'cpu' },
        { t: 'segment', text: 'hello world' },
        { t: 'final', text: 'tail-2560' },
      ]);
      expect(mgr.status()).toEqual({ available: true, activeBackend: 'cpu', fallback: true, fallbackReason: 'no_cuda' });

      other.channel.message(new Uint8Array(640));
      other.channel.message(stop);
      await waitFor('second flush reached the worker', () => other.sent.length === 2);
      expect(other.sent[1]).toEqual({ t: 'segment', text: 'flushing' });
      other.channel.close?.(1001, '');
      expect((await other.done).outcome).toBe('cancel');
      expect(mgr.activeSessions).toBe(0);

      for (const [frames, error] of [
        [[new Uint8Array(3)], 'bad_request'],
        [[new Uint8Array(MAX_PCM_FRAME_BYTES + 2)], 'bad_request'],
        [[new Uint8Array(4096), new Uint8Array(4098)], 'too_large'],
        [['{not-json'], 'bad_request'],
      ] as const) {
        const { channel, done } = session();
        for (const frame of frames) channel.message(frame);
        expect((await done).errorCode).toBe(error);
      }
      await waitFor('speech worker stopped', () => !mgr.isRunning());
    } finally {
      await mgr.close();
    }
  });

  test('FIM replaces only the same session and permits replacement even at queue capacity', async () => {
    const mgr = new LlamaWorkerManager({ ...worker(FAKE_LLAMA_SCRIPT), maxFimQueue: 2 });
    try {
      const first = fim(mgr, 'old', 'alice:ed1');
      const current = fim(mgr, 'new', 'alice:ed1');
      const other = fim(mgr, 'other', 'bob:ed1');
      await expect(first).rejects.toMatchObject({ code: 'cancelled', status: 499 });
      expect((await current).text).toBe('fim:new|loads=1|calls=1');
      expect((await other).text).toBe('fim:other|loads=1|calls=2');

      const active = fim(mgr, 'active', 'u0:e');
      const ac = new AbortController();
      const aborted = fim(mgr, 'abort', 'abort:e', ac.signal);
      const firstSettled = Promise.race([aborted, active]);
      ac.abort();
      // Keep u0 active and fill both slots before the worker can reply.
      const old = fim(mgr, 'old', 'u1:e');
      const second = fim(mgr, 'second', 'u2:e');
      const overflow = fim(mgr, 'overflow', 'u3:e');
      const replacement = fim(mgr, 'replacement', 'u1:e');
      // Observe all three rejections before any asynchronous matcher runs.
      const cancelled = { status: 'rejected', reason: { code: 'cancelled', status: 499 } };
      expect(await Promise.allSettled([firstSettled, overflow, old])).toMatchObject([
        cancelled,
        { status: 'rejected', reason: { code: 'busy', status: 429 } },
        cancelled,
      ]);
      expect((await active).text).toContain('fim:active');
      expect((await second).text).toContain('fim:second');
      expect((await replacement).text).toContain('fim:replacement');
    } finally {
      await mgr.close();
    }
  });

  test('both managers follow the runtime directory as it changes', async () => {
    let runtime: string | undefined;
    const options = { runtimeDir: () => runtime, logger: discard };
    const managers = [new LlamaWorkerManager(options), new SpeechWorkerManager(options)];
    const dir = tempDir('ai-runtime-');
    try {
      const unavailable = { available: false, reason: 'engine_unavailable' };
      const check = (status: EngineStatus) => {
        for (const manager of managers) expect(manager.status()).toEqual(status);
      };
      check(unavailable);
      const ext = process.platform === 'win32' ? '.exe' : '';
      for (const name of ['llama', 'speech']) writeFileSync(join(dir, `${SLUG}-${name}-worker${ext}`), '#!/bin/sh\n');
      runtime = dir;
      check({ available: true });
      runtime = undefined;
      check(unavailable);
    } finally {
      await Promise.all(managers.map((manager) => manager.close()));
    }
  });
});
