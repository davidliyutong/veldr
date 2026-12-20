// Private-stdio llama.cpp worker manager for Hub AI Assistant:
// - Lazy-started on first FIM completion or local_llama text request.
// - Reuses loaded models across calls; releases via idle timeout, stdin EOF,
//   or Hub shutdown AbortSignal.
// - Runs FIM completion with per-session latest-only superseding (a newer
//   request for the same sessionKey cancels its prior in-flight/queued FIM
//   without cancelling other sessions, bounded by maxFimQueue) independently
//   from general text generation.
// - Reports active hardware accelerator (metal | cuda | cpu) and CPU fallback.
import { NativeWorker, type WorkerOptions } from './worker.ts';
import { createInterface } from 'node:readline';
import { SerialQueue, waitForResult } from '../../../../backend/plugin-api/async.ts';
import { Fail } from '../../../../backend/plugin-api/errors.ts';
import type { GenerateRequest, GenerateResult } from '../../shared/providers/types.ts';

export interface FimRequest {
  prefix: string;
  suffix: string;
  modelPath: string;
  modelVersion: string;
  fimTokens: { prefix: string; suffix: string; middle: string };
  maxTokens: number;
  /** Strings that end the completion (the worker trims them). */
  stop?: readonly string[];
  /** Per-principal/editor session key: newer requests supersede only this session. */
  sessionKey?: string;
  signal: AbortSignal;
}

export interface FimResult {
  text: string;
  modelVersion: string;
  inputTokens?: number;
  outputTokens?: number;
}

export interface LlamaManagerOptions extends WorkerOptions {
  /** Override hello handshake timeout in ms (tests). */
  helloTimeoutMs?: number;
  /** Maximum queued distinct-session FIM requests behind the active one (default 4). */
  maxFimQueue?: number;
  /** Context window size for FIM model loads (default 2048). */
  fimCtxSize?: number;
  /** Context window size for general text model loads (default 8192). */
  textCtxSize?: number;
  /** GPU layers passed to llama.cpp (-1 = auto offload all with CPU fallback). */
  gpuLayers?: number;
}

interface PendingCall {
  resolve: (v: Record<string, unknown>) => void;
  reject: (e: Error) => void;
}

interface FimJob {
  sessionKey: string;
  req: FimRequest;
  ac: AbortController;
  onExtAbort: () => void;
  resolve: (v: FimResult) => void;
  reject: (e: Error) => void;
  settled: boolean;
}

const DEFAULT_HELLO_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_FIM_QUEUE = 4;
// The worker evaluates the whole prompt for every completion: a small
// context keeps that short (the hub sends about 1k tokens of it).
const DEFAULT_FIM_CTX = 2048;
const DEFAULT_TEXT_CTX = 8192;
const DEFAULT_GPU_LAYERS = -1;

function cancelledFail(): Fail {
  return new Fail('cancelled', 499, 'request cancelled');
}

async function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  try {
    return await waitForResult(promise, signal);
  } catch (err) {
    if (signal.aborted && err === signal.reason) throw cancelledFail();
    throw err;
  }
}

export class LlamaWorkerManager extends NativeWorker {
  private readonly helloTimeoutMs: number;
  private readonly maxFimQueue: number;
  private readonly fimCtxSize: number;
  private readonly textCtxSize: number;
  private readonly gpuLayers: number;
  private startPromise: Promise<void> | null = null;
  private fimLoadInFlight: { path: string; promise: Promise<void> } | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, PendingCall>();
  private loadedFim = '';
  private loadedText = '';

  // Separate queues: per-session superseding FIM queue (bounded by maxFimQueue);
  // general text generation runs on an independent FIFO chain.
  private activeFim: FimJob | null = null;
  private readonly fimQueue: FimJob[] = [];
  private readonly textQueue = new SerialQueue();

