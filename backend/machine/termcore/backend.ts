// The node's own terminal core (docs/features/21-terminal-core.md): the
// hc protocol server of server.ts over one detached pty-holder per terminal.
// The pty-holder is the one this build carries (pty-holder.gz,
// backend/scripts/build.ts), installed at <hostDir>/pty-holder, a fixed
// path per host, by its digest before each start; a rename keeps the
// running holders on the file they started from. <run>/termcore.lock (flock)
// keeps one server per instance and host: a node that hands over to a newer
// one detaches first, and the newer one waits for the lock.
import { closeSync, constants, openSync } from 'node:fs';
import { lstat, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { env as brandEnv } from '#shared/lib/brand.ts';
import { Fail } from '#shared/lib/fail.ts';
import type { Logger } from '#shared/lib/log.ts';
import { makeRun, type Dirs } from '#shared/host/hostdirs.ts';
import { HCCode } from '#shared/proto/agentproto/index.ts';
import { decideCoreStart, probeCoreTakeover } from '../coretakeover.ts';
import { carriedFile, ExecutableFile, type Carried } from '../exefile.ts';
import { tryLock, unlock } from '../sys/fs.ts';
import { removeExitRecords, stopHolderAt } from './holder.ts';
import { InternalCoreServer } from './server.ts';

export const PTY_HOLDER_BIN = 'pty-holder';
/** How long a start waits for another server of the instance to let go. */
const LOCK_WAIT_MS = 15_000;
/** A machine.exec's pty-holder socket older than this is a leftover (an
 * exec runs a minute at most). */
const STALE_EXEC_MS = 10 * 60_000;

export interface InternalCoreOptions {
  dirs: Dirs;
  session: string;
  socket: string;
  logger: Logger;
  /** Gives the pty-holder this build carries (tests give another). */
  carry?: () => Carried | null;
  /** A pty-holder to run instead of the installed one (tests, runs from
   * the sources): <ENV_PREFIX>PTY_HOLDER_BIN. */
  holderBin?: string;
  env?: NodeJS.ProcessEnv;
}

export class InternalCore {
  readonly holder: ExecutableFile;
  private readonly o: InternalCoreOptions;
  private readonly explicitBin?: string;
  private server: InternalCoreServer | null = null;
  private lockFd: number | null = null;
  private carried: Promise<Carried | null> | undefined;

  constructor(o: InternalCoreOptions) {
    this.o = o;
    this.holder = new ExecutableFile(join(o.dirs.host, PTY_HOLDER_BIN));
    this.explicitBin = o.holderBin || (o.env ?? process.env)[brandEnv('PTY_HOLDER_BIN')] || undefined;
  }

  get running(): boolean {
    return this.server?.running === true;
  }
  get ptyDir(): string {
    return join(this.o.dirs.run, 'pty');
  }
  get lockPath(): string {
    return join(this.o.dirs.run, 'termcore.lock');
  }

  /** The pty-holder this build carries; null without one. */
  embedded(): Promise<Carried | null> {
    this.carried ??= this.o.carry ? Promise.resolve(this.o.carry()) : carriedFile('pty-holder.gz');
    return this.carried;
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

  /** Whether it can start without installing anything the build lacks. */
  async available(): Promise<boolean> {
    if (this.explicitBin) return (await this.binary()) !== null;
    return (await this.embedded()) !== null || (await this.holder.digest()) !== '';
  }

  /** Whether pty-holders of this instance are alive or left their sockets:
   * a start adopts them. Only looks at the files: connecting would take a
   * holder from the server attached to it. */
  async hasHolders(): Promise<boolean> {
    let names: string[];
    try {
      names = await readdir(this.ptyDir);
    } catch {
      return false;
    }
    for (const n of names) {
      if (!n.endsWith('.sock')) continue;
      if ((await lstat(join(this.ptyDir, n)).catch(() => null))?.isSocket()) return true;
    }
    return false;
  }

  /** Starts the server on hc.sock, adopting the live pty-holders
   * (idempotent while it runs). */
  async start(): Promise<void> {
    if (this.running) return;
    // The run directory is the user's alone (a node checked it; a command
    // line's stop may not have), then the lock: the pty-holder is replaced
    // only by the node that will run it, never under another's terminals.
    makeRun(this.o.dirs.run);
    await this.lock();
    try {
      // Never start a parallel internal core (or touch pty-holder / hc.sock)
      // while a legacy herdr-core or inconclusive owner occupies hc.sock.
      const takeover = await probeCoreTakeover(this.o.socket, {
        hostedHere: false,
        hasHolders: false,
        timeoutMs: 1000,
      });
      const decision = decideCoreStart(takeover, 'internal', {
        internalEmbedded: true,
        internalAvailable: true,
        allowAdopt: false,
      });
      if (decision.action !== 'start') {
        const reason = decision.action === 'refuse-occupied' ? decision.reason : decision.kind;
        throw new Fail(HCCode.StartFailed, 409, `terminal core socket is occupied (${reason})`);
      }
      const bin = await this.binary();
      if (!bin) throw new Fail(HCCode.NotInstalled, 400, 'pty-holder is not installed');
      await this.pruneExec();
      const server = new InternalCoreServer({
        dirs: this.o.dirs,
        session: this.o.session,
        ptyHolderBin: bin,
        socketPath: this.o.socket,
        logger: this.o.logger,
      });
      await server.start();
      this.server = server;
    } catch (e) {
      this.release();
      throw e;
    }
  }

  /** Ends machine.exec pty-holders older than STALE_EXEC_MS and removes
   * their sockets. */
  private async pruneExec(): Promise<void> {
    const dir = join(this.o.dirs.run, 'pty-exec');
    let names: string[];
    try {
      names = await readdir(dir);
    } catch {
      return;
    }
    for (const n of names) {
      const p = join(dir, n);
      const st = await lstat(p, { bigint: true }).catch(() => null);
      if (!st?.isSocket() || Date.now() - Number(st.mtimeMs) <= STALE_EXEC_MS) continue;
      // Its holder, if one still runs (the node ended during the exec),
      // ends with its program before the socket goes.
      await stopHolderAt(p, undefined, { observed: st });
    }
    // The exits of execs a node did not see to the end.
    await removeExitRecords(dir, STALE_EXEC_MS);
  }

  /** Restarts the server; the terminals keep running and are adopted again. */
  async restart(): Promise<void> {
    await this.detach();
    await this.start();
  }

  /** Stops the server and ends every terminal. */
  async stop(): Promise<void> {
    const s = this.server;
    this.server = null;
    try {
      await s?.stop({ killTerminals: true });
    } finally {
      this.release();
    }
  }

  /** Lets go of the terminals without ending them (the node ends or hands
   * over): a server that starts next adopts them. */
  async detach(): Promise<void> {
    const s = this.server;
    this.server = null;
    try {
      await s?.stop({ killTerminals: false });
    } finally {
      this.release();
    }
  }

  async facts(): Promise<{ digest?: string; embedded?: string }> {
    const carried = await this.embedded();
    const digest = await this.holder.digest();
    return { ...(digest ? { digest } : {}), ...(carried ? { embedded: carried.digest } : {}) };
  }

  private async lock(): Promise<void> {
    if (this.lockFd !== null) return;
    const fd = openSync(this.lockPath, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
    const until = Date.now() + LOCK_WAIT_MS;
    try {
      while (!tryLock(fd)) {
        if (Date.now() > until) throw new Fail(HCCode.StartFailed, 409, 'another node of this instance still runs its terminal core');
        await new Promise((r) => setTimeout(r, 100));
      }
    } catch (e) {
      closeSync(fd);
      throw e;
    }
    this.lockFd = fd;
  }

  private release(): void {
    const fd = this.lockFd;
    if (fd === null) return;
    this.lockFd = null;
    try {
      unlock(fd);
    } finally {
      closeSync(fd);
    }
  }
}
