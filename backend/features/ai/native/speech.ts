// Private-stdio sherpa-onnx speech worker manager (Silero VAD + SenseVoice INT8)
// and protected WebSocket handler for GET /api/p/ai/speech/ws.
// Streams 16 kHz mono Int16LE PCM in memory ONLY (zero disk persistence),
// emits segmented transcripts while recording, flushes remaining audio on stop,
// and releases sessions immediately on cancel, disconnect, or Hub shutdown.
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { SLUG } from '#shared/lib/brand.ts';
import type { Logger } from '#shared/lib/log.ts';
import type { Channel, ChannelHandlers, Message } from '#kernel/channel.ts';
import { Fail } from '#kernel/fail.ts';
import { discoverAiRuntimeDir, type AcceleratorBackend } from './llama.ts';

export const SPEECH_SAMPLE_RATE = 16_000;
export const SPEECH_BYTES_PER_MS = (SPEECH_SAMPLE_RATE * 2) / 1000; // 32 bytes/ms for Int16 mono
export const MAX_PCM_FRAME_BYTES = 64 << 10;
export const MAX_SPEECH_DURATION_MS = 10 * 60_000;
export const MAX_SPEECH_AUDIO_BYTES = MAX_SPEECH_DURATION_MS * SPEECH_BYTES_PER_MS;

const KIND_JSON = 0;
const KIND_PCM = 1;
const DEFAULT_IDLE_MS = 5 * 60_000;
const DEFAULT_STOP_GRACE_MS = 1500;
const DEFAULT_INIT_TIMEOUT_MS = 15_000;
const MAX_STDIN_BUFFER_BYTES = 4 << 20;
const WORKER_NAME = process.platform === 'win32' ? `${SLUG}-speech-worker.exe` : `${SLUG}-speech-worker`;

export interface SpeechEngineStatus {
  available: boolean;
  activeBackend?: AcceleratorBackend;
  fallback?: boolean;
  fallbackReason?: string;
  reason?: string;
}

export interface SpeechModels {
  vadModel: string;
  asrModel: string;
  tokens: string;
}

export interface SpeechSessionCallbacks {
  onSegment: (text: string) => void;
  onFinal: (text: string) => void;
  onError: (code: string) => void;
}

export interface SpeechManagerOptions {
  /** Directory (or dynamic resolver) holding veldr-speech-worker[.exe]. */
  runtimeDir?: string | (() => string | undefined);
  workerBin?: string;
  workerArgs?: readonly string[];
  idleMs?: number;
  stopGraceMs?: number;
  initTimeoutMs?: number;
  maxConcurrent?: number;
  maxAudioBytes?: number;
  logger: Logger;
}

function encodeFrame(kind: number, payload: Buffer): Buffer {
  const hdr = Buffer.allocUnsafe(5);
  hdr.writeUInt32BE(payload.length, 0);
  hdr.writeUInt8(kind, 4);
  return Buffer.concat([hdr, payload]);
}

function isExited(p: ChildProcess): boolean {
  return p.exitCode !== null || p.signalCode !== null;
}

function waitExit(p: ChildProcess, ms: number): Promise<boolean> {
  if (isExited(p)) return Promise.resolve(true);
  return new Promise<boolean>((resolve) => {
    const onExit = () => {
      clearTimeout(timer);
      resolve(true);
    };
    const timer = setTimeout(
      () => {
        p.off('exit', onExit);
        resolve(isExited(p));
      },
      Math.max(0, ms),
    );
    timer.unref?.();
    p.once('exit', onExit);
  });
}

/** How a dictation session ended: its audio, the characters of its
 * transcript and how long the transcript took after the user stopped. */
export interface SpeechSessionInfo {
  outcome: 'ok' | 'error' | 'cancel';
  audioMs: number;
  durationMs: number;
  chars: number;
  /** From stop to the final transcript. */
  finalMs?: number;
  errorCode?: string;
}