  constructor(o: LlamaManagerOptions) {
    super('llama', o, JSON.stringify({ op: 'shutdown' }) + '\n');
    this.helloTimeoutMs = o.helloTimeoutMs ?? DEFAULT_HELLO_TIMEOUT_MS;
    this.maxFimQueue = Math.max(1, o.maxFimQueue ?? DEFAULT_MAX_FIM_QUEUE);
    this.fimCtxSize = o.fimCtxSize ?? DEFAULT_FIM_CTX;
    this.textCtxSize = o.textCtxSize ?? DEFAULT_TEXT_CTX;
    this.gpuLayers = o.gpuLayers ?? DEFAULT_GPU_LAYERS;
  }
  private applyBackend(msg: Record<string, unknown>): void {
    const backend = msg.activeBackend;
    if (backend === 'metal' || backend === 'cuda' || backend === 'cpu') {
      this.activeBackend = backend;
    }
    if (typeof msg.fallback === 'boolean') {
      this.fallback = msg.fallback;
      if (!msg.fallback) this.fallbackReason = undefined;
    }
    if (typeof msg.fallbackReason === 'string' && msg.fallbackReason.trim()) {
      this.fallbackReason = msg.fallbackReason.trim();
    }
  }

  protected idle() {
    return this.pending.size === 0;
  }
  private async ensureStarted(signal: AbortSignal): Promise<void> {
    if (signal.aborted) throw cancelledFail();
    if (this.closed) throw new Fail('service_unavailable', 503, 'llama worker closed');
    if (!this.hasBinary()) throw new Fail('engine_unavailable', 503, 'local llama.cpp runtime is not installed');
    if (this.isRunning() && !this.startPromise) return;
    if (!this.startPromise) {
      this.startPromise = this.spawnAndHandshake().finally(() => {
        this.startPromise = null;
      });
    }
    await raceAbort(this.startPromise, signal);
  }

  private async spawnAndHandshake(): Promise<void> {
    const { child, watchExit } = this.launch('local llama.cpp runtime is not installed');
    this.clearModels();
    const rl = createInterface({ input: child.stdout! });
    rl.on('line', (line) => {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(line) as Record<string, unknown>;
      } catch {
        return;
      }
      const id = typeof msg.id === 'number' ? msg.id : 0;
      const waiter = this.pending.get(id);
      if (!waiter) return;
      this.pending.delete(id);
      if (msg.ok === false) {
        const code = typeof msg.code === 'string' ? msg.code : 'provider_error';
        const message = typeof msg.message === 'string' ? msg.message : 'llama worker error';
        waiter.reject(new Fail(code, code === 'cancelled' ? 499 : 502, message));
      } else {
        waiter.resolve(msg);
      }
      this.bumpIdle();
    });

    watchExit(() => {
      rl.close();
      this.clearModels();
      const err = new Fail('provider_error', 502, 'llama worker exited unexpectedly');
      for (const w of this.pending.values()) w.reject(err);
      this.pending.clear();
    });

