// An executable the node keeps at a fixed path of its own (herdr-core,
// veldr-holder, termcore): its SHA-256, read again only when the file
// changed, and installs that write a gzip-compressed copy beside it, check
// its digest and rename it into place. A rename replaces only the directory
// entry: processes started from the old file keep running from it (a
// running core, its veldr-holders).
import { createHash, randomUUID } from 'node:crypto';
import { constants, createWriteStream } from 'node:fs';
import { chmod, lstat, mkdir, open, readdir, rename, rm, stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';
import { Fail } from '#shared/lib/fail.ts';
import { classifySystemError } from '#shared/lib/syserr.ts';
import { embeddedDigest, isStandaloneProcess, type EmbeddedAddonFile } from '#shared/native/index.ts';

/** Bounds an executable (releases are about 8 MB). */
export const MAX_BINARY = 64 << 20;
/** Installs that did not finish are removed after this long. */
const STAGING_RETENTION_MS = 60 * 60_000;

/** Whether d is a SHA-256 in lowercase hex. */
export const validDigest = (d: string | undefined): d is string => !!d && /^[0-9a-f]{64}$/.test(d);

/** A gzip-compressed executable (or lazy reader for one) and the SHA-256 of
 * what it unpacks to. */
export interface Carried {
  gz: Buffer | (() => Promise<Buffer>);
  digest: string;
}

type GzChunk = Buffer | (() => Promise<Buffer>);

async function* resolveGzChunks(chunks: AsyncIterable<Buffer> | Iterable<GzChunk>): AsyncGenerator<Buffer> {
  for await (const chunk of chunks) {
    yield typeof chunk === 'function' ? await chunk() : chunk;
  }
}

export class ExecutableFile {
  readonly path: string;
  private hashed: { dev: number; ino: number; size: number; ctimeMs: number; mtimeMs: number; digest: string } | null = null;

  constructor(path: string) {
    this.path = path;
  }

  /** The SHA-256 of the file when it is an executable regular file (not a
   * link), "" otherwise. A fresh check reads it again even when its
   * metadata matches. */
  async digest(fresh = false): Promise<string> {
    const st = await lstat(this.path).catch(() => null);
    if (!st?.isFile() || (st.mode & 0o100) === 0 || st.size > MAX_BINARY) return '';
    const same = (f: { dev: number; ino: number; size: number; ctimeMs: number; mtimeMs: number }) =>
      f.dev === st.dev && f.ino === st.ino && f.size === st.size && f.ctimeMs === st.ctimeMs && f.mtimeMs === st.mtimeMs;
    const h = this.hashed;
    if (!fresh && h && same(h)) return h.digest;
    const f = await open(this.path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW).catch(() => null);
    if (!f) return '';
    try {
      if (!same(await f.stat())) return '';
      const hash = createHash('sha256');
      const buf = Buffer.allocUnsafe(1 << 20);
      let total = 0;
      for (let n; (n = (await f.read(buf, 0, buf.length, null)).bytesRead) > 0;) {
        total += n;
        if (total > MAX_BINARY) return '';
        hash.update(buf.subarray(0, n));
      }
      if (!same(await lstat(this.path))) return '';
      this.hashed = { dev: st.dev, ino: st.ino, size: st.size, ctimeMs: st.ctimeMs, mtimeMs: st.mtimeMs, digest: hash.digest('hex') };
      return this.hashed.digest;
    } catch {
      return '';
    } finally {
      await f.close().catch(() => {});
    }
  }

  /** Writes the gzip-compressed executable of chunks beside the file (mode
   * 0700), checks it unpacks to digest and renames it into place; nothing
   * is written when the file already has that digest. */
  async installGz(digest: string, chunks: AsyncIterable<Buffer> | Iterable<GzChunk>): Promise<void> {
    if (!validDigest(digest)) throw new Fail('bad_digest', 400, 'bad digest');
    if ((await this.digest()) === digest) {
      for await (const _ of chunks) {
        // drained
      }
      return;
    }
    const dir = dirname(this.path);
    try {
      await mkdir(dir, { recursive: true, mode: 0o700 });
    } catch (e) {
      const sys = classifySystemError(e);
      if (sys) throw new Fail(sys.code, sys.httpStatus, sys.rawMessage, { detail: sys.rawMessage });
      throw e;
    }
    const prefix = `.${basename(this.path)}.fetch-`;
    try {
      for (const e of await readdir(dir)) {
        if (!e.startsWith(prefix) && !(basename(this.path) === 'herdr-core' && e.startsWith('.fetch-'))) continue;
        const p = join(dir, e);
        if (Date.now() - (await stat(p)).mtimeMs > STAGING_RETENTION_MS) await rm(p, { force: true });
      }
    } catch {
      // nothing to prune
    }
    const tmp = join(dir, `${prefix}${process.pid}-${randomUUID()}`);
    try {
      const hash = createHash('sha256');
      let n = 0;
      const check = new Transform({
        transform(b: Buffer, _encoding, cb) {
          n += b.length;
          if (n > MAX_BINARY) return cb(new Error('executable too large'));
          hash.update(b);
          cb(null, b);
        },
      });
      await pipeline(Readable.from(resolveGzChunks(chunks)), createGunzip(), check, createWriteStream(tmp, { flags: 'wx', mode: 0o700 }));
      await chmod(tmp, 0o700);
      const got = hash.digest('hex');
      if (got !== digest) throw new Error(`sha256 ${got} does not match expected ${digest}`);
      await rename(tmp, this.path);
    } catch (e) {
      if (e instanceof Fail) throw e;
      const sys = classifySystemError(e);
      if (sys) throw new Fail(sys.code, sys.httpStatus, sys.rawMessage, { detail: sys.rawMessage });
      throw e;
    } finally {
      await rm(tmp, { force: true });
    }
  }

  /** Installs carried unless the file already is it. Returns true when the
   * file was installed or replaced, false when the existing file already
   * matched `carried.digest`. */
  async ensure(carried: Carried): Promise<boolean> {
    if ((await this.digest()) === carried.digest) return false;
    await this.installGz(carried.digest, [carried.gz]);
    return true;
  }
}

/** A file this executable carries beside its payload (backend/scripts/build.ts),
 * gzip-compressed, and the SHA-256 of what it unpacks to: null in a run
 * from the sources or a build without it. */
export async function carriedFile(
  name: string,
  opts?: { readonly standalone?: boolean; readonly embeddedFiles?: readonly EmbeddedAddonFile[] },
): Promise<Carried | null> {
  if (!isStandaloneProcess(opts?.standalone)) return null;
  const files = opts?.embeddedFiles ?? (typeof Bun !== 'undefined' ? (Bun.embeddedFiles as readonly EmbeddedAddonFile[]) : undefined);
  if (!Array.isArray(files)) return null;
  const f = files.find((b) => b?.name === name);
  if (!f) return null;
  const knownDigest = await embeddedDigest(name, opts);
  if (knownDigest && validDigest(knownDigest)) {
    let cachedGz: Promise<Buffer> | undefined;
    return {
      digest: knownDigest,
      gz: () =>
        (cachedGz ??= Promise.resolve(f.arrayBuffer()).then((ab) => {
          const gz = Buffer.from(ab);
          if (!gz.length) throw new Error(`embedded ${name} is empty`);
          return gz;
        })),
    };
  }
  const gz = Buffer.from(await f.arrayBuffer());
  if (!gz.length) return null;
  const hash = createHash('sha256');
  let n = 0;
  await pipeline(Readable.from([gz]), createGunzip(), async (chunks) => {
    for await (const chunk of chunks) {
      n += chunk.length;
      if (n > MAX_BINARY) throw new Error('executable too large');
      hash.update(chunk);
    }
  });
  return { gz, digest: hash.digest('hex') };
}

/** Puts a helper this build carries as name (e.g. gui-helper.gz) at path,
 * checked by its SHA-256, unless it is there, and hashes the file again after
 * installation: its path once it is the carried helper; null for a build that
 * carries none (a run from the sources); an error otherwise. A helper that
 * runs keeps the file it started from. */
export async function installCarried(name: string, path: string, carried?: Carried | null): Promise<string | null> {
  const c = carried === undefined ? await carriedFile(name) : carried;
  if (!c) return null;
  const f = new ExecutableFile(path);
  const installed = await f.ensure(c);
  if (installed && (await f.digest(true)) !== c.digest) throw new Error(`${path} is not the helper this build carries`);
  return path;
}
