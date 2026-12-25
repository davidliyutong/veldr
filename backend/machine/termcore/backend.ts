// @state terminal-adoption | Host, address and holder connection | holder loss, core restart or exit | reconcile the recorded program before replay | detach on shutdown and reap confirmed exits | Connected holder, replay cursor and exit evidence
// @state-input terminal-records | An adopted process keeps its original address and recorded stop intent
// The node's own terminal core (docs/features/21-terminal-core.md): a
// standalone native daemon (`termcore`, built in `native/termcore/`) serving
// `hc` Generation 1 on `<run>/hc.sock` over one detached `pty-holder` per
// terminal. Both executables are carried by compiled builds (`termcore.gz` and
// `pty-holder.gz`, backend/scripts/build.ts), installed at fixed per-host paths
// `<hostDir>/termcore` and `<hostDir>/pty-holder` via atomic rename so running
// holders keep their inode and macOS Full Disk Access path. `<run>/termcore.lock`
// (flock, handed off atomically to `termcore` via `--lock-fd`) keeps one daemon
// per instance and host across 3-generation takeovers and rollbacks.
//
// A daemon runs for the nodes that own it, each through a connection it keeps
// open (`core.own`), and lets go of its terminals OWNER_GRACE_MS after the last
// one ended, whether that node exited or was killed. A node of an earlier
// release refuses to start over a socket that answers and never owns the
// daemon, so a daemon that outlived its nodes would shut it out.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import { lstat, readdir, readFile, stat } from 'node:fs/promises';
import { connect, type Socket } from 'node:net';
import { join } from 'node:path';
import { env as brandEnv, ENV_PREFIX } from '#shared/lib/brand.ts';
import { Fail } from '#shared/lib/fail.ts';
import type { Logger } from '#shared/lib/log.ts';
import { makeRun, type Dirs } from '#shared/host/hostdirs.ts';
import { classifySystemError } from '#shared/lib/syserr.ts';
import { waitMs } from '#shared/lib/wait.ts';
import { HCCode, VERSION } from '#shared/proto/agentproto/index.ts';
import { Conn } from '#shared/proto/hc/index.ts';
import { prepareCoreSocket } from '../coresocket.ts';
import { probeCoreTakeover, type CoreTakeoverState } from '../coretakeover.ts';
import { carriedFile, ExecutableFile, type Carried } from '../exefile.ts';
import { dialUnix } from '../sockets.ts';
import { tryLock } from '../sys/fs.ts';
import { peerCred, socketFd, startToken } from '../sys/proc.ts';
import { termcoreDbPath } from './store.ts';

export const PTY_HOLDER_BIN = 'pty-holder';
export const TERMCORE_BIN = 'termcore';
/** Finished terminals' records are kept this long by termcore. */
export const FINISHED_RETENTION_MS = 24 * 60 * 60_000;
/** How long a start waits for another server of the instance to let go. */
const LOCK_WAIT_MS = 15_000;
/** How long start waits for the detached termcore launcher to signal readiness. */
const START_TIMEOUT_MS = 15_000;
/** How long detach/stop waits for the standalone termcore daemon to exit. */
const STOP_WAIT_MS = 10_000;
/** How long termcore runs on without a node that owns it: long enough for a
 * node to be started again, and below the 15 s a node of an earlier release
 * waits for termcore.lock. */
const OWNER_GRACE_MS = 10_000;
/** How often a node tries to own a daemon again whose connection it lost. */
const REOWN_MS = 500;

export interface TermcoreMeta {
  pid: number;
  core_id?: string;
  version: string;
  digest: string;
  holder_digest: string;
  socket_dev?: string;
  socket_ino: string;
}