    try {
      const hello = await this.rpc({ op: 'hello' }, AbortSignal.timeout(this.helloTimeoutMs));
      this.applyBackend(hello);
    } catch (e) {
      this.clearModels();
      this.failedStart(child);
      throw e;
    }
  }

  private sendRaw(msg: Record<string, unknown>): void {
    if (!this.proc?.stdin || this.proc.stdin.destroyed) {
      throw new Fail('provider_error', 502, 'llama worker stdin closed');
    }
    this.proc.stdin.write(JSON.stringify(msg) + '\n');
  }

  private rpc(payload: Record<string, unknown>, signal: AbortSignal, assignedId?: number): Promise<Record<string, unknown>> {
    if (signal.aborted) return Promise.reject(cancelledFail());
    const id = assignedId ?? this.nextId++;
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const onAbort = () => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        try {
          this.sendRaw({ op: 'cancel', id });
        } catch {
          // ignore
        }
        reject(cancelledFail());
      };
      this.pending.set(id, {
        resolve: (v) => {
          signal.removeEventListener('abort', onAbort);
          resolve(v);
        },
        reject: (e) => {
          signal.removeEventListener('abort', onAbort);
          reject(e);
        },
      });
      signal.addEventListener('abort', onAbort, { once: true });
      try {
        this.sendRaw({ ...payload, id });
      } catch (e) {
        this.pending.delete(id);
        signal.removeEventListener('abort', onAbort);
        reject(e as Error);
      }
    });
  }

  /** Whether the completion model at modelPath is loaded (a request
   * then pays only for its prompt and output). */
  isFimLoaded(modelPath: string): boolean {
    return this.loadedFim === modelPath;
  }

  /** Starts the worker and loads the completion model ahead of the first
   * request (an editor gained focus); a load under way is joined. */
  async warmFim(modelPath: string, signal: AbortSignal): Promise<void> {
    if (this.loadedFim === modelPath) return;
    try {
      await this.ensureStarted(signal);
      await this.ensureFimLoaded(modelPath, signal);
    } finally {
      this.bumpIdle();
    }
  }

  /** Whether a load of the completion model at modelPath is under way. */
  isFimLoading(modelPath: string): boolean {
    return this.fimLoadInFlight?.path === modelPath;
  }

  private async ensureFimLoaded(modelPath: string, signal: AbortSignal): Promise<void> {
    if (signal.aborted) throw cancelledFail();
    if (this.loadedFim === modelPath) return;
    if (!this.fimLoadInFlight || this.fimLoadInFlight.path !== modelPath) {
      const p = this.rpc(
        { op: 'load', role: 'fim', modelPath, ctxSize: this.fimCtxSize, gpuLayers: this.gpuLayers },
        AbortSignal.timeout(60_000),
      )
        .then((loaded) => {
          this.loadedFim = modelPath;
          this.applyBackend(loaded);
        })
        .finally(() => {
          if (this.fimLoadInFlight?.promise === p) this.fimLoadInFlight = null;
        });
      this.fimLoadInFlight = { path: modelPath, promise: p };
    }
    await raceAbort(this.fimLoadInFlight.promise, signal);
  }

  private settleFimJob(job: FimJob, err: Error): void {
    if (job.settled) return;
    job.settled = true;
    job.req.signal.removeEventListener('abort', job.onExtAbort);
    job.ac.abort();
    job.reject(err);
  }

  private pumpFimQueue(): void {
    if (this.activeFim) return;
    while (this.fimQueue.length > 0) {
      const next = this.fimQueue.shift()!;
      if (next.settled || next.req.signal.aborted || next.ac.signal.aborted) {
        this.settleFimJob(next, cancelledFail());
        continue;
      }
      this.activeFim = next;
      void this.runFimJob(next);
      return;
    }
  }

  private async runFimJob(job: FimJob): Promise<void> {
    const { req, ac } = job;
    try {
      await this.ensureStarted(ac.signal);
      if (this.activeFim !== job || ac.signal.aborted) throw cancelledFail();
      await this.ensureFimLoaded(req.modelPath, ac.signal);
      if (this.activeFim !== job || ac.signal.aborted) throw cancelledFail();

      const res = await this.rpc(
        {
          op: 'fim',
          prefix: req.prefix,
          suffix: req.suffix,
          fimTokens: req.fimTokens,
          maxTokens: req.maxTokens,
          ...(req.stop?.length ? { stop: [...req.stop] } : {}),
        },
        ac.signal,
      );
      if (job.settled) return;
      job.settled = true;
      req.signal.removeEventListener('abort', job.onExtAbort);
      const text = typeof res.text === 'string' ? res.text : '';
      job.resolve({
        text,
        modelVersion: req.modelVersion,
        inputTokens: typeof res.inputTokens === 'number' ? res.inputTokens : undefined,
        outputTokens: typeof res.outputTokens === 'number' ? res.outputTokens : undefined,
      });
    } catch (e) {
      if (!job.settled) {
        job.settled = true;
        req.signal.removeEventListener('abort', job.onExtAbort);
        job.reject(e instanceof Error ? e : new Error(String(e)));
      }
    } finally {
      if (this.activeFim === job) this.activeFim = null;
      this.pumpFimQueue();
      this.bumpIdle();
    }
  }

  /** Runs a FIM inline completion on the dedicated per-session FIM lane:
   * - A newer request with the same sessionKey supersedes and cancels the older
   *   in-flight or queued request for THAT sessionKey only.
   * - Requests from distinct sessionKeys never cancel each other; they wait in
   *   a bounded FIFO queue (maxFimQueue) honoring their own AbortSignal, and
   *   fail with 429 busy if the queue is full. */
  completeFim(req: FimRequest): Promise<FimResult> {
    if (req.signal.aborted) return Promise.reject(cancelledFail());

    const sessionKey = req.sessionKey?.trim() || 'default';

    // 1. Supersede any existing queued request for this sessionKey first.
    for (let i = this.fimQueue.length - 1; i >= 0; i--) {
      if (this.fimQueue[i]!.sessionKey === sessionKey) {
        const prev = this.fimQueue.splice(i, 1)[0]!;
        this.settleFimJob(prev, cancelledFail());
      }
    }

    // 2. Supersede an active in-flight request ONLY if it belongs to the same sessionKey.
    if (this.activeFim && this.activeFim.sessionKey === sessionKey) {
      const prev = this.activeFim;
      this.activeFim = null;
      this.settleFimJob(prev, cancelledFail());
    }

    // 3. Enforce queue bound when another session holds the active FIM slot.
    if (this.activeFim && this.fimQueue.length >= this.maxFimQueue) {
      return Promise.reject(new Fail('busy', 429, 'too many queued completion requests'));
    }

    return new Promise<FimResult>((resolve, reject) => {
      const ac = new AbortController();
      const job: FimJob = {
        sessionKey,
        req,
        ac,
        onExtAbort: () => {
          const idx = this.fimQueue.indexOf(job);
          if (idx !== -1) this.fimQueue.splice(idx, 1);
          const wasActive = this.activeFim === job;
          if (wasActive) this.activeFim = null;
          this.settleFimJob(job, cancelledFail());
          if (wasActive) this.pumpFimQueue();
        },
        resolve,
        reject,
        settled: false,
      };
      req.signal.addEventListener('abort', job.onExtAbort, { once: true });
      this.fimQueue.push(job);
      this.pumpFimQueue();
    });
  }

  /** Runs a general text task on the independent FIFO text generation queue,
   * honoring req.signal immediately while queued or executing. */
  async generateText(req: GenerateRequest & { modelPath: string }): Promise<GenerateResult> {
    if (req.signal.aborted) throw cancelledFail();

    try {
      return await this.textQueue.run(async () => {
        await this.ensureStarted(req.signal);
        if (this.loadedText !== req.modelPath) {
          const loaded = await this.rpc(
            { op: 'load', role: 'text', modelPath: req.modelPath, ctxSize: this.textCtxSize, gpuLayers: this.gpuLayers },
            req.signal,
          );
          this.loadedText = req.modelPath;
          this.applyBackend(loaded);
        }
        const res = await this.rpc(
          {
            op: 'generate',
            system: req.system,
            user: req.user,
            maxTokens: req.maxOutputTokens,
            ...(req.jsonSchema ? { jsonSchema: req.jsonSchema.schema } : {}),
          },
          req.signal,
        );
        const text = typeof res.text === 'string' ? res.text.trim() : '';
        if (!text) throw new Fail('provider_error', 502, 'local llama returned empty output');
        return {
          text,
          model: req.model,
          inputTokens: typeof res.inputTokens === 'number' ? res.inputTokens : undefined,
          outputTokens: typeof res.outputTokens === 'number' ? res.outputTokens : undefined,
        };
      }, req.signal);
    } catch (err) {
      if (req.signal.aborted && err === req.signal.reason) throw cancelledFail();
      throw err;
    } finally {
      this.bumpIdle();
    }
  }

  /** Unloads a loaded model by role ('fim' | 'text') or by file path. */
  async unloadModel(modelPathOrRole: string): Promise<void> {
    if (!this.isRunning()) return;
    const tasks: Promise<unknown>[] = [];
    for (const role of ['fim', 'text'] as const) {
      const loaded = role === 'fim' ? this.loadedFim : this.loadedText;
      if (modelPathOrRole !== role && (!loaded || loaded !== modelPathOrRole)) continue;
      if (role === 'fim') {
        this.loadedFim = '';
        this.fimLoadInFlight = null;
      } else this.loadedText = '';
      tasks.push(this.rpc({ op: 'unload', role }, AbortSignal.timeout(3_000)).catch(() => {}));
    }
    await Promise.all(tasks);
  }

  protected reset() {
    if (this.activeFim) {
      const cur = this.activeFim;
      this.activeFim = null;
      this.settleFimJob(cur, cancelledFail());
    }
    while (this.fimQueue.length > 0) {
      this.settleFimJob(this.fimQueue.shift()!, cancelledFail());
    }
    this.clearModels();
  }
  private clearModels() {
    this.loadedFim = '';
    this.loadedText = '';
    this.fimLoadInFlight = null;
  }
}