export class SpeechWorkerManager {
  private readonly runtimeDirSource?: string | (() => string | undefined);
  private readonly explicitWorkerBin?: string;
  private readonly binArgs: readonly string[];
  private readonly idleMs: number;
  private readonly stopGraceMs: number;
  private readonly initTimeoutMs: number;
  private readonly maxConcurrent: number;
  private readonly maxAudioBytes: number;
  private readonly logger: Logger;

  private proc: ChildProcess | null = null;
  private initPromise: Promise<void> | null = null;
  private nextSid = 1;
  private readonly sessions = new Map<number, SpeechSessionCallbacks>();
  private initWaiter?: { resolve: (m: Record<string, unknown>) => void; reject: (e: Error) => void };
  private initializedKey = '';
  private activeBackend?: AcceleratorBackend;
  private fallback = false;
  private fallbackReason?: string;
  private idleTimer?: ReturnType<typeof setTimeout>;
  private closed = false;

  constructor(o: SpeechManagerOptions) {
    this.logger = o.logger;
    this.idleMs = o.idleMs ?? DEFAULT_IDLE_MS;
    this.stopGraceMs = o.stopGraceMs ?? DEFAULT_STOP_GRACE_MS;
    this.initTimeoutMs = o.initTimeoutMs ?? DEFAULT_INIT_TIMEOUT_MS;
    this.maxConcurrent = Math.max(1, o.maxConcurrent ?? 2);
    this.maxAudioBytes = Math.max(2, o.maxAudioBytes ?? MAX_SPEECH_AUDIO_BYTES);
    this.binArgs = o.workerArgs ?? [];
    this.explicitWorkerBin = o.workerBin;
    this.runtimeDirSource = o.runtimeDir;
  }

  private resolveBinPath(): string {
    if (this.explicitWorkerBin) return this.explicitWorkerBin;
    if (typeof this.runtimeDirSource === 'function') {
      const dir = this.runtimeDirSource();
      return dir ? join(dir, WORKER_NAME) : '';
    }
    const dir = discoverAiRuntimeDir(this.runtimeDirSource, WORKER_NAME);
    return dir ? join(dir, WORKER_NAME) : '';
  }

  hasBinary(): boolean {
    const binPath = this.resolveBinPath();
    return Boolean(binPath && existsSync(binPath));
  }

  isRunning(): boolean {
    return Boolean(this.proc && !isExited(this.proc));
  }

  status(): SpeechEngineStatus {
    if (!this.hasBinary()) return { available: false, reason: 'engine_unavailable' };
    return {
      available: true,
      ...(this.activeBackend ? { activeBackend: this.activeBackend } : {}),
      ...(this.fallback ? { fallback: true } : {}),
      ...(this.fallback && this.fallbackReason ? { fallbackReason: this.fallbackReason } : {}),
    };
  }

  get activeSessions(): number {
    return this.sessions.size;
  }