export interface InternalCoreOptions {
  dirs: Dirs;
  session: string;
  socket: string;
  logger: Logger;
  /** Gives the pty-holder this build carries (tests give another). */
  carry?: () => Carried | null;
  /** Gives the termcore daemon this build carries (tests give another). */
  carryCore?: () => Carried | null;
  /** A pty-holder to run instead of the installed one (tests, runs from
   * the sources): <ENV_PREFIX>PTY_HOLDER_BIN. */
  holderBin?: string;
  /** A termcore daemon to run instead of the installed one (tests, runs from
   * the sources): <ENV_PREFIX>TERMCORE_BIN. */
  coreBin?: string;
  /** Optional custom SQLite database path (tests; defaults to termcore-<hostid>.db). */
  dbPath?: string;
  /** Optional version string advertised by termcore (defaults to `internal-${VERSION}`). */
  version?: string;
  /** Extra CLI flags passed to termcore, which override its own (tests). */
  daemonArgs?: readonly string[];
  /** Optional override for lock acquisition wait timeout in ms (tests). */
  lockWaitMs?: number;
  env?: NodeJS.ProcessEnv;
}

/** This node's hold on a daemon: the connection that owns it. */
type Ownership =
  { readonly kind: 'none' } | { readonly kind: 'owner'; readonly pid: number; readonly startToken: string | null; readonly conn: Conn };

function pidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function fileSha256(path: string): Promise<string> {
  try {
    const buf = await readFile(path);
    return createHash('sha256').update(buf).digest('hex');
  } catch {
    return '';
  }
}

function probeRefusedOrGone(socketPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    const s = connect(socketPath);
    const done = (v: boolean) => {
      clearTimeout(timer);
      s.destroy();
      resolve(v);
    };
    const timer = setTimeout(() => done(false), 100);
    timer.unref?.();
    s.once('connect', () => done(false));
    s.once('error', (err: NodeJS.ErrnoException) => done(err.code === 'ECONNREFUSED' || err.code === 'ENOENT'));
  });
}

function devInoOf(socketId: string | null): string | null {
  if (!socketId) return null;
  const parts = socketId.split('/');
  return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : null;
}

async function socketGoneOrRefused(socketPath: string, beforeDevIno: string | null): Promise<boolean> {
  const st = lstatSync(socketPath, { bigint: true, throwIfNoEntry: false });
  // Socket gone or already replaced by a successor daemon.
  if (!st) return true;
  if (beforeDevIno !== null && `${st.dev}/${st.ino}` !== beforeDevIno) return true;
  // If the exiting daemon died leaving a stale refused socket of the same inode,
  // prepareCoreSocket will unlink it safely; do not hang for STOP_WAIT_MS.
  return await probeRefusedOrGone(socketPath);
}

function lockReleased(lockPath: string): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(lockPath, constants.O_RDWR | constants.O_NOFOLLOW);
    return tryLock(fd);
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT';
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

async function waitDaemonExit(
  pid: number,
  token: string | null,
  socketPath: string,
  beforeSocketId: string | null,
  signal?: AbortSignal,
  legacyLockPath?: string,
): Promise<void> {
  const timeout = AbortSignal.timeout(STOP_WAIT_MS);
  const sig = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const beforeDevIno = devInoOf(beforeSocketId);
  for (;;) {
    let exited = false;
    if (token !== null) {
      const cur = startToken(pid);
      if (cur !== null && cur !== token) exited = true;
    }
    if (!exited && !pidAlive(pid)) exited = true;
    if (exited) {
      if (await socketGoneOrRefused(socketPath, beforeDevIno)) return;
    } else if (legacyLockPath !== undefined) {
      // Generation-2 in-node TS server detaches hc.sock and releases termcore.lock
      // while the Bun node process stays alive draining hub sessions.
      if ((await socketGoneOrRefused(socketPath, beforeDevIno)) && lockReleased(legacyLockPath)) return;
    }
    signal?.throwIfAborted();
    if (timeout.aborted) throw new Fail(HCCode.StopFailed, 500, `termcore (pid ${pid}) did not exit within ${STOP_WAIT_MS / 1000} s`);
    await waitMs(25, sig).catch(() => {});
  }
}

