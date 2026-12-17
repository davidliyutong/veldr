// What a feature fetches onto a machine (code-server's releases, the chat
// host's Agent SDK): a file the hub uploads or the machine downloads
// lands beside the feature's directory of versions (root), hashed as it is
// written, and a tarball is unpacked only once the feature checked it
// against the digest it trusts. Versions unused for long go, and what an
// interrupted install left goes sooner.
//
// Nothing here holds the node's thread: files are written and read with
// fs/promises in chunks, a tarball is gunzipped by zlib's stream (its work
// in the runtime's pool) and unpacked by node-tar, which parses the headers
// on the thread a block at a time and writes with asynchronous calls; curl
// and wget are processes of their own, run with the user's configuration
// files ignored (curl -q; wget with an empty WGETRC and, GNU wget's,
// --no-config).
//
// Unpacking refuses the whole archive on an absolute path, a ".." in a path,
// a link (symbolic or hard) whose target leaves the directory, or an entry
// that is not a directory, a regular file or a link; node-tar's strict mode
// refuses besides what it would otherwise skip or rewrite (an entry through
// a link, a path too deep). Modes keep the owner's bits and the read and
// execute bits of others (no setuid, setgid, sticky or write bits for
// others), and files belong to the user.
import { createHash, randomBytes, type BinaryToTextEncoding } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, open, readdir, rm } from 'node:fs/promises';
import { posix } from 'node:path';
import { entryMode, refusal, unpackTarGzSafe } from '#shared/artifacts/downloader.ts';
import { Fail } from '#shared/lib/fail.ts';
import type { Logger } from '#shared/lib/log.ts';
import { subprocessProxyEnv } from '#shared/lib/proxy.ts';
import { downloadURLRefusal, redactURLs, shownURL } from '#shared/lib/urls.ts';
import { lastN, lookPath, run, runError } from './programs.ts';

/** Where a feature keeps its versions: what is fetched or unpacked is
 * staged beside them. */
export interface ArtifactRoot {
  readonly root: string;
}

/** A staged file's or directory's name beside the versions. */
export const STAGED = /^\.(upload|download|install|old)-/;

/** A new name beside the versions for what is staged there. */
export const staged = (l: ArtifactRoot, kind: 'upload' | 'download' | 'install' | 'old'): string =>
  posix.join(l.root, `.${kind}-${process.pid}-${randomBytes(6).toString('hex')}`);

/** A file staged beside the versions, with its SHA-256 (hex). */
export interface Staged {
  file: string;
  digest: string;
}

/** Writes chunks to a new file beside the versions, hashing them; at most
 * max bytes. */
export async function receive(l: ArtifactRoot, chunks: AsyncIterable<Buffer>, max: number): Promise<Staged> {
  await mkdir(l.root, { recursive: true, mode: 0o755 });
  const file = staged(l, 'upload');
  const fh = await open(file, 'wx', 0o600);
  try {
    const hash = createHash('sha256');
    let n = 0;
    for await (const b of chunks) {
      n += b.length;
      if (n > max) throw new Error(`the tarball is larger than ${max} bytes`);
      hash.update(b);
      await fh.write(b);
    }
    await fh.close();
    return { file, digest: hash.digest('hex') };
  } catch (e) {
    await fh.close().catch(() => {});
    await rm(file, { force: true });
    throw e;
  }
}

/** The digest of a file in algorithm (sha256, sha512) and encoding, read in
 * chunks. */
export async function digestOf(file: string, algorithm = 'sha256', encoding: BinaryToTextEncoding = 'hex'): Promise<string> {
  const hash = createHash(algorithm);
  for await (const b of createReadStream(file, { highWaterMark: 256 << 10 })) hash.update(b as Buffer);
  return hash.digest(encoding);
}

/** The SHA-256 of a file, read in chunks. */
export const sha256Of = (file: string): Promise<string> => digestOf(file);

/** Checks that url is one a machine may fetch: http or https, with a host,
 * without user information, query or fragment, which would put credentials
 * on the tool's command line (shared/lib/urls.ts; the hub refuses such a
 * flag). */
export function downloadURL(url: string | undefined): URL {
  const why = downloadURLRefusal(url ?? '');
  if (why) throw new Fail('bad_params', 400, `bad download URL ${JSON.stringify(shownURL(url ?? ''))}: ${why}`);
  return new URL(url!);
}

/** Whether wget takes --no-config (GNU wget 1.15 and later says so in its
 * help, untranslated: a translation may leave the line out); asked once per
 * program. */
const noConfig = new Map<string, Promise<boolean>>();
function wgetNoConfig(wget: string, env: Record<string, string>): Promise<boolean> {
  let p = noConfig.get(wget);
  if (!p) {
    const { LANGUAGE: _, ...rest } = env;
    p = run(wget, ['--help'], { env: { ...rest, LC_ALL: 'C' }, timeoutMs: 5000 }).then((r) => r.out.includes('--no-config'));
    noConfig.set(wget, p);
  }
  return p;
}

