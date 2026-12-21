import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { SLUG, env as brandEnv } from '../../../../backend/plugin-api/brand.ts';
import type { Logger } from '../../../../backend/plugin-api/log.ts';
import { Fail } from '../../../../backend/plugin-api/errors.ts';

export type AcceleratorBackend = 'metal' | 'cuda' | 'cpu';

export interface EngineStatus {
  available: boolean;
  activeBackend?: AcceleratorBackend;
  fallback?: boolean;
  fallbackReason?: string;
  reason?: string;
}

export interface WorkerOptions {
  runtimeDir?: string | (() => string | undefined);
  workerBin?: string;
  workerArgs?: readonly string[];
  idleMs?: number;
  stopGraceMs?: number;
  logger: Logger;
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

/** Discovers the Hub-only native AI runtime directory when not passed explicitly. */
function discoverAiRuntimeDir(explicit: string | undefined, binaryName: string): string {
  const candidates = [
    explicit,
    process.env[brandEnv('AI_RUNTIME_DIR')],
    join(dirname(process.execPath), '..', 'lib', SLUG, 'ai-runtime'),
    join(dirname(process.execPath), 'ai-runtime'),
  ].filter((p): p is string => Boolean(p && p.trim()));
  for (const dir of candidates) {
    if (existsSync(join(dir, binaryName))) return dir;
  }
  return explicit ?? '';
}

type State =
  | { kind: 'idle' }
  | { kind: 'running'; child: ChildProcess; cleanup?: () => void; timer?: ReturnType<typeof setTimeout> }
  | { kind: 'closed' };

type Action = { kind: 'start'; child: ChildProcess } | { kind: 'exit'; child: ChildProcess } | { kind: 'stop' } | { kind: 'close' };

function transition(state: State, action: Action): State {
  if (state.kind === 'closed') return state;
  switch (action.kind) {
    case 'close':
      return { kind: 'closed' };
    case 'stop':
      return { kind: 'idle' };
    case 'exit':
      return state.kind === 'running' && state.child === action.child ? { kind: 'idle' } : state;
    case 'start':
      return { kind: 'running', child: action.child };
  }
}

// The managers own their respective protocols, queue policy and handshakes.
// Each process owns its idle timer and graceful shutdown sequence.
export abstract class NativeWorker {
  private state: State = { kind: 'idle' };
  protected activeBackend?: AcceleratorBackend;
  protected fallback = false;
  protected fallbackReason?: string;
  private readonly options: WorkerOptions;
  private readonly name: 'llama' | 'speech';
  private readonly shutdown: string | Buffer;

  protected constructor(name: 'llama' | 'speech', options: WorkerOptions, shutdown: string | Buffer) {
    this.name = name;
    this.options = { ...options };
    this.shutdown = shutdown;
  }
  protected abstract idle(): boolean;
  protected abstract reset(): void;
  protected get closed() {
    return this.state.kind === 'closed';
  }
  protected get proc() {
    return this.state.kind === 'running' ? this.state.child : null;
  }
  private move(action: Action) {
    const prev = this.state;
    this.state = transition(prev, action);
    if (prev !== this.state && prev.kind === 'running') {
      clearTimeout(prev.timer);
      // Settle the outgoing process's requests before its replacement can start.
      prev.cleanup?.();
    }
  }
  private resolveBinPath(): string {
    const { workerBin, runtimeDir } = this.options;
    if (workerBin) return workerBin;
    const file = `${SLUG}-${this.name}-worker${process.platform === 'win32' ? '.exe' : ''}`;
    const dir = typeof runtimeDir === 'function' ? runtimeDir() : discoverAiRuntimeDir(runtimeDir, file);
    return dir ? join(dir, file) : '';
  }

  hasBinary(): boolean {
    const binPath = this.resolveBinPath();
    return Boolean(binPath && existsSync(binPath));
  }

  isRunning(): boolean {
    return Boolean(this.proc && !isExited(this.proc));
  }

  status(): EngineStatus {
    if (!this.hasBinary()) {
      return { available: false, reason: 'engine_unavailable' };
    }
    return {
      available: true,
      ...(this.activeBackend ? { activeBackend: this.activeBackend } : {}),
      ...(this.fallback ? { fallback: true } : {}),
      ...(this.fallback && this.fallbackReason ? { fallbackReason: this.fallbackReason } : {}),
    };
  }

  protected bumpIdle() {
    const state = this.state;
    const ms = this.options.idleMs ?? 5 * 60_000;
    if (state.kind !== 'running' || ms <= 0) return;
    clearTimeout(state.timer);
    state.timer = setTimeout(() => {
      if (this.state === state && this.idle()) void this.stopWorker();
    }, ms);
    state.timer.unref?.();
  }

  protected launch(missing: string) {
    const bin = this.resolveBinPath();
    if (!bin || !existsSync(bin)) throw new Fail('engine_unavailable', 503, missing);
    if (this.closed) throw new Fail('service_unavailable', 503, this.name + ' worker closed');
    const child = spawn(bin, [...(this.options.workerArgs ?? [])], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    this.move({ kind: 'start', child });
    const label = 'ai ' + this.name + '-worker';
    const { logger } = this.options;
    let stderrTail = '';
    child.stderr?.on('data', (chunk: Buffer) => {
      const line = chunk.toString('utf8').trim();
      if (line) {
        stderrTail = (stderrTail ? `${stderrTail}\n${line}` : line).slice(-1024);
        logger(`${label}: ${line.slice(0, 240)}`);
      }
    });
    child.stdin?.on('error', () => {});

    const watchExit = (cleanup: () => void) => {
      if (this.state.kind !== 'running' || this.state.child !== child) return;
      this.state.cleanup = cleanup;
      const onExit = (code?: number | null | Error, signal?: NodeJS.Signals | null) => {
        if (this.proc !== child) return;
        this.move({ kind: 'exit', child });
        if (code instanceof Error || (code !== 0 && code !== null) || signal) {
          const why = code instanceof Error ? code.message : signal ? `signal ${signal}` : `exit code ${code}`;
          const tail = stderrTail ? ` (${stderrTail.split('\n').at(-1)})` : '';
          logger(`${label}: exited unexpectedly (${why})${tail}`);
        }
      };
      child.once('exit', onExit);
      child.once('error', onExit);
    };
    return { child, watchExit };
  }

  protected failedStart(child: ChildProcess) {
    this.move({ kind: 'exit', child });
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
  }
  stopWorker() {
    return this.stop('stop');
  }
  close() {
    return this.stop('close');
  }
  private async stop(kind: 'stop' | 'close') {
    const p = this.proc;
    this.move({ kind });
    this.reset();
    const grace = this.options.stopGraceMs ?? 1500;
    if (!this.hasBinary()) {
      this.activeBackend = undefined;
      this.fallback = false;
      this.fallbackReason = undefined;
    }
    if (!p || isExited(p)) return;
    try {
      if (p.stdin && !p.stdin.destroyed) {
        p.stdin.write(this.shutdown);
        p.stdin.end();
      }
    } catch {
      // ignore
    }
    for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
      if (await waitExit(p, grace)) return;
      try {
        p.kill(signal);
      } catch {
        // The process may have exited since the timeout.
      }
    }
    await waitExit(p, 500);
  }
}