export class InternalCore {
  readonly holder: ExecutableFile;
  readonly core: ExecutableFile;
  private readonly o: InternalCoreOptions;
  private readonly explicitBin?: string;
  private readonly explicitCoreBin?: string;
  private carried: Promise<Carried | null> | undefined;
  private carriedCore: Promise<Carried | null> | undefined;
  private ownership: Ownership = { kind: 'none' };

  constructor(o: InternalCoreOptions) {
    this.o = o;
    const env = o.env ?? process.env;
    this.holder = new ExecutableFile(join(o.dirs.host, PTY_HOLDER_BIN));
    this.core = new ExecutableFile(join(o.dirs.host, TERMCORE_BIN));
    this.explicitBin = o.holderBin || env[brandEnv('PTY_HOLDER_BIN')] || undefined;
    this.explicitCoreBin = o.coreBin || env[brandEnv('TERMCORE_BIN')] || undefined;
  }

  /** Whether this node owns a daemon that runs. */
  get running(): boolean {
    return this.pid !== null;
  }
  get pid(): number | null {
    return this.ownership.kind === 'owner' && this.ownership.conn.err === null ? this.ownership.pid : null;
  }
  get ptyDir(): string {
    return join(this.o.dirs.run, 'pty');
  }
  get execDir(): string {
    return join(this.o.dirs.run, 'pty-exec');
  }
  get lockPath(): string {
    return join(this.o.dirs.run, 'termcore.lock');
  }
  get metaPath(): string {
    return join(this.o.dirs.run, 'termcore.meta');
  }
  get logPath(): string {
    return join(this.o.dirs.host, 'termcore.log');
  }
  get dbPath(): string {
    return this.o.dbPath ?? termcoreDbPath(this.o.dirs.base);
  }
  get expectedVersion(): string {
    return this.o.version ?? `internal-${VERSION}`;
  }

  /** The pty-holder this build carries; null without one. */
  embedded(): Promise<Carried | null> {
    this.carried ??= this.o.carry ? Promise.resolve(this.o.carry()) : carriedFile('pty-holder.gz');
    return this.carried;
  }

  /** The termcore daemon this build carries; null without one. */
  embeddedCore(): Promise<Carried | null> {
    this.carriedCore ??= this.o.carryCore ? Promise.resolve(this.o.carryCore()) : carriedFile('termcore.gz');
    return this.carriedCore;
  }

  /** The pty-holder to run: the explicit one, else the installed one,
   * brought to the carried build and hashed again (refused when it is not
   * that build); in a run from the sources, which carries none, the
   * installed one as it is; null without any. */
  async binary(): Promise<string | null> {
    if (this.explicitBin) {
      const st = await stat(this.explicitBin).catch(() => null);
      return st?.isFile() && (st.mode & 0o100) !== 0 ? this.explicitBin : null;
    }
    const carried = await this.embedded();
    if (!carried) return (await this.holder.digest()) ? this.holder.path : null;
    await this.holder.ensure(carried);
    if ((await this.holder.digest(true)) !== carried.digest)
      throw new Fail(HCCode.BadDigest, 409, `${this.holder.path} is not the pty-holder this build carries`);
    return this.holder.path;
  }

  /** The termcore executable to run, verified identically to `binary()`. */
  async coreBinary(): Promise<string | null> {
    if (this.explicitCoreBin) {
      const st = await stat(this.explicitCoreBin).catch(() => null);
      return st?.isFile() && (st.mode & 0o100) !== 0 ? this.explicitCoreBin : null;
    }
    const carried = await this.embeddedCore();
    if (!carried) return (await this.core.digest()) ? this.core.path : null;
    await this.core.ensure(carried);
    if ((await this.core.digest(true)) !== carried.digest)
      throw new Fail(HCCode.BadDigest, 409, `${this.core.path} is not the termcore this build carries`);
    return this.core.path;
  }

