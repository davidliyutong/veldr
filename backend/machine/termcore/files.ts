// Temporary herdr-core compatibility. An offline migration verifies the
// destination binaries before it stops the legacy daemon. Online ownership
// belongs to the native terminal service.
import { lstatSync, type Stats } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { env as brandEnv, HOLDER_BIN } from '#shared/lib/brand.ts';
import { Fail } from '#shared/lib/fail.ts';
import type { Dirs } from '#shared/host/hostdirs.ts';
import { HCCode } from '#shared/proto/agentproto/index.ts';
import { carriedFile, ExecutableFile, type Carried } from '../exefile.ts';

interface Options {
  dirs: Dirs;
  carry?: () => Carried | null;
  carryCore?: () => Carried | null;
  holderBin?: string;
  coreBin?: string;
  env?: NodeJS.ProcessEnv;
}

const MAX_EXPLICIT_BINARY = 256 << 20;

function validExplicitBinary(path: string): boolean {
  let st: Stats;
  try {
    st = lstatSync(path);
  } catch {
    return false;
  }
  return st.isFile() && (st.mode & 0o100) !== 0 && st.size > 0 && st.size <= MAX_EXPLICIT_BINARY;
}

export class TermcoreFiles {
  readonly holder: ExecutableFile;
  readonly core: ExecutableFile;
  private readonly o: Options;
  private readonly explicitBin?: string;
  private readonly explicitCoreBin?: string;
  private carried: Promise<Carried | null> | undefined;
  private carriedCore: Promise<Carried | null> | undefined;

  constructor(o: Options) {
    this.o = o;
    const env = o.env ?? process.env;
    this.holder = new ExecutableFile(join(o.dirs.host, HOLDER_BIN));
    this.core = new ExecutableFile(join(o.dirs.host, 'termcore'));
    this.explicitBin = o.holderBin || env[brandEnv('HOLDER_BIN')] || undefined;
    this.explicitCoreBin = o.coreBin || env[brandEnv('TERMCORE_BIN')] || undefined;
  }

  get ptyDir(): string {
    return join(this.o.dirs.run, 'pty');
  }
  get execDir(): string {
    return join(this.o.dirs.run, 'pty-exec');
  }
  get logPath(): string {
    return join(this.o.dirs.host, 'termcore.log');
  }
  /** The veldr-holder this build carries; null without one. */
  embedded(): Promise<Carried | null> {
    this.carried ??= this.o.carry ? Promise.resolve(this.o.carry()) : carriedFile(HOLDER_BIN + '.gz');
    return this.carried;
  }

  /** The termcore daemon this build carries; null without one. */
  embeddedCore(): Promise<Carried | null> {
    this.carriedCore ??= this.o.carryCore ? Promise.resolve(this.o.carryCore()) : carriedFile('termcore.gz');
    return this.carriedCore;
  }

  /** Diagnostics must never install a different build over a live core. */
  get holderPath(): string {
    return this.explicitBin ?? this.holder.path;
  }

  /** The veldr-holder to run: the explicit one, else the installed one,
   * brought to the carried build and hashed again (refused when it is not
   * that build); in a run from the sources, which carries none, the
   * installed one as it is; null without any. */
  async binary(): Promise<string | null> {
    if (this.explicitBin) {
      return validExplicitBinary(this.explicitBin) ? this.explicitBin : null;
    }
    const carried = await this.embedded();
    if (!carried) return (await this.holder.digest()) ? this.holder.path : null;
    await this.holder.ensure(carried);
    if ((await this.holder.digest(true)) !== carried.digest)
      throw new Fail(HCCode.BadDigest, 409, `${this.holder.path} is not the ${HOLDER_BIN} this build carries`);
    return this.holder.path;
  }

  /** The termcore executable to run, verified identically to `binary()`. */
  async coreBinary(): Promise<string | null> {
    if (this.explicitCoreBin) {
      return validExplicitBinary(this.explicitCoreBin) ? this.explicitCoreBin : null;
    }
    const carried = await this.embeddedCore();
    if (!carried) return (await this.core.digest()) ? this.core.path : null;
    await this.core.ensure(carried);
    if ((await this.core.digest(true)) !== carried.digest)
      throw new Fail(HCCode.BadDigest, 409, `${this.core.path} is not the termcore this build carries`);
    return this.core.path;
  }

  /** Whether both veldr-holder and termcore are available without installing anything the build lacks. */
  async available(): Promise<boolean> {
    const hasHolder = this.explicitBin
      ? (await this.binary()) !== null
      : (await this.embedded()) !== null || (await this.holder.digest()) !== '';
    if (!hasHolder) return false;
    return this.explicitCoreBin
      ? (await this.coreBinary()) !== null
      : (await this.embeddedCore()) !== null || (await this.core.digest()) !== '';
  }

  /** Whether veldr-holders of this instance (terminal or orphan machine.exec)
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

  async facts(): Promise<{ digest?: string; embedded?: string }> {
    const carried = await this.embedded();
    const digest = await this.holder.digest();
    return { ...(digest ? { digest } : {}), ...(carried ? { embedded: carried.digest } : {}) };
  }
}
