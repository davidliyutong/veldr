// A detached node reports readiness on fd 3 to the local hub or SSH dialer.
//
// Readiness travels over pipe fd 3 (named by `${ENV_PREFIX}NODE_READY_FD=3`),
// requiring zero disk writes so ENOSPC / EROFS / EACCES failures surface in
// <10 ms instead of blind-polling node.sock for 15 s and pointing at an empty
// node.log. Older nodes that ignore the env var fall back seamlessly to socket
// polling.
import childProcess, { type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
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

function closeFd(fd: number): void {
  try {
    fs.closeSync(fd);
  } catch {
    // Never retry close: the descriptor number may already have been reused.
  }
}

function writeAndClose(fd: number, payload: string): void {
  try {
    const buf = Buffer.from(payload, 'utf8');
    let off = 0;
    while (off < buf.length) {
      const n = fs.writeSync(fd, buf, off, buf.length - off);
      if (n <= 0) break;
      off += n;
    }
  } catch {
    // Parent already closed its end or fd is invalid.
  } finally {
    closeFd(fd);
  }
}

function startupError(err: unknown) {
  const code = err instanceof Fail ? err.code : (classifySystemError(err)?.code ?? 'start_failed');
  const raw = err instanceof Fail ? (err.detail ?? err.message) : err instanceof Error ? err.message : String(err);
  const detail = defaultRedactor.redactLine(raw);
  return { code, ...(detail ? { detail } : {}) };
}

// No captured startup state while the runtime finishes reporting a failed spawn.
const ignoreLateError = () => {};

/** Signals to the launcher parent over fd 3 that the node is bound and serving. */
export function writeNodeReady(fd: number | undefined): void {
  if (fd === undefined) return;
  writeAndClose(fd, '{"ok":true}\n');
}

/** Classifies a startup error, signals structured JSON over fd 3, and closes it. */
export function writeNodeReadyError(fd: number | undefined, err: unknown): void {
  if (fd === undefined) return;
  writeAndClose(fd, `${JSON.stringify({ ok: false, ...startupError(err) })}\n`);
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
    if (fs.statSync(log).size > NODE_LOG_MAX) fs.renameSync(log, posix.join(opts.hostDir, 'node.old.log'));
  } catch {
    // no log yet or fs full/read-only
  }
  let logFd: number | 'ignore' = 'ignore';
  try {
    logFd = fs.openSync(log, 'a', 0o600);
  } catch {
    // Disk full or read-only: fd 3 can still report the startup error.
  }

  let child: ChildProcess;
  try {
    const [exe, ...prefixArgs] = opts.command;
    child = childProcess.spawn(exe, [...prefixArgs, 'node', '--instance', opts.instance, ...(opts.takeover ? ['--takeover'] : [])], {
      detached: true,
      stdio: ['ignore', logFd, logFd, 'pipe'],
      ...(opts.cwd ? { cwd: opts.cwd } : {}),
      env: { ...(opts.env ?? process.env), [NODE_READY_FD_ENV]: '3' },
    });
  } catch (err) {
    return { ready: Promise.resolve<NodeReadyResult>({ kind: 'error', ...startupError(err) }), dispose: () => {} };
  } finally {
    if (logFd !== 'ignore') closeFd(logFd);
  }

  const pipe = child.stdio?.[3] as (Readable & { unref?(): void }) | null | undefined;
  const bytes = Buffer.allocUnsafe(MAX_READY_BYTES);
  let length = 0;
  let settled = false;
  const { promise: ready, resolve: resolveReady } = Promise.withResolvers<NodeReadyResult>();

  function finish(result: NodeReadyResult) {
    if (settled) return;
    settled = true;
    resolveReady(result);
    child.off('error', onError);
    child.off('exit', onExit);
    child.off('close', onClose);
    if (!pipe) return;
    pipe.off('data', onData);
    pipe.off('end', onEnd);
    pipe.off('close', onEnd);
    pipe.off('error', onEnd);
    if (!pipe.closed) pipe.once('error', ignoreLateError);
    pipe.destroy();
  }

  function onError(err: Error) {
    finish({ kind: 'error', ...startupError(err) });
  }

  function onData(chunk: Buffer) {
    if (settled) return;
    const newline = chunk.indexOf(10);
    length += chunk.copy(bytes, length, 0, newline < 0 ? chunk.length : newline);
    if (newline >= 0 || length === bytes.length) onEnd();
  }

  let exitCode: number | null = null;
  let exitSignal: NodeJS.Signals | null = null;
  function onExit(code: number | null, signal: NodeJS.Signals | null) {
    exitCode = code;
    exitSignal = signal;
    // Buffered fd-3 bytes can still carry the more precise failure.
    if (!pipe) onEnd();
  }

  function onClose(code: number | null, signal: NodeJS.Signals | null) {
    exitCode ??= code;
    exitSignal ??= signal;
    onEnd();
  }

  function onEnd() {
    if (settled) return;
    const parsed = parseNodeReadyLine(bytes.toString('utf8', 0, length));
    if (parsed) return finish(parsed);
    const code = exitCode ?? child.exitCode;
    const signal = exitSignal ?? child.signalCode;
    if (code != null && code !== 0) return finish({ kind: 'error', code: 'start_failed', detail: `node exited with code ${code}` });
    if (signal) return finish({ kind: 'error', code: 'start_failed', detail: `node exited with signal ${signal}` });
    finish({ kind: 'eof' });
  }

  child.once('error', onError);
  child.once('exit', onExit);
  child.once('close', onClose);
  child.unref();
  if (pipe) {
    pipe.once('end', onEnd);
    pipe.once('error', onEnd);
    pipe.once('close', onEnd);
    pipe.unref?.();
    pipe.on('data', onData);
  }

  return {
    ready,
    dispose() {
      // A failed spawn without a PID reports its error on a later tick.
      if (!settled && !child.pid) child.once('error', ignoreLateError);
      finish({ kind: 'eof' });
    },
  };
}