  /** Whether both pty-holder and termcore are available without installing anything the build lacks. */
  async available(): Promise<boolean> {
    const hasHolder = this.explicitBin
      ? (await this.binary()) !== null
      : (await this.embedded()) !== null || (await this.holder.digest()) !== '';
    if (!hasHolder) return false;
    return this.explicitCoreBin
      ? (await this.coreBinary()) !== null
      : (await this.embeddedCore()) !== null || (await this.core.digest()) !== '';
  }

  /** Whether pty-holders of this instance (terminal or orphan machine.exec)
   * are alive or left their sockets: a start adopts them, a stop ends them.
   * Only looks at the files: connecting would take a holder from the server
   * attached to it. */
  async hasHolders(): Promise<boolean> {
    for (const dir of [this.ptyDir, this.execDir]) {
      let names: string[];
      try {
        names = await readdir(dir);
      } catch {
        continue;
      }
      for (const n of names) {
        if (!n.endsWith('.sock')) continue;
        if ((await lstat(join(dir, n)).catch(() => null))?.isSocket()) return true;
      }
    }
    return false;
  }

  /** Reads `<run>/termcore.meta` written by a standalone Zig `termcore` daemon.
   * Verifies regular file owned by current UID via `O_NOFOLLOW` + `fstat` and bounded read. */
  readMeta(): TermcoreMeta | null {
    let fd: number | undefined;
    try {
      fd = openSync(this.metaPath, constants.O_RDONLY | constants.O_NOFOLLOW);
      const st = fstatSync(fd);
      if (!st.isFile() || st.size <= 0 || st.size > 4096) return null;
      if (process.getuid && st.uid !== process.getuid()) return null;
      const buf = Buffer.alloc(st.size);
      let off = 0;
      while (off < buf.length) {
        const n = readSync(fd, buf, off, buf.length - off, null);
        if (n <= 0) break;
        off += n;
      }
      const parsed = JSON.parse(buf.subarray(0, off).toString('utf8')) as Partial<TermcoreMeta>;
      if (
        typeof parsed.pid !== 'number' ||
        !Number.isSafeInteger(parsed.pid) ||
        parsed.pid <= 1 ||
        typeof parsed.version !== 'string' ||
        typeof parsed.digest !== 'string' ||
        typeof parsed.holder_digest !== 'string' ||
        typeof parsed.socket_ino !== 'string' ||
        (parsed.core_id !== undefined && typeof parsed.core_id !== 'string') ||
        (parsed.socket_dev !== undefined && typeof parsed.socket_dev !== 'string')
      ) {
        return null;
      }
      return {
        pid: parsed.pid,
        ...(parsed.core_id !== undefined ? { core_id: parsed.core_id } : {}),
        version: parsed.version,
        digest: parsed.digest,
        holder_digest: parsed.holder_digest,
        ...(parsed.socket_dev !== undefined ? { socket_dev: parsed.socket_dev } : {}),
        socket_ino: parsed.socket_ino,
      };
    } catch {
      return null;
    } finally {
      if (fd !== undefined) {
        try {
          closeSync(fd);
        } catch {
          // ignore
        }
      }
    }
  }

  private async expectedDigest(explicit: string | undefined, carried: Carried | null, exe: ExecutableFile): Promise<string> {
    if (explicit) return await fileSha256(explicit);
    if (carried) return carried.digest;
    return await exe.digest();
  }

