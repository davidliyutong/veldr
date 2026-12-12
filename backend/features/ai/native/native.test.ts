import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'bun:test';
import { discard } from '#shared/lib/log.ts';
import type { Channel } from '#kernel/channel.ts';
import { waitFor } from '#kernel/testing.ts';
import { LlamaWorkerManager } from './llama.ts';
import { MAX_PCM_FRAME_BYTES, SPEECH_BYTES_PER_MS, SpeechWorkerManager } from './speech.ts';

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

const FAKE_LLAMA_SCRIPT = `
import { createInterface } from 'node:readline';
const rl = createInterface({ input: process.stdin });
let loads = 0;
let fimCalls = 0;
const timers = new Map();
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
  } else if (m.op === 'cancel') {
    const t = timers.get(m.id);
    if (t) {
      clearTimeout(t);
      timers.delete(m.id);
      send({ id: m.id, ok: false, code: 'cancelled', message: 'cancelled' });
    }
  } else if (m.op === 'fim') {
    fimCalls++;
    if (m.prefix.includes('CRASH_NOW')) {
      process.exit(1);
    }
    const delay = m.prefix.includes('SLOW') ? 40 : 0;
    if (delay === 0) {
      send({ id: m.id, ok: true, text: '/*fim:' + m.prefix + '|loads=' + loads + '|calls=' + fimCalls + '*/' });
    } else {
      const t = setTimeout(() => {
        timers.delete(m.id);
        send({ id: m.id, ok: true, text: '/*fim:' + m.prefix + '|loads=' + loads + '|calls=' + fimCalls + '*/' });
      }, delay);
      timers.set(m.id, t);
    }
  } else if (m.op === 'generate') {
    const delay = m.user.includes('HOLD_TEXT') ? 40 : 0;
    if (delay === 0) {
      send({ id: m.id, ok: true, text: 'gen:' + m.user + ':' + loads, inputTokens: 12, outputTokens: 6 });
    } else {
      const t = setTimeout(() => {
        timers.delete(m.id);
        send({ id: m.id, ok: true, text: 'gen:' + m.user + ':' + loads, inputTokens: 12, outputTokens: 6 });
      }, delay);
      timers.set(m.id, t);
    }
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
        setTimeout(() => sendJson({ t: 'init', ok: true, activeBackend: 'cpu', fallback: true, fallbackReason: 'no_cuda' }), 15);
      } else if (m.op === 'shutdown') {
        process.exit(0);
      } else if (m.op === 'session.start') {
        bytesPerSid.set(m.sid, 0);
      } else if (m.op === 'session.flush') {
        const total = bytesPerSid.get(m.sid) || 0;
        bytesPerSid.delete(m.sid);
        if (total === 640) {
          // Hold flush slightly so tests can disconnect before final.
          setTimeout(() => sendJson({ t: 'final', sid: m.sid, text: 'slow-tail-' + total }), 150);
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

describe('Native worker managers (llama.cpp + sherpa-onnx)', () => {
  test('LlamaWorkerManager handles cold concurrent FIM superseding, fallbackReason, model reuse, unloadModel, queued text abort, crash recovery, and idle shutdown', async () => {
    const dir = makeTempDir('ai-llama-test-');
    const script = join(dir, 'fake-llama.ts');
    writeFileSync(script, FAKE_LLAMA_SCRIPT);
    const mgr = new LlamaWorkerManager({
      workerBin: process.execPath,
      workerArgs: ['run', script],
      idleMs: 0,
      logger: discard,
    });
    try {
      expect(mgr.status()).toEqual({ available: true });

      // Cold-start synchronous double FIM race: req1 is superseded synchronously BEFORE ensureStarted/load complete!
      const cold1 = mgr.completeFim({
        prefix: 'COLD_1',
        suffix: ';',
        modelPath: '/models/fim.gguf',
        modelVersion: 'fim@1',
        fimTokens: { prefix: '<|fim_prefix|>', suffix: '<|fim_suffix|>', middle: '<|fim_middle|>' },
        maxTokens: 32,
        signal: AbortSignal.timeout(5_000),
      });
      const cold2 = mgr.completeFim({
        prefix: 'COLD_2',
        suffix: ';',
        modelPath: '/models/fim.gguf',
        modelVersion: 'fim@1',
        fimTokens: { prefix: '<|fim_prefix|>', suffix: '<|fim_suffix|>', middle: '<|fim_middle|>' },
        maxTokens: 32,
        signal: AbortSignal.timeout(5_000),
      });
      await expect(cold1).rejects.toMatchObject({ code: 'cancelled', status: 499 });
      expect(await cold2).toEqual({ text: '/*fim:COLD_2|loads=1|calls=1*/', modelVersion: 'fim@1' });
      expect(mgr.status()).toEqual({ available: true, activeBackend: 'cpu', fallback: true, fallbackReason: 'cuda_init_failed' });

      // Second FIM with same model reuses loaded weights (loads still 1).
      const second = await mgr.completeFim({
        prefix: 'const b = ',
        suffix: '',
        modelPath: '/models/fim.gguf',
        modelVersion: 'fim@1',
        fimTokens: { prefix: '<|fim_prefix|>', suffix: '<|fim_suffix|>', middle: '<|fim_middle|>' },
        maxTokens: 32,
        signal: AbortSignal.timeout(5_000),
      });
      expect(second.text).toBe('/*fim:const b = |loads=1|calls=2*/');

      // Queued generateText honors AbortSignal immediately while waiting behind HOLD_TEXT.
      let text1Done = false;
      const text1 = mgr.generateText({
        task: 'explain',
        model: 'qwen2.5-1.5b-instruct',
        modelPath: '/models/text.gguf',
        system: 'sys',
        user: 'HOLD_TEXT',
        maxOutputTokens: 64,
        signal: AbortSignal.timeout(5_000),
      });
      void text1.then(() => {
        text1Done = true;
      });
      const acQueued = new AbortController();
      const text2Queued = mgr.generateText({
        task: 'explain',
        model: 'qwen2.5-1.5b-instruct',
        modelPath: '/models/text.gguf',
        system: 'sys',
        user: 'SHOULD_ABORT',
        maxOutputTokens: 64,
        signal: acQueued.signal,
      });
      const text3After = mgr.generateText({
        task: 'explain',
        model: 'qwen2.5-1.5b-instruct',
        modelPath: '/models/text.gguf',
        system: 'sys',
        user: 'AFTER_ABORT',
        maxOutputTokens: 64,
        signal: AbortSignal.timeout(5_000),
      });
      acQueued.abort();
      await expect(text2Queued).rejects.toMatchObject({ code: 'cancelled', status: 499 });
      expect(text1Done).toBe(false);
      expect((await text1).text).toBe('gen:HOLD_TEXT:2');
      expect((await text3After).text).toBe('gen:AFTER_ABORT:2');

      // unloadModel by role forces reload on next call.
      await mgr.unloadModel('fim');
      const reloaded = await mgr.completeFim({
        prefix: 'RELOAD',
        suffix: '',
        modelPath: '/models/fim.gguf',
        modelVersion: 'fim@1',
        fimTokens: { prefix: '<|fim_prefix|>', suffix: '<|fim_suffix|>', middle: '<|fim_middle|>' },
        maxTokens: 32,
        signal: AbortSignal.timeout(5_000),
      });
      expect(reloaded.text).toContain('loads=3');

      // Unexpected crash rejects in-flight call and next request transparently respawns worker.
      await expect(
        mgr.completeFim({
          prefix: 'CRASH_NOW',
          suffix: '',
          modelPath: '/models/fim.gguf',
          modelVersion: 'fim@1',
          fimTokens: { prefix: '<|fim_prefix|>', suffix: '<|fim_suffix|>', middle: '<|fim_middle|>' },
          maxTokens: 32,
          signal: AbortSignal.timeout(5_000),
        }),
      ).rejects.toMatchObject({ code: 'provider_error', status: 502 });
      const recovered = await mgr.completeFim({
        prefix: 'RECOVERED',
        suffix: '',
        modelPath: '/models/fim.gguf',
        modelVersion: 'fim@1',
        fimTokens: { prefix: '<|fim_prefix|>', suffix: '<|fim_suffix|>', middle: '<|fim_middle|>' },
        maxTokens: 32,
        signal: AbortSignal.timeout(5_000),
      });
      expect(recovered.text).toBe('/*fim:RECOVERED|loads=1|calls=1*/');
    } finally {
      await mgr.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('LlamaWorkerManager idle timeout stops worker cleanly and failed hello cleans hung child', async () => {
    const dir = makeTempDir('ai-llama-idle-');
    const okScript = join(dir, 'ok.ts');
    const hangScript = join(dir, 'hang.ts');
    writeFileSync(okScript, FAKE_LLAMA_SCRIPT);
    writeFileSync(hangScript, `process.stdin.resume();`);
    const idleMgr = new LlamaWorkerManager({
      workerBin: process.execPath,
      workerArgs: ['run', okScript],
      idleMs: 60,
      logger: discard,
    });
    const hangMgr = new LlamaWorkerManager({
      workerBin: process.execPath,
      workerArgs: ['run', hangScript],
      idleMs: 0,
      helloTimeoutMs: 80,
      logger: discard,
    });
    try {
      await idleMgr.completeFim({
        prefix: 'x',
        suffix: '',
        modelPath: '/m/fim.gguf',
        modelVersion: 'fim@1',
        fimTokens: { prefix: '<p>', suffix: '<s>', middle: '<m>' },
        maxTokens: 8,
        signal: AbortSignal.timeout(5_000),
      });
      expect(idleMgr.isRunning()).toBe(true);
      await waitFor('idle worker stopped', () => !idleMgr.isRunning());

      await expect(
        hangMgr.completeFim({
          prefix: 'x',
          suffix: '',
          modelPath: '/m/fim.gguf',
          modelVersion: 'fim@1',
          fimTokens: { prefix: '<p>', suffix: '<s>', middle: '<m>' },
          maxTokens: 8,
          signal: AbortSignal.timeout(5_000),
        }),
      ).rejects.toMatchObject({ code: 'cancelled' });
      expect(hangMgr.isRunning()).toBe(false);
    } finally {
      await idleMgr.close();
      await hangMgr.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('SpeechWorkerManager enforces concurrent TOCTOU cap, PCM/JSON/audioBytes validation, disconnect cancel, fallbackReason, and idle stop', async () => {
    const dir = makeTempDir('ai-speech-test-');
    const script = join(dir, 'fake-speech.ts');
    writeFileSync(script, FAKE_SPEECH_SCRIPT);
    const mgr = new SpeechWorkerManager({
      workerBin: process.execPath,
      workerArgs: ['run', script],
      idleMs: 80,
      maxConcurrent: 2,
      maxAudioBytes: 8192,
      logger: discard,
    });
    const models = { vadModel: '/m/vad.onnx', asrModel: '/m/asr.onnx', tokens: '/m/tokens.txt' };
    try {
      // Cold-start synchronous 3-way TOCTOU test with maxConcurrent=2: 3rd must immediately fail with busy.
      const s1Sent: Array<Record<string, unknown>> = [];
      const s2Sent: Array<Record<string, unknown>> = [];
      let s1Done: { outcome: string; audioMs: number; errorCode?: string } | undefined;
      let s2Done: { outcome: string; audioMs: number; errorCode?: string } | undefined;
      let s3Done: { outcome: string; errorCode?: string } | undefined;
      const mkCh = (out: Array<Record<string, unknown>>): Channel => ({
        send: (d) => out.push(JSON.parse(String(d)) as Record<string, unknown>),
        buffered: 0,
        close() {},
      });

      const h1 = mgr.serveChannel(mkCh(s1Sent), models, { now: Date.now, onDone: (i) => (s1Done = i) });
      const h2 = mgr.serveChannel(mkCh(s2Sent), models, { now: Date.now, onDone: (i) => (s2Done = i) });
      mgr.serveChannel(mkCh([]), models, { now: Date.now, onDone: (i) => (s3Done = i) });

      await waitFor('3rd rejected busy', () => s3Done !== undefined);
      expect(s3Done?.errorCode).toBe('busy');
      expect(mgr.activeSessions).toBe(2);

      // Session 1 completes normally.
      h1.message(new Uint8Array(1280));
      h1.message(new Uint8Array(1280));
      h1.message(JSON.stringify({ t: 'stop' }));
      await waitFor('s1 completed', () => s1Done !== undefined);
      expect(s1Sent[0]).toEqual({ t: 'ready', backend: 'cpu' });
      expect(s1Sent[1]).toEqual({ t: 'segment', text: 'hello world' });
      expect(s1Sent[2]).toEqual({ t: 'final', text: 'tail-2560' });
      expect(s1Done?.outcome).toBe('ok');
      expect(s1Done?.audioMs).toBe(Math.round(2560 / SPEECH_BYTES_PER_MS));
      expect(mgr.status()).toEqual({ available: true, activeBackend: 'cpu', fallback: true, fallbackReason: 'no_cuda' });

      // Session 2 sends stop, then disconnects BEFORE final arrives -> outcome must be 'cancel'.
      h2.message(new Uint8Array(640));
      h2.message(JSON.stringify({ t: 'stop' }));
      h2.close?.(1001, '');
      expect(s2Done?.outcome).toBe('cancel');
      expect(mgr.activeSessions).toBe(0);

      // Odd-byte PCM frame -> bad_request.
      let oddErr: string | undefined;
      const hOdd = mgr.serveChannel(mkCh([]), models, { now: Date.now, onDone: (i) => (oddErr = i.errorCode) });
      hOdd.message(new Uint8Array(3));
      expect(oddErr).toBe('bad_request');

      // Oversize (> 64 KiB) PCM frame -> bad_request.
      let bigFrameErr: string | undefined;
      const hBig = mgr.serveChannel(mkCh([]), models, { now: Date.now, onDone: (i) => (bigFrameErr = i.errorCode) });
      hBig.message(new Uint8Array(MAX_PCM_FRAME_BYTES + 2));
      expect(bigFrameErr).toBe('bad_request');

      // Exceeding total maxAudioBytes -> too_large.
      let totalErr: string | undefined;
      const hTotal = mgr.serveChannel(mkCh([]), models, { now: Date.now, onDone: (i) => (totalErr = i.errorCode) });
      hTotal.message(new Uint8Array(4096));
      hTotal.message(new Uint8Array(4098));
      expect(totalErr).toBe('too_large');

      // Invalid JSON control message -> bad_request.
      let jsonErr: string | undefined;
      const hJson = mgr.serveChannel(mkCh([]), models, { now: Date.now, onDone: (i) => (jsonErr = i.errorCode) });
      hJson.message('{not-json');
      expect(jsonErr).toBe('bad_request');

      // Idle timeout stops worker cleanly once sessions reach 0.
      await waitFor('speech worker idle stopped', () => !mgr.isRunning());
    } finally {
      await mgr.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('LlamaWorkerManager isolates FIM superseding per sessionKey, queues distinct sessions, honors queued abort, enforces 429 busy, and supports dynamic runtimeDir', async () => {
    const dir = makeTempDir('ai-llama-sessions-');
    const script = join(dir, 'fake-llama.ts');
    writeFileSync(script, FAKE_LLAMA_SCRIPT);
    const mgr = new LlamaWorkerManager({
      workerBin: process.execPath,
      workerArgs: ['run', script],
      idleMs: 0,
      maxFimQueue: 2,
      logger: discard,
    });
    const baseFim = {
      suffix: ';',
      modelPath: '/models/fim.gguf',
      modelVersion: 'fim@1',
      fimTokens: { prefix: '<|fim_prefix|>', suffix: '<|fim_suffix|>', middle: '<|fim_middle|>' },
      maxTokens: 32,
    };
    try {
      // (a) Same sessionKey: User A's 2nd FIM cancels User A's 1st in-flight FIM.
      const a1 = mgr.completeFim({ ...baseFim, prefix: 'SLOW_A1', sessionKey: 'alice:ed1', signal: AbortSignal.timeout(5_000) });
      const a2 = mgr.completeFim({ ...baseFim, prefix: 'FAST_A2', sessionKey: 'alice:ed1', signal: AbortSignal.timeout(5_000) });
      await expect(a1).rejects.toMatchObject({ code: 'cancelled', status: 499 });
      expect((await a2).text).toContain('FAST_A2');

      // (b) Distinct sessionKeys: User B does NOT cancel User A's active SLOW FIM; B executes after A finishes.
      const aSlow = mgr.completeFim({ ...baseFim, prefix: 'SLOW_USER_A', sessionKey: 'alice:ed1', signal: AbortSignal.timeout(5_000) });
      const bAfter = mgr.completeFim({ ...baseFim, prefix: 'FAST_USER_B', sessionKey: 'bob:ed1', signal: AbortSignal.timeout(5_000) });
      const [resA, resB] = await Promise.all([aSlow, bAfter]);
      expect(resA.text).toContain('SLOW_USER_A');
      expect(resB.text).toContain('FAST_USER_B');

      // (c) Queued User B honors AbortSignal immediately while User A's SLOW FIM stays intact.
      let aHoldDone = false;
      const aHold = mgr.completeFim({ ...baseFim, prefix: 'SLOW_HOLD_A', sessionKey: 'alice:ed1', signal: AbortSignal.timeout(5_000) });
      void aHold.then(() => {
        aHoldDone = true;
      });
      const acB = new AbortController();
      const bAbort = mgr.completeFim({ ...baseFim, prefix: 'ABORT_B', sessionKey: 'bob:ed1', signal: acB.signal });
      acB.abort();
      await expect(bAbort).rejects.toMatchObject({ code: 'cancelled', status: 499 });
      expect(aHoldDone).toBe(false);
      expect((await aHold).text).toContain('SLOW_HOLD_A');

      // (d) Bounded queue (maxFimQueue=2): 1 active + 2 queued -> 4th distinct session gets 429 busy,
      // while a superseding update for an already-queued session replaces its slot without hitting 429.
      const qActive = mgr.completeFim({ ...baseFim, prefix: 'SLOW_Q0', sessionKey: 'u0:e', signal: AbortSignal.timeout(5_000) });
      const qSlot1Old = mgr.completeFim({ ...baseFim, prefix: 'Q1_OLD', sessionKey: 'u1:e', signal: AbortSignal.timeout(5_000) });
      const qSlot2 = mgr.completeFim({ ...baseFim, prefix: 'Q2', sessionKey: 'u2:e', signal: AbortSignal.timeout(5_000) });
      await expect(
        mgr.completeFim({ ...baseFim, prefix: 'Q3_OVERFLOW', sessionKey: 'u3:e', signal: AbortSignal.timeout(5_000) }),
      ).rejects.toMatchObject({ code: 'busy', status: 429 });
      const qSlot1New = mgr.completeFim({ ...baseFim, prefix: 'Q1_NEW', sessionKey: 'u1:e', signal: AbortSignal.timeout(5_000) });
      await expect(qSlot1Old).rejects.toMatchObject({ code: 'cancelled', status: 499 });
      const [r0, r2, r1New] = await Promise.all([qActive, qSlot2, qSlot1New]);
      expect(r0.text).toContain('SLOW_Q0');
      expect(r2.text).toContain('Q2');
      expect(r1New.text).toContain('Q1_NEW');

      // (e) Dynamic runtimeDir resolver toggles availability immediately without restarting managers.
      let dynamicDir: string | undefined;
      const dynLlama = new LlamaWorkerManager({ runtimeDir: () => dynamicDir, logger: discard });
      const dynSpeech = new SpeechWorkerManager({ runtimeDir: () => dynamicDir, logger: discard });
      expect(dynLlama.status()).toEqual({ available: false, reason: 'engine_unavailable' });
      expect(dynSpeech.status()).toEqual({ available: false, reason: 'engine_unavailable' });
      const { SLUG } = await import('#shared/lib/brand.ts');
      const ext = process.platform === 'win32' ? '.exe' : '';
      writeFileSync(join(dir, `${SLUG}-llama-worker${ext}`), '#!/bin/sh\n');
      writeFileSync(join(dir, `${SLUG}-speech-worker${ext}`), '#!/bin/sh\n');
      dynamicDir = dir;
      expect(dynLlama.status()).toEqual({ available: true });
      expect(dynSpeech.status()).toEqual({ available: true });
      dynamicDir = undefined;
      expect(dynLlama.status()).toEqual({ available: false, reason: 'engine_unavailable' });
      expect(dynSpeech.status()).toEqual({ available: false, reason: 'engine_unavailable' });
      await dynLlama.close();
      await dynSpeech.close();
    } finally {
      await mgr.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
