// Shared detached node launcher and fd-3 readiness pipe (`ready_fd`), used by
// both `machine/dial.ts` (SSH `node dial`) and `kernel/machines/transport/local.ts`
// (local machine hub transport), plus the child-side writers called by
// `machine/node.ts`.
//
// Readiness travels over pipe fd 3 (named by `${ENV_PREFIX}NODE_READY_FD=3`),
// requiring zero disk writes so ENOSPC / EROFS / EACCES failures surface in
// <10 ms instead of blind-polling node.sock for 15 s and pointing at an empty
// node.log. Older nodes that ignore the env var fall back seamlessly to socket
// polling.
import { spawn } from 'node:child_process';
import { closeSync, openSync, renameSync, statSync, writeSync } from 'node:fs';
import { posix } from 'node:path';
import type { Readable } from 'node:stream';
import { env as brandEnv } from '../lib/brand.ts';
import { Fail } from '../lib/fail.ts';
import { defaultRedactor } from '../lib/redact.ts';
import { classifyErrnoName, classifySystemError } from '../lib/syserr.ts';

/** Environment variable naming the readiness pipe fd inherited by `node`. */
export const NODE_READY_FD_ENV = brandEnv('NODE_READY_FD');

/** A node's log moves to node.old.log at this size when a node starts. */
const NODE_LOG_MAX = 1 << 20;

/** Maximum bytes accepted on the readiness pipe before closing. */
const MAX_READY_BYTES = 4096;

export type NodeReadyResult = { kind: 'ready' } | { kind: 'error'; code: string; detail?: string } | { kind: 'eof' };

export interface StartedNode {
  /** Resolves as soon as the node reports readiness/failure on fd 3 or exits early. */
  readonly ready: Promise<NodeReadyResult>;
  /** Detaches listeners and closes the parent end of fd 3. */
  dispose(): void;
}

export interface StartNodeOptions {
  readonly command: readonly string[];
  readonly instance: string;
  readonly hostDir: string;
  readonly takeover: boolean;
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
}

/** Reads and removes NODE_READY_FD_ENV from env (default process.env) so child
 * processes (terminals, helpers) never inherit the readiness fd env var. */
export function takeNodeReadyFd(env: NodeJS.ProcessEnv = process.env): number | undefined {
  const raw = env[NODE_READY_FD_ENV];
  delete env[NODE_READY_FD_ENV];
  if (!raw || !/^\d+$/.test(raw)) return undefined;
  const fd = Number(raw);
  return Number.isSafeInteger(fd) && fd >= 3 ? fd : undefined;
}

function writeAndClose(fd: number, payload: string): void {
  try {
    const buf = Buffer.from(payload, 'utf8');
    let off = 0;
    while (off < buf.length) {
      const n = writeSync(fd, buf, off, buf.length - off);
      if (n <= 0) break;
      off += n;
    }
  } catch {
    // Parent already closed its end or fd is invalid.
  } finally {
    try {
      closeSync(fd);
    } catch {
      // already closed
    }
  }
}

/** Signals to the launcher parent over fd 3 that the node is bound and serving. */
export function writeNodeReady(fd: number | undefined): void {
  if (fd === undefined) return;
  writeAndClose(fd, '{"ok":true}\n');
}

/** Classifies a startup error, signals structured JSON over fd 3, and closes it. */
export function writeNodeReadyError(fd: number | undefined, err: unknown): void {
  if (fd === undefined) return;
  const sys = classifySystemError(err);
  const code = err instanceof Fail ? err.code : (sys?.code ?? 'start_failed');
  const raw = err instanceof Fail ? (err.detail ?? err.message) : err instanceof Error ? err.message : String(err);
  const detail = defaultRedactor.redactLine(raw);
  writeAndClose(fd, `${JSON.stringify({ ok: false, code, ...(detail ? { detail } : {}) })}\n`);
}

/** Builds a Fail from a structured node ready_fd error, preserving HTTP status. */
export function nodeReadyFail(code: string, detail?: string): Fail {
  const classified = classifyErrnoName(code, detail ?? code);
  const status = classified?.httpStatus ?? 502;
  const msg = detail ? `start the node: ${detail}` : `start the node: ${code}`;
  return new Fail(classified?.code ?? code, status, msg, detail ? { detail } : {});
}

/** Parses one JSON line emitted by a node on its readiness fd. */
export function parseNodeReadyLine(line: string): NodeReadyResult | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed) as { ok?: unknown; code?: unknown; detail?: unknown; error?: unknown };
    if (parsed && parsed.ok === true) return { kind: 'ready' };
    if (parsed && parsed.ok === false) {
      const code = typeof parsed.code === 'string' && parsed.code ? parsed.code : 'start_failed';
      const rawDetail = typeof parsed.detail === 'string' ? parsed.detail : typeof parsed.error === 'string' ? parsed.error : undefined;
      const detail = rawDetail ? defaultRedactor.redactLine(rawDetail) : undefined;
      return { kind: 'error', code, ...(detail ? { detail } : {}) };
    }
  } catch {
    // non-JSON noise
  }
  return null;
}