  /** Classifies a running `adopted-internal` core on `hc.sock` across generations:
   * - `'match'`: a standalone daemon of this build's version and digests, reused as it is
   * - `'mismatch-standalone'`: a standalone daemon of another build, or one whose
   *   digests `termcore.meta` does not tell (safe to detach and replace)
   * - `'legacy-ts'`: an earlier release's core inside its node, which lets go by itself */
  async inspectRunning(
    state: Extract<CoreTakeoverState, { phase: 'adopted-internal' }>,
  ): Promise<'match' | 'mismatch-standalone' | 'legacy-ts'> {
    if (!state.standalone) return 'legacy-ts';
    const [sockDev = '', sockIno = ''] = state.socketId.split('/');
    const meta = this.readMeta();
    if (!meta || meta.pid !== state.pid || meta.socket_ino !== sockIno) return 'mismatch-standalone';
    if (meta.socket_dev !== undefined && meta.socket_dev !== sockDev) return 'mismatch-standalone';
    if (meta.core_id !== undefined && meta.core_id !== state.coreId) return 'mismatch-standalone';
    if (state.version !== this.expectedVersion || meta.version !== this.expectedVersion) return 'mismatch-standalone';
    const wantCore = await this.expectedDigest(this.explicitCoreBin, await this.embeddedCore(), this.core);
    if (wantCore && meta.digest !== wantCore) return 'mismatch-standalone';
    const wantHolder = await this.expectedDigest(this.explicitBin, await this.embedded(), this.holder);
    if (wantHolder && meta.holder_digest !== wantHolder) return 'mismatch-standalone';
    return 'match';
  }

  /** Ensures that a daemon of this build runs and that this node owns it;
   * what it did, undefined when one ran already. */
  async ensureRunning(state: CoreTakeoverState, forceRestart = false, signal?: AbortSignal): Promise<'start' | 'restart' | undefined> {
    switch (state.phase) {
      case 'adopted-internal': {
        if (!forceRestart && (await this.adopt(state, signal))) return undefined;
        signal?.throwIfAborted();
        if (!state.standalone) {
          // The earlier release's node lets go of its lock when it hands over.
          await this.start(signal);
          return 'start';
        }
        await this.detachVerified(state.pid, state.startToken, state.socketId, signal);
        signal?.throwIfAborted();
        await this.start(signal);
        return 'restart';
      }
      case 'absent':
        this.release();
        await this.start(signal);
        return 'start';
      default:
        throw new Fail(HCCode.StartFailed, 409, 'terminal core socket is occupied');
    }
  }

  /** Owns the daemon that runs when it is of this build; whether it does. */
  async adopt(state: CoreTakeoverState, signal?: AbortSignal): Promise<boolean> {
    if (state.phase !== 'adopted-internal' || (await this.inspectRunning(state)) !== 'match') return false;
    if (this.pid === state.pid) return true;
    this.release();
    try {
      await this.own(state.pid, state.startToken, signal);
      return true;
    } catch (e) {
      // It may be ending, for want of an owner.
      this.o.logger(`termcore: own pid ${state.pid}: ${(e as Error).message}`);
      return false;
    }
  }

  private async own(pid: number, token: string | null, signal?: AbortSignal): Promise<void> {
    const before = this.ownership;
    const timeout = AbortSignal.timeout(START_TIMEOUT_MS);
    const sig = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const stream = await dialUnix(this.o.socket, sig);
    let conn: Conn | undefined;
    try {
      const peer = peerCred(socketFd(stream));
      if (peer.pid !== pid || peer.uid !== process.getuid!()) throw new Error('another process serves the socket');
      ({ conn } = await Conn.dial(stream, sig));
      await conn.call('core.own', {}, { signal: sig });
      if (this.ownership !== before) throw new Error('given up meanwhile');
    } catch (e) {
      conn?.close();
      stream.destroy();
      throw e;
    }
    // Owning keeps the daemon running, not this process.
    stream.unref();
    const mine: Ownership = { kind: 'owner', pid, startToken: token, conn };
    this.ownership = mine;
    void conn.done().then(() => this.reown(mine));
  }

  /** Owns a daemon again that outlived the connection; one that is gone is
   * started by the next ensure. */
  private async reown(lost: Extract<Ownership, { kind: 'owner' }>): Promise<void> {
    while (this.ownership === lost && pidAlive(lost.pid) && startToken(lost.pid) === lost.startToken) {
      try {
        return await this.own(lost.pid, lost.startToken);
      } catch (e) {
        this.o.logger(`termcore: own pid ${lost.pid} again: ${(e as Error).message}`);
      }
      await new Promise<void>((r) => setTimeout(r, REOWN_MS).unref());
    }
  }

