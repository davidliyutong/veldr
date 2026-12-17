// TEMPORARY herdr-core compatibility (AGENTS.md Rule 7,
// docs/features/21-terminal-core.md#removing-herdr-core).
// herdr-core, the external terminal core, is kept beside the node's own as a
// fallback until a future release removes this file: an executable the hub
// uploads or the machine build carries (the release backend/scripts/hcdist.ts
// pins), one core per instance in a session of its own, which outlives the
// node until the stop action or an explicit offline transition. When this
// fallback is removed, a herdr-core still answering on hc.sock is only adopted
// and stopped with its own `server stop` as long as its executable is there.
import { join } from 'node:path';
import { execa } from 'execa';
import { Fail } from '#shared/lib/fail.ts';
import type { Dirs } from '#shared/host/hostdirs.ts';
import { ChunkReader, HCCode } from '#shared/proto/agentproto/index.ts';
import type { Reader } from '#shared/lib/streamio.ts';
import { cleanEnv } from './env.ts';
import { carriedFile, ExecutableFile, type Carried } from './exefile.ts';
import { chmod } from 'node:fs/promises';

const BIN = 'herdr-core';
/** How long a herdr-core command may run. */
const RUN_MS = 45_000;

export class HerdrCore {
  private readonly dirs: Dirs;
  readonly session: string;
  readonly socket: string;
  readonly exe: ExecutableFile;
  private readonly carry?: () => Carried | null;
  private carried: Promise<Carried | null> | undefined;

  constructor(o: { dirs: Dirs; session: string; socket: string; carry?: () => Carried | null }) {
    this.dirs = o.dirs;
    this.session = o.session;
    this.socket = o.socket;
    this.carry = o.carry;
    this.exe = new ExecutableFile(join(this.dir, BIN));
  }

  /** The executable's directory, per host: one replaced on a shared home
   * would end another host's core, or be of another architecture. */
  get dir(): string {
    return join(this.dirs.host, 'hc');
  }
  get bin(): string {
    return this.exe.path;
  }

  /** The herdr-core this build carries (herdr-core.gz); null without one. */
  embedded(): Promise<Carried | null> {
    this.carried ??= this.carry ? Promise.resolve(this.carry()) : carriedFile('herdr-core.gz');
    return this.carried;
  }

  digest(fresh = false): Promise<string> {
    return this.exe.digest(fresh);
  }

  /** Whether it can start: installed or carried. */
  async available(): Promise<boolean> {
    return (await this.digest()) !== '' || (await this.embedded()) !== null;
  }

  /** The environment of a herdr-core command: the agent's, selecting the
   * instance's session and socket. */
  env(): Record<string, string> {
    return { ...cleanEnv(), HC_SESSION: this.session, HC_SOCKET: this.socket };
  }

  /** Installs the gzip-compressed executable read from r's chunks
   * (ChunkWriter), checked by digest. */
  install(digest: string, r: Reader): Promise<void> {
    return this.exe.installGz(digest, new ChunkReader(r));
  }

  /** Installs the herdr-core this build carries, when it is digest. */
  async installEmbedded(digest: string): Promise<void> {
    const e = await this.embedded();
    if (!e) throw new Fail(HCCode.NotInstalled, 400, 'this build carries no herdr-core');
    if (e.digest !== digest) throw new Fail(HCCode.BadDigest, 400, `this build carries herdr-core ${e.digest}, not ${digest}`);
    return this.exe.installGz(digest, [e.gz]);
  }

  /** Runs the installed herdr-core with args for the instance's session. */
  async run(args: string[], signal?: AbortSignal): Promise<void> {
    const r = await execa(this.bin, args, {
      env: this.env(),
      extendEnv: false,
      cwd: this.dirs.home,
      all: true,
      reject: false,
      timeout: RUN_MS,
      cancelSignal: signal,
      forceKillAfterDelay: 5000,
      stdin: 'ignore',
    });
    if (r.exitCode !== 0 || r.failed) {
      const out = (r.all ?? '').toString().trim();
      throw new Error(`${r.shortMessage}: ${out.length > 2000 ? out.slice(0, 2000) + '…' : out}`);
    }
  }

  /** herdr-core relies on the socket's directory for privacy (the run
   * directory is 0700); the socket itself is made private as well. */
  async privateSocket(): Promise<void> {
    try {
      await chmod(this.socket, 0o600);
    } catch {
      // not there
    }
  }

  /** Ends the session's programs (`server stop`). */
  async stop(signal?: AbortSignal): Promise<void> {
    if ((await this.digest()) === '') throw new Fail(HCCode.NotInstalled, 400, 'herdr-core is not installed');
    await this.run(['server', 'stop', '--json'], signal);
  }

  /** What the status reports of herdr-core. */
  async facts(): Promise<{ digest?: string; embedded?: string }> {
    const carried = await this.embedded();
    const digest = await this.digest();
    return { ...(digest ? { digest } : {}), ...(carried ? { embedded: carried.digest } : {}) };
  }
}