/** Fetches url with the machine's curl, else wget (their proxy variables
 * and certificate authorities apply, the user's configuration files of
 * either do not), into a file beside the versions, at most max bytes within
 * timeoutMs; signal ends it. */
export async function download(
  l: ArtifactRoot,
  url: string,
  o: { env: Record<string, string>; signal: AbortSignal; max: number; timeoutMs: number },
): Promise<Staged> {
  const u = downloadURL(url);
  const curl = await lookPath('curl', o.env.PATH);
  const wget = curl ? null : await lookPath('wget', o.env.PATH);
  if (!curl && !wget) throw new Error('neither curl nor wget is available on the machine');
  await mkdir(l.root, { recursive: true, mode: 0o755 });
  const file = staged(l, 'download');
  await (await open(file, 'wx', 0o600)).close();
  // wget's WGETRC: an empty regular file (GNU wget refuses one that is not,
  // /dev/null among them).
  const rc = wget ? `${file}.rc` : '';
  if (rc) await (await open(rc, 'wx', 0o600)).close();
  const ac = new AbortController();
  const stop = () => ac.abort();
  o.signal.addEventListener('abort', stop, { once: true });
  // The tool knows no bound for what it writes (curl's --max-filesize trusts
  // the length the server announces): its file is watched.
  let tooLarge = false;
  const watch = setInterval(() => {
    void lstat(file).then(
      (st) => {
        if (st.size > o.max) {
          tooLarge = true;
          ac.abort();
        }
      },
      () => {},
    );
  }, 1000);
  try {
    // curl -q first: no .curlrc; pin protocol & redirect protocol so an https://
    // download can never downgrade to cleartext http:// on redirect.
    // wget: an empty WGETRC, and GNU wget's --no-config / --max-redirect where supported.
    const proto = u.protocol === 'https:' ? '=https' : '=http,https';
    const gnuWget = wget ? await wgetNoConfig(wget, o.env) : false;
    const args = curl
      ? [
          '-q',
          '-fsSL',
          '--retry',
          '2',
          '--max-redirs',
          '5',
          '--connect-timeout',
          '10',
          '--proto',
          proto,
          '--proto-redir',
          proto,
          '-o',
          file,
          u.href,
        ]
      : [...(gnuWget ? ['--no-config', '--max-redirect=5', '-t', '3'] : []), '-q', '-T', '10', '-O', file, u.href];
    const baseEnv = subprocessProxyEnv(o.env);
    const env = curl ? baseEnv : { ...baseEnv, WGETRC: rc };
    const r = await run(curl ?? wget!, args, { env, timeoutMs: o.timeoutMs, signal: ac.signal });
    // What is said of it names the URL by its origin and path only.
    const shown = shownURL(u.href);
    if (tooLarge) throw new Error(`download ${shown}: larger than ${o.max} bytes`);
    const err = runError(r);
    if (err) throw new Error(redactURLs(`download ${shown}: ${err} ${lastN(r.out, 400)}`.trim()));
    const st = await lstat(file);
    if (st.size > o.max) throw new Error(`download ${shown}: larger than ${o.max} bytes`);
    return { file, digest: await sha256Of(file) };
  } catch (e) {
    await rm(file, { force: true });
    throw e;
  } finally {
    clearInterval(watch);
    o.signal.removeEventListener('abort', stop);
    if (rc) await rm(rc, { force: true });
  }
}

/** Why an entry of a tarball refuses the archive, "" when it may be
 * unpacked (canonical implementation in #shared/artifacts/downloader.ts). */
export { entryMode, refusal };

/** Unpacks a gzipped tarball into dest (which exists), its top directory
 * stripped; throws when an entry refuses it (refusal) or it unpacks to more
 * than maxUnpacked bytes. With keep, only the entries whose path below the
 * top directory it takes are written (every entry is still checked). */
export async function unpack(tarball: string, dest: string, maxUnpacked: number, keep?: (rel: string) => boolean): Promise<void> {
  await unpackTarGzSafe(tarball, dest, maxUnpacked, { strip: 1, keep });
}

/** Removes the entries of l's directory other than keep unused for
 * retentionMs and what interrupted installs left there for stagingMs (both
 * by the entry's own time: a link is removed, never followed). */
export async function prune(
  l: ArtifactRoot,
  keep: string,
  now: Date,
  o: { retentionMs: number; stagingMs: number; logger: Logger; what: string },
): Promise<void> {
  let names: string[];
  try {
    names = await readdir(l.root);
  } catch {
    return;
  }
  for (const name of names) {
    if (name === keep) continue;
    const p = posix.join(l.root, name);
    try {
      const age = now.getTime() - (await lstat(p)).mtimeMs;
      if (age < (STAGED.test(name) ? o.stagingMs : o.retentionMs)) continue;
      await rm(p, { recursive: true, force: true });
    } catch (e) {
      o.logger(`${o.what}: prune ${name}: ${(e as Error).message}`);
    }
  }
}