  /** Gives the daemon up to its other owners; without any it lets go of its
   * terminals after OWNER_GRACE_MS. */
  release(): void {
    const own = this.ownership;
    this.ownership = { kind: 'none' };
    if (own.kind === 'owner') own.conn.close();
  }

  /** Starts the standalone Zig `termcore` daemon on `hc.sock`, adopting live
   * `pty-holder`s (both C11 v1 and Zig v1). Acquires `<run>/termcore.lock`
   * and hands the open locked FD atomically to `termcore --lock-fd 3`. */
  async start(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if (this.running) return;
    makeRun(this.o.dirs.run);
    const lockFd = await this.acquireLock(signal);
    let closed = false;
    const closeLockFd = () => {
      if (closed) return;
      closed = true;
      closeSync(lockFd);
    };
    try {
      // Reject an occupied socket (live core or inconclusive occupant) before
      // touching pty-holder / termcore binaries or spawning anything.
      await prepareCoreSocket(this.o.socket);
      const holderBin = await this.binary();
      if (!holderBin) throw new Fail(HCCode.NotInstalled, 400, 'pty-holder is not installed');
      const coreBin = await this.coreBinary();
      if (!coreBin) throw new Fail(HCCode.NotInstalled, 400, 'termcore is not installed');

      const [coreDigest, holderDigest] = await Promise.all([
        this.expectedDigest(this.explicitCoreBin, await this.embeddedCore(), this.core),
        this.expectedDigest(this.explicitBin, await this.embedded(), this.holder),
      ]);

      const args = [
        '--detach',
        '--sock',
        this.o.socket,
        '--pty-dir',
        this.ptyDir,
        '--exec-dir',
        this.execDir,
        '--db',
        this.dbPath,
        '--holder-bin',
        holderBin,
        '--session',
        this.o.session,
        '--home',
        this.o.dirs.home,
        '--version',
        this.expectedVersion,
        '--digest',
        coreDigest,
        '--holder-digest',
        holderDigest,
        '--meta',
        this.metaPath,
        '--log',
        this.logPath,
        '--owner-grace-ms',
        String(OWNER_GRACE_MS),
        '--keep-env-prefix',
        ENV_PREFIX,
        '--lock-fd',
        '3',
        ...(this.o.daemonArgs ?? []),
      ];

      const ready = await this.spawnDetached(coreBin, args, lockFd, signal);
      // Hand off the flock atomically: close parent's fd WITHOUT calling flock(LOCK_UN),
      // so the detached termcore daemon keeps the open file description locked.
      closeLockFd();
      await this.own(ready.pid, startToken(ready.pid), signal);
    } catch (e) {
      // Never call flock(LOCK_UN): closing lockFd releases the flock automatically
      // if no detached grandchild kept it open, while preserving the lock if a
      // detached grandchild survived past an abort/timeout.
      closeLockFd();
      throw e;
    }
  }

  private spawnDetached(
    coreBin: string,
    args: readonly string[],
    lockFd: number,
    signal?: AbortSignal,
  ): Promise<{ pid: number; core_id: string; socket_ino: string }> {
    return new Promise((resolve, reject) => {
      const child = spawn(coreBin, [...args], {
        stdio: ['ignore', 'pipe', 'pipe', lockFd],
        env: { ...(this.o.env ?? process.env), HOME: this.o.dirs.home },
      });
      let stdout = '';
      let stderr = '';
      let settled = false;
      const done = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        fn();
      };
      const onAbort = () => {
        try {
          child.kill('SIGKILL');
        } catch {
          // already exited
        }
        done(() => reject(signal?.reason instanceof Error ? signal.reason : new Error('termcore startup aborted')));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      const timer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // already exited
        }
        done(() => reject(new Fail(HCCode.StartFailed, 500, `termcore startup timed out after ${START_TIMEOUT_MS}ms`)));
      }, START_TIMEOUT_MS);
      timer.unref?.();