/** Starts `<exe> node --instance <instance> [--takeover]` detached in its own
 * session with stdout/stderr pointing at `<hostDir>/node.log` (falling back to
 * `ignore` if disk is full) and fd 3 as a readiness pipe. */
export function startDetachedNode(opts: StartNodeOptions): StartedNode {
  const log = posix.join(opts.hostDir, 'node.log');
  try {
    if (statSync(log).size > NODE_LOG_MAX) renameSync(log, posix.join(opts.hostDir, 'node.old.log'));
  } catch {
    // no log yet or fs full/read-only
  }
  let logFd: number | null = null;
  try {
    logFd = openSync(log, 'a', 0o600);
  } catch {
    // Disk may be full or read-only: still spawn with fd 3 so the node reports
    // the exact startup error immediately without touching disk.
    logFd = null;
  }

  const [exe, ...prefixArgs] = opts.command;
  const outStdio: number | 'ignore' = logFd ?? 'ignore';
  const env: NodeJS.ProcessEnv = { ...(opts.env ?? process.env), [NODE_READY_FD_ENV]: '3' };

  let child: ReturnType<typeof spawn>;
  try {
    child = spawn(exe!, [...prefixArgs, 'node', '--instance', opts.instance, ...(opts.takeover ? ['--takeover'] : [])], {
      detached: true,
      stdio: ['ignore', outStdio, outStdio, 'pipe'],
      ...(opts.cwd ? { cwd: opts.cwd } : {}),
      env,
    });
  } catch (e) {
    if (logFd !== null) closeSync(logFd);
    const sys = classifySystemError(e);
    const detail = defaultRedactor.redactLine((e as Error)?.message ?? String(e));
    return {
      ready: Promise.resolve({ kind: 'error', code: sys?.code ?? 'start_failed', ...(detail ? { detail } : {}) }),
      dispose: () => {},
    };
  } finally {
    if (logFd !== null) {
      try {
        closeSync(logFd);
      } catch {
        // already closed
      }
    }
  }

  const readyPipe = child.stdio[3] as Readable | null;
  let settled = false;
  let resolveReady!: (r: NodeReadyResult) => void;
  const ready = new Promise<NodeReadyResult>((resolve) => {
    resolveReady = resolve;
  });

  const finish = (r: NodeReadyResult) => {
    if (settled) return;
    settled = true;
    cleanupPipe();
    resolveReady(r);
  };

  const cleanupPipe = () => {
    if (!readyPipe) return;
    readyPipe.removeAllListeners('data');
    readyPipe.removeAllListeners('end');
    readyPipe.removeAllListeners('close');
    readyPipe.removeAllListeners('error');
    try {
      readyPipe.destroy();
    } catch {
      // already closed
    }
  };

  let buf = '';
  let exitCode: number | null = null;
  let exitSignal: NodeJS.Signals | null = null;

  const finishFromExit = () => {
    const parsed = parseNodeReadyLine(buf);
    if (parsed) return finish(parsed);
    const code = exitCode ?? child.exitCode;
    const sig = exitSignal ?? child.signalCode;
    if (code !== null && code !== 0) {
      return finish({ kind: 'error', code: 'start_failed', detail: `node exited with code ${code}` });
    }
    if (sig) {
      return finish({ kind: 'error', code: 'start_failed', detail: `node exited with signal ${sig}` });
    }
    return finish({ kind: 'eof' });
  };

  if (readyPipe) {
    readyPipe.on('data', (chunk: Buffer) => {
      if (settled) return;
      buf += chunk.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl >= 0) {
        const parsed = parseNodeReadyLine(buf.slice(0, nl));
        finish(parsed ?? { kind: 'eof' });
      } else if (Buffer.byteLength(buf, 'utf8') >= MAX_READY_BYTES) {
        const parsed = parseNodeReadyLine(buf);
        finish(parsed ?? { kind: 'eof' });
      }
    });
    readyPipe.on('end', finishFromExit);
    readyPipe.on('error', finishFromExit);
    // Never keep the parent event loop alive solely on the readiness pipe.
    (readyPipe as unknown as { unref?: () => void }).unref?.();
  }

  child.once('error', (err) => {
    const sys = classifySystemError(err);
    const detail = defaultRedactor.redactLine(err.message);
    finish({ kind: 'error', code: sys?.code ?? 'start_failed', ...(detail ? { detail } : {}) });
  });
  child.once('exit', (code, sig) => {
    exitCode = code;
    exitSignal = sig;
    // Wait for readyPipe 'end' when a pipe exists so buffered JSON bytes are
    // drained before falling back to exitCode.
    if (!readyPipe) finishFromExit();
  });
  child.once('close', (code, sig) => {
    if (exitCode === null) exitCode = code;
    if (exitSignal === null) exitSignal = sig;
    finishFromExit();
  });
  child.unref();

  return {
    ready,
    dispose: () => finish({ kind: 'eof' }),
  };
}