  private bumpIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (this.idleMs <= 0 || !this.proc) return;
    this.idleTimer = setTimeout(() => {
      if (this.sessions.size === 0) void this.stopWorker();
    }, this.idleMs);
    this.idleTimer.unref?.();
  }

  private sendJson(obj: Record<string, unknown>): void {
    if (!this.proc?.stdin || this.proc.stdin.destroyed) {
      throw new Fail('provider_error', 502, 'speech worker stdin closed');
    }
    this.proc.stdin.write(encodeFrame(KIND_JSON, Buffer.from(JSON.stringify(obj), 'utf8')));
  }

  private sendPcm(sid: number, pcm: Uint8Array): boolean {
    if (!this.proc?.stdin || this.proc.stdin.destroyed) return false;
    if (this.proc.stdin.writableLength > MAX_STDIN_BUFFER_BYTES) return false;
    const payload = Buffer.allocUnsafe(4 + pcm.byteLength);
    payload.writeUInt32BE(sid, 0);
    payload.set(pcm, 4);
    this.proc.stdin.write(encodeFrame(KIND_PCM, payload));
    return true;
  }

  private async ensureReady(models: SpeechModels, signal: AbortSignal): Promise<void> {
    if (signal.aborted) throw new Fail('cancelled', 499, 'cancelled');
    if (this.closed) throw new Fail('service_unavailable', 503, 'speech worker closed');
    if (!this.hasBinary()) throw new Fail('engine_unavailable', 503, 'local sherpa-onnx runtime is not installed');
    const key = `${models.vadModel}\0${models.asrModel}\0${models.tokens}`;
    if (this.proc && !isExited(this.proc) && this.initializedKey === key && !this.initPromise) return;

    if (!this.initPromise) {
      this.initPromise = this.spawnAndInit(models, key).finally(() => {
        this.initPromise = null;
      });
    }
    await new Promise<void>((resolve, reject) => {
      const onAbort = () => reject(new Fail('cancelled', 499, 'cancelled'));
      signal.addEventListener('abort', onAbort, { once: true });
      this.initPromise!.then(
        () => {
          signal.removeEventListener('abort', onAbort);
          resolve();
        },
        (e) => {
          signal.removeEventListener('abort', onAbort);
          reject(e);
        },
      );
    });
  }

  private async spawnAndInit(models: SpeechModels, key: string): Promise<void> {
    if (this.proc && this.initializedKey !== key) {
      await this.stopWorker();
    }

    const binPath = this.resolveBinPath();
    if (!binPath || !existsSync(binPath)) {
      throw new Fail('engine_unavailable', 503, 'local sherpa-onnx runtime is not installed');
    }
    const child = spawn(binPath, [...this.binArgs], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.proc = child;
    this.initializedKey = '';

    let stderrTail = '';
    child.stderr?.on('data', (chunk: Buffer) => {
      const line = chunk.toString('utf8').trim();
      if (line) {
        stderrTail = (stderrTail ? `${stderrTail}\n${line}` : line).slice(-1024);
        this.logger(`ai speech-worker: ${line.slice(0, 240)}`);
      }
    });
    child.stdin?.on('error', () => {});

    let buf: Buffer<ArrayBufferLike> = Buffer.alloc(0);
    child.stdout?.on('data', (chunk: Buffer) => {
      buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
      while (buf.length >= 5) {
        const len = buf.readUInt32BE(0);
        const kind = buf.readUInt8(4);
        if (len > 4 << 20) {
          child.kill('SIGKILL');
          return;
        }
        if (buf.length < 5 + len) break;
        const payload = buf.subarray(5, 5 + len);
        buf = buf.subarray(5 + len);
        if (kind !== KIND_JSON) continue;
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(payload.toString('utf8')) as Record<string, unknown>;
        } catch {
          continue;
        }
        this.handleMessage(msg);
      }
    });

    let exited = false;
    const onExit = (code?: number | null | Error, signal?: NodeJS.Signals | null) => {
      if (exited) return;
      exited = true;
      const wasActive = this.proc === child;
      if (wasActive) this.proc = null;
      this.initializedKey = '';
      if (wasActive && (code instanceof Error || (code !== 0 && code !== null) || signal)) {
        const why = code instanceof Error ? code.message : signal ? `signal ${signal}` : `exit code ${code}`;
        const tail = stderrTail ? ` (${stderrTail.split('\n').at(-1)})` : '';
        this.logger(`ai speech-worker: exited unexpectedly (${why})${tail}`);
      }
      const w = this.initWaiter;
      this.initWaiter = undefined;
      w?.reject(new Fail('provider_error', 502, 'speech worker exited'));
      for (const cb of [...this.sessions.values()]) cb.onError('provider_error');
      this.sessions.clear();
    };
    child.once('exit', (code, signal) => onExit(code, signal));
    child.once('error', (e) => onExit(e));

    const initSignal = AbortSignal.timeout(this.initTimeoutMs);
    const initPromise = new Promise<Record<string, unknown>>((resolve, reject) => {
      const onAbort = () => {
        if (this.initWaiter === waiter) this.initWaiter = undefined;
        reject(new Fail('timeout', 504, 'speech init timeout'));
      };
      const waiter = {
        resolve: (m: Record<string, unknown>) => {
          initSignal.removeEventListener('abort', onAbort);
          resolve(m);
        },
        reject: (e: Error) => {
          initSignal.removeEventListener('abort', onAbort);
          reject(e);
        },
      };
      this.initWaiter = waiter;
      initSignal.addEventListener('abort', onAbort, { once: true });
    });

    try {
      this.sendJson({ op: 'init', vadModel: models.vadModel, asrModel: models.asrModel, tokens: models.tokens });
      const res = await initPromise;
      if (res.ok === false) {
        throw new Fail(typeof res.code === 'string' ? res.code : 'provider_error', 502, 'speech init failed');
      }
      if (res.activeBackend === 'metal' || res.activeBackend === 'cuda' || res.activeBackend === 'cpu') {
        this.activeBackend = res.activeBackend;
      }
      this.fallback = res.fallback === true;
      this.fallbackReason =
        this.fallback && typeof res.fallbackReason === 'string' && res.fallbackReason.trim() ? res.fallbackReason.trim() : undefined;
      this.initializedKey = key;
    } catch (e) {
      this.initWaiter = undefined;
      if (this.proc === child) this.proc = null;
      this.initializedKey = '';
      try {
        child.stdin?.end();
      } catch {
        // ignore
      }
      if (!isExited(child)) {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
      }
      throw e;
    }
  }

  private handleMessage(msg: Record<string, unknown>): void {
    if (msg.t === 'init' && this.initWaiter) {
      const w = this.initWaiter;
      this.initWaiter = undefined;
      w.resolve(msg);
      return;
    }
    const sid = typeof msg.sid === 'number' ? msg.sid : 0;
    const cb = this.sessions.get(sid);
    if (!cb) return;
    if (msg.t === 'segment' && typeof msg.text === 'string') {
      cb.onSegment(msg.text);
    } else if (msg.t === 'final') {
      this.sessions.delete(sid);
      cb.onFinal(typeof msg.text === 'string' ? msg.text : '');
      this.bumpIdle();
    } else if (msg.t === 'error') {
      this.sessions.delete(sid);
      cb.onError(typeof msg.code === 'string' ? msg.code : 'provider_error');
      this.bumpIdle();
    }
  }

  /** Attaches a browser/desktop WebSocket channel to a bounded Silero VAD +
   * SenseVoice streaming session. */
  serveChannel(
    ch: Channel,
    models: SpeechModels | undefined,
    o: {
      hubSignal?: AbortSignal;
      now: () => number;
      onDone: (info: SpeechSessionInfo) => void;
    },
  ): ChannelHandlers {
    const startedAt = o.now();
    let audioBytes = 0;
    let chars = 0;
    let stoppedAt: number | undefined;
    let finalMs: number | undefined;
    let sid = 0;
    let started = false;
    let closed = false;
    let stopping = false;
    const ac = new AbortController();

    const finish = (outcome: 'ok' | 'error' | 'cancel', errorCode?: string, closeCode = 1000) => {
      if (closed) return;
      closed = true;
      ac.abort();
      clearTimeout(maxTimer);
      o.hubSignal?.removeEventListener('abort', onHubAbort);
      if (sid > 0 && this.sessions.has(sid)) {
        this.sessions.delete(sid);
        if (started) {
          try {
            this.sendJson({ op: 'session.cancel', sid });
          } catch {
            // ignore
          }
        }
        this.bumpIdle();
      }
      if (errorCode) {
        try {
          ch.send(JSON.stringify({ t: 'error', code: errorCode }));
        } catch {
          // ignore
        }
      }
      try {
        ch.close(closeCode, errorCode ?? '');
      } catch {
        // ignore
      }
      o.onDone({
        outcome,
        audioMs: Math.round(audioBytes / SPEECH_BYTES_PER_MS),
        durationMs: Math.max(0, o.now() - startedAt),
        chars,
        ...(finalMs !== undefined ? { finalMs } : {}),
        errorCode,
      });
    };

    const onHubAbort = () => finish('cancel', 'service_unavailable', 1001);
    o.hubSignal?.addEventListener('abort', onHubAbort, { once: true });
    const maxTimer = setTimeout(() => finish('error', 'timeout', 1008), MAX_SPEECH_DURATION_MS);
    maxTimer.unref?.();

    if (!models) {
      queueMicrotask(() => finish('error', 'model_not_installed', 1011));
      return { message() {}, close() {} };
    }
    if (!this.hasBinary()) {
      queueMicrotask(() => finish('error', 'engine_unavailable', 1011));
      return { message() {}, close() {} };
    }
    if (this.sessions.size >= this.maxConcurrent) {
      queueMicrotask(() => finish('error', 'busy', 1013));
      return { message() {}, close() {} };
    }

    // Reserve the session slot synchronously BEFORE awaiting worker startup/init
    // so concurrent upgrades cannot bypass maxConcurrent.
    sid = this.nextSid++;
    this.sessions.set(sid, {
      onSegment: (text) => {
        if (!closed && text) ch.send(JSON.stringify({ t: 'segment', text }));
      },
      onFinal: (text) => {
        if (closed) return;
        chars = [...text.trim()].length;
        if (stoppedAt !== undefined) finalMs = Math.max(0, o.now() - stoppedAt);
        ch.send(JSON.stringify({ t: 'final', text }));
        finish('ok', undefined, 1000);
      },
      onError: (code) => finish('error', code, 1011),
    });

    const readyPromise = this.ensureReady(models, ac.signal).then(
      () => {
        if (closed || !this.sessions.has(sid)) return;
        started = true;
        this.sendJson({ op: 'session.start', sid });
        ch.send(JSON.stringify({ t: 'ready', backend: this.activeBackend ?? 'cpu' }));
      },
      (e) => {
        const code = e instanceof Fail ? e.code : 'provider_error';
        finish('error', code, 1011);
      },
    );

    return {
      message: (data: Message) => {
        if (closed) return;
        if (typeof data !== 'string') {
          if (stopping) return;
          if (data.byteLength > MAX_PCM_FRAME_BYTES || data.byteLength % 2 !== 0) {
            finish('error', 'bad_request', 1003);
            return;
          }
          if (audioBytes + data.byteLength > this.maxAudioBytes) {
            finish('error', 'too_large', 1009);
            return;
          }
          audioBytes += data.byteLength;
          void readyPromise.then(() => {
            if (!closed && started && sid > 0) {
              if (!this.sendPcm(sid, data)) {
                finish('error', 'busy', 1013);
              }
            }
          });
          return;
        }
        let msg: { t?: unknown };
        try {
          msg = JSON.parse(data) as { t?: unknown };
        } catch {
          finish('error', 'bad_request', 1003);
          return;
        }
        if (msg.t === 'stop') {
          if (stopping) return;
          stopping = true;
          stoppedAt = o.now();
          void readyPromise.then(() => {
            if (!closed && started && sid > 0) {
              try {
                this.sendJson({ op: 'session.flush', sid });
              } catch {
                finish('error', 'provider_error', 1011);
              }
            }
          });
        } else if (msg.t === 'cancel') {
          finish('cancel', undefined, 1000);
        }
      },
      close: () => {
        // Reaching close() before onFinal already called finish('ok') means
        // the client disconnected before receiving the final transcript.
        finish('cancel');
      },
    };
  }

  async stopWorker(): Promise<void> {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
    const p = this.proc;
    this.proc = null;
    this.initializedKey = '';
    if (!this.hasBinary()) {
      this.activeBackend = undefined;
      this.fallback = false;
      this.fallbackReason = undefined;
    }
    if (!p || isExited(p)) return;
    try {
      if (p.stdin && !p.stdin.destroyed) {
        p.stdin.write(encodeFrame(KIND_JSON, Buffer.from(JSON.stringify({ op: 'shutdown' }), 'utf8')));
        p.stdin.end();
      }
    } catch {
      // ignore
    }
    if (!(await waitExit(p, this.stopGraceMs))) {
      try {
        p.kill('SIGTERM');
      } catch {
        // ignore
      }
      if (!(await waitExit(p, this.stopGraceMs))) {
        try {
          p.kill('SIGKILL');
        } catch {
          // ignore
        }
        await waitExit(p, 500);
      }
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.stopWorker();
  }
}