      child.stdout?.on('data', (d: Buffer) => {
        if (stdout.length < 8192) stdout += d.toString('utf8');
      });
      child.stderr?.on('data', (d: Buffer) => {
        if (stderr.length < 8192) stderr += d.toString('utf8');
      });
      child.once('error', (err) => {
        const sys = classifySystemError(err);
        done(() => reject(new Fail(sys?.code ?? HCCode.StartFailed, 500, `termcore: failed to spawn ${coreBin}: ${err.message}`)));
      });
      child.once('close', (code) => {
        const trimmed = stdout.trim();
        type StartupReply = {
          ok?: boolean;
          pid?: number;
          core_id?: string;
          socket_ino?: string;
          errno?: string;
          error?: string;
          stage?: string;
        };
        let parsed: StartupReply | null = null;
        if (trimmed.startsWith('{')) {
          try {
            parsed = JSON.parse(trimmed) as StartupReply;
          } catch {
            // handled below
          }
        }
        if (code === 0 && parsed?.ok === true && typeof parsed.pid === 'number' && parsed.pid > 1) {
          done(() =>
            resolve({
              pid: parsed!.pid!,
              core_id: typeof parsed!.core_id === 'string' ? parsed!.core_id : '',
              socket_ino: typeof parsed!.socket_ino === 'string' ? parsed!.socket_ino : '',
            }),
          );
          return;
        }
        if (parsed?.ok === false) {
          const errCode = parsed.errno === 'ENOSPC' ? 'no_space' : parsed.errno === 'EADDRINUSE' ? HCCode.StartFailed : HCCode.StartFailed;
          const status = parsed.errno === 'EADDRINUSE' ? 409 : 500;
          const detail = parsed.stage ? `termcore (${parsed.stage}): ${parsed.error ?? 'failed'}` : `termcore: ${parsed.error ?? 'failed'}`;
          done(() => reject(new Fail(errCode, status, detail)));
          return;
        }
        const detail = stderr.trim() || trimmed || `exit ${code ?? 'signal'}`;
        done(() => reject(new Fail(HCCode.StartFailed, 500, `termcore: startup failed (${detail})`)));
      });
    });
  }

  /** Restarts the standalone termcore daemon; terminals keep running and are adopted again. */
  async restart(signal?: AbortSignal): Promise<void> {
    await this.detach(signal);
    signal?.throwIfAborted();
    await this.start(signal);
  }

  /** Stops the standalone termcore daemon and ends every terminal; throws
   * when a terminal outlives it. */
  async stop(signal?: AbortSignal, initialState?: CoreTakeoverState): Promise<void> {
    this.release();
    const state = initialState ?? (await probeCoreTakeover(this.o.socket, { signal }));
    switch (state.phase) {
      case 'absent':
        break;
      case 'adopted-internal':
        if (state.standalone) await this.stopDaemon(state.pid, signal);
        // The earlier release's node has no core.stop, and may go on draining
        // its hub sessions once it let go of the socket and the lock.
        await waitDaemonExit(
          state.pid,
          state.startToken,
          this.o.socket,
          state.socketId,
          signal,
          state.standalone ? undefined : this.lockPath,
        );
        break;
      default:
        throw new Fail(HCCode.StopFailed, 409, 'terminal core socket is occupied');
    }
    if (!(await this.hasHolders())) return;
    const coreBin = await this.coreBinary();
    if (!coreBin) throw new Fail(HCCode.NotInstalled, 400, 'termcore is not installed');
    // Under the lock: no core may start and adopt the terminals meanwhile.
    const lockFd = await this.acquireLock(signal);
    try {
      await prepareCoreSocket(this.o.socket);
      await this.runStopAll(coreBin, signal);
    } finally {
      closeSync(lockFd);
    }
  }

  private async stopDaemon(pid: number, signal?: AbortSignal): Promise<void> {
    let stream: Socket;
    try {
      stream = await dialUnix(this.o.socket, signal);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ECONNREFUSED') return;
      throw e;
    }
    try {
      if (peerCred(socketFd(stream)).pid !== pid) throw new Fail(HCCode.StopFailed, 409, 'another process serves the terminal core socket');
      const { conn } = await Conn.dial(stream, signal);
      try {
        await conn.call('core.stop', {}, { signal });
      } finally {
        conn.close();
      }
    } finally {
      stream.destroy();
    }
  }

  private runStopAll(coreBin: string, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      const child = spawn(coreBin, ['--stop-all', '--pty-dir', this.ptyDir, '--exec-dir', this.execDir], {
        stdio: ['ignore', 'ignore', 'pipe'],
        env: { ...(this.o.env ?? process.env), HOME: this.o.dirs.home },
      });
      let stderr = '';
      let settled = false;
      const done = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        fn();
      };
      const onAbort = () => {
        try {
          child.kill('SIGKILL');
        } catch {
          // exited
        }
        done(() => reject(signal?.reason instanceof Error ? signal.reason : new Error('termcore --stop-all aborted')));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      const timer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // exited
        }
        done(() => reject(new Fail(HCCode.StopFailed, 500, 'termcore --stop-all timed out')));
      }, STOP_WAIT_MS);
      timer.unref?.();
      child.stderr?.on('data', (d: Buffer) => {
        if (stderr.length < 4096) stderr += d.toString('utf8');
      });
      child.once('error', (err) => done(() => reject(new Fail(HCCode.StopFailed, 500, `termcore --stop-all failed: ${err.message}`))));
      child.once('close', (code) => {
        if (code === 0) done(resolve);
        else done(() => reject(new Fail(HCCode.StopFailed, 500, `termcore --stop-all exited ${code}: ${stderr.trim()}`)));
      });
    });
  }

  /** Lets go of the standalone termcore daemon without ending its terminals
   * (clean `SIGTERM`, closing `hc.sock` and releasing `termcore.lock`, leaving
   * every `pty-holder` alive for the successor core to adopt). */
  async detach(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return;
    const own = this.ownership;
    const state = await probeCoreTakeover(this.o.socket, { signal }).catch(() => null);
    this.release();
    if (signal?.aborted) return;
    if (state?.phase === 'adopted-internal' && state.standalone) {
      await this.detachVerified(state.pid, state.startToken, state.socketId, signal);
      return;
    }
    // Without hc.sock proof, signal the owned PID only when its startToken still matches.
    if (own.kind === 'owner' && own.startToken !== null && startToken(own.pid) === own.startToken) {
      await this.detachVerified(own.pid, own.startToken, null, signal);
    }
  }

  private async detachVerified(pid: number, token: string | null, socketId: string | null, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return;
    if (this.ownership.kind === 'owner' && this.ownership.pid === pid) this.release();
    if (token !== null) {
      const cur = startToken(pid);
      if (cur !== token) {
        // Either PID was recycled (cur !== null) or process exited / token unreadable: never blind-signal.
        return;
      }
    }
    if (signal?.aborted) return;
    try {
      process.kill(pid, 'SIGTERM');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ESRCH') return;
      throw e;
    }
    await waitDaemonExit(pid, token, this.o.socket, socketId, signal);
  }

  async facts(): Promise<{ digest?: string; embedded?: string }> {
    const carried = await this.embedded();
    const digest = await this.holder.digest();
    return { ...(digest ? { digest } : {}), ...(carried ? { embedded: carried.digest } : {}) };
  }

  private async acquireLock(signal?: AbortSignal): Promise<number> {
    const fd = openSync(this.lockPath, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
    const until = Date.now() + (this.o.lockWaitMs ?? LOCK_WAIT_MS);
    try {
      while (!tryLock(fd)) {
        signal?.throwIfAborted();
        if (Date.now() > until) throw new Fail(HCCode.StartFailed, 409, 'another node of this instance still runs its terminal core');
        await waitMs(100, signal);
      }
    } catch (e) {
      closeSync(fd);
      throw e;
    }
    return fd;
  }
}
