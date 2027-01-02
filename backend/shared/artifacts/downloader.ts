// Unified streaming resumable artifact downloader, safe
// tarball extraction (node-tar traversal/symlink refusal), and cache pruner.
//
// Invariants:
// - Pure asynchronous I/O (fs/promises + streams): never runs synchronous
//   writeSync loops or multi-hundred-MB Buffer.concat on the Hub event loop.
// - Resumable via <partPath> (0600) + <partPath>.json ({ url, etag, lastModified,
//   totalBytes }) using HTTP Range + strong If-Range (RFC 9110 §13.1.5).
// - Verifies SHA-256 and/or SHA-512 SRI before atomic rename into dest.
// - Never follows symlinks on staged partial files, metadata, or cache pruning.
// - Pure Node APIs only (no Bun.* / bun:*) so shared/ stays runtime-agnostic.
import { createHash, randomBytes, type Hash } from 'node:crypto';
import { constants, createReadStream, existsSync, type Stats } from 'node:fs';
import { chmod, lstat, mkdir, open, readdir, readFile, rename, rm, type FileHandle } from 'node:fs/promises';
import { dirname, join, posix } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { crc32, createGunzip } from 'node:zlib';
import { extract } from 'tar';
import { openPromise as openZip } from 'yauzl';
import { artifactBusy, sameArtifact, withArtifactPaths } from './paths.ts';
import { Fail } from '#shared/lib/fail.ts';
import { createOutboundFetch } from '#shared/lib/outbound.ts';
import { discardResponse, receiveResponse } from '#shared/lib/response-body.ts';
import { waitForResult } from '#shared/lib/wait.ts';
import { shownURL } from '#shared/lib/urls.ts';
import type { FetchLike } from '#shared/lib/http.ts';

/** Retention for unused cached artifacts (14 days). */
export const DEFAULT_CACHE_RETENTION_MS = 14 * 24 * 60 * 60_000;
/** Retention for incomplete `.part` / `.part.json` / scratch files (24 hours). */
export const DEFAULT_PART_RETENTION_MS = 24 * 60 * 60_000;

const PART_FILE_RE = /(\.part(\.json)?$)|(^\.(dl|tmp|upload|download|install|digest)-)|(\.\d+\.[0-9a-f-]{8,}$)/;

/** HTTP status failure from an upstream artifact download (preserves status for retry decisions). */
export class ArtifactHttpError extends Fail {
  readonly httpStatus: number;
  constructor(status: number, url: string) {
    super('provider_error', 502, `GET ${shownURL(url)}: ${status}`);
    this.httpStatus = status;
  }
}

/** Network or premature-EOF failure while streaming an artifact (retryable; `.part` kept). */
export class ArtifactNetworkError extends Fail {
  constructor(message: string) {
    super('provider_error', 502, message);
  }
}

/** Cryptographic digest verification failure (`.part` deleted). */
export class ArtifactChecksumError extends Fail {
  readonly got: string;
  readonly expected: string;
  constructor(message: string, got: string, expected: string) {
    super('checksum_mismatch', 502, message);
    this.got = got;
    this.expected = expected;
  }
}

// ---- Safe tarball extraction (node-tar traversal & symlink refusal) ----

const WINDOWS_DRIVE_RE = /^[A-Za-z]:/;

/** Why an entry of a tarball refuses the archive, "" when it may be unpacked.
 * `name` is its path in the archive, whose first `strip` components (default 1)
 * are stripped. */
export function refusal(name: string, type: string, linkpath = '', strip = 1): string {
  if (name.startsWith('/') || name.includes('\0') || WINDOWS_DRIVE_RE.test(name)) return `${name}: an absolute path`;
  if (name.includes('\\')) return `${name}: a path with "\\"`;
  const parts = name.split('/');
  if (parts.includes('..')) return `${name}: a path with ".."`;
  const rel = parts.slice(strip).join('/');
  if (WINDOWS_DRIVE_RE.test(rel)) return `${name}: an absolute path`;
  switch (type) {
    case 'Directory':
    case 'File':
    case 'OldFile':
    case 'ContiguousFile':
      return '';
    case 'SymbolicLink': {
      if (linkpath.startsWith('/') || linkpath.includes('\0') || WINDOWS_DRIVE_RE.test(linkpath)) {
        return `${name}: a link to an absolute path`;
      }
      if (linkpath.includes('\\')) return `${name}: a link with "\\"`;
      const target = posix.normalize(posix.join(posix.dirname(rel), linkpath));
      if (target === '..' || target.startsWith('../') || WINDOWS_DRIVE_RE.test(target)) {
        return `${name}: a link leaving the release`;
      }
      return '';
    }
    case 'Link':
      if (
        linkpath.startsWith('/') ||
        linkpath.includes('\0') ||
        linkpath.includes('\\') ||
        WINDOWS_DRIVE_RE.test(linkpath) ||
        linkpath.split('/').includes('..') ||
        WINDOWS_DRIVE_RE.test(linkpath.split('/').slice(strip).join('/'))
      )
        return `${name}: a link leaving the release`;
      return '';
  }
  return `${name}: an entry of type ${type}`;
}

/** The mode an entry is written with: the owner's bits (and the owner may
 * always read and write it), others' read and execute bits. */
export const entryMode = (mode: number, dir: boolean): number => (mode & 0o755) | (dir ? 0o700 : 0o600);

/** Unpacks a gzipped tarball asynchronously into dest, refusing traversal,
 * escaping links, special file types, and zip bombs past maxUnpacked bytes. */
export async function unpackTarGzSafe(
  tarball: string,
  dest: string,
  maxUnpacked: number,
  opts: { strip?: number; keep?: (rel: string) => boolean } = {},
): Promise<void> {
  const strip = opts.strip ?? 1;
  await pipeline(
    createReadStream(tarball, { highWaterMark: 256 << 10 }),
    createGunzip(),
    async function* (source: AsyncIterable<Uint8Array>) {
      let n = 0;
      for await (const chunk of source) {
        n += chunk.byteLength;
        if (n > maxUnpacked) throw new Error(`the tarball unpacks to more than ${maxUnpacked} bytes`);
        yield chunk;
      }
    },
    async (chunks) => {
      // tar stops at the end marker. Keep the pipeline open to check the
      // remaining padding against the limit and verify the gzip trailer.
      const it = chunks[Symbol.asyncIterator]();
      await extract({
        input: { [Symbol.asyncIterator]: () => ({ next: () => it.next() }) },
        cwd: dest,
        strip,
        strict: true,
        preservePaths: false,
        preserveOwner: false,
        noMtime: true,
        maxDecompressionRatio: 1,
        filter(path, e) {
          const why = refusal(path, e.type, e.linkpath ?? '', strip);
          if (why) throw new Error(`the tarball has ${why}`);
          if (opts.keep && !opts.keep(path.split('/').slice(strip).join('/'))) return false;
          if (typeof e.mode === 'number') e.mode = entryMode(e.mode, e.type === 'Directory');
          return true;
        },
      });
      while (!(await it.next()).done) {
        // Drain through the size check above.
      }
    },
  );
}

const DEFAULT_MAX_ZIP_ENTRIES = 4096;

/** Unpacks a ZIP archive asynchronously into dest, refusing path traversal,
 * symlinks, special file types, encrypted entries, header/CRC mismatches,
 * entry-count floods, and zip bombs past maxUnpacked bytes. */
export async function unpackZipSafe(
  zipFile: string,
  dest: string,
  maxUnpacked: number,
  opts: { strip?: number; keep?: (rel: string) => boolean; defaultFileMode?: number; maxEntries?: number } = {},
): Promise<void> {
  const strip = opts.strip ?? 1;
  const maxEntries = opts.maxEntries ?? DEFAULT_MAX_ZIP_ENTRIES;
  const zip = await openZip(zipFile, { strictFileNames: true, validateEntrySizes: true });
  let totalUnpacked = 0;
  let seenEntries = 0;
  try {
    if (zip.entryCount > maxEntries) {
      throw new Error(`the zip has more than ${maxEntries} entries`);
    }
    for await (const entry of zip.eachEntry()) {
      seenEntries += 1;
      if (seenEntries > maxEntries) {
        throw new Error(`the zip has more than ${maxEntries} entries`);
      }
      const name = entry.fileName;
      if (!entry.fileNameRaw.equals(Buffer.from(name, 'utf8'))) {
        throw new Error(`the zip has ${name}: invalid UTF-8 entry name`);
      }
      if (entry.isEncrypted()) throw new Error(`the zip has ${name}: an encrypted entry`);
      if (entry.compressionMethod !== 0 && entry.compressionMethod !== 8) {
        throw new Error(`the zip has ${name}: unsupported compression method ${entry.compressionMethod}`);
      }
      const unixMode = (entry.externalFileAttributes >>> 16) & 0o177777;
      const fileType = unixMode & 0o170000;
      if (fileType === 0o120000) throw new Error(`the zip has ${name}: a symbolic link`);
      if (fileType !== 0 && fileType !== 0o100000 && fileType !== 0o040000) {
        throw new Error(`the zip has ${name}: an unsupported entry type`);
      }
      const isDir = name.endsWith('/') || fileType === 0o040000 || (entry.externalFileAttributes & 0x10) !== 0;
      const trimmed = name.replace(/\/+$/, '');
      if (!trimmed && !isDir) throw new Error(`the zip has ${name}: empty path`);
      const rawParts = trimmed ? trimmed.split('/') : [];
      if (rawParts.some((seg) => seg === '' || seg === '.')) {
        throw new Error(`the zip has ${name}: invalid path segment`);
      }
      const why = refusal(trimmed || name, isDir ? 'Directory' : 'File', '', strip);
      if (why) throw new Error(`the zip has ${why}`);
      if (rawParts.length <= strip) continue;
      const rel = rawParts.slice(strip).join('/');
      if (!rel) continue;
      const whyRel = refusal(rel, isDir ? 'Directory' : 'File', '', 0);
      if (whyRel) throw new Error(`the zip has ${whyRel}`);
      if (opts.keep && !opts.keep(rel)) continue;

      const local = await zip.readLocalFileHeaderPromise(entry);
      if (
        !local.fileName.equals(entry.fileNameRaw) ||
        local.compressionMethod !== entry.compressionMethod ||
        local.generalPurposeBitFlag !== entry.generalPurposeBitFlag
      ) {
        throw new Error(`the zip has ${name}: inconsistent local and central headers`);
      }

      const target = join(dest, ...rel.split('/'));
      if (isDir) {
        await mkdir(target, { recursive: true, mode: 0o700 });
        continue;
      }

      if (entry.uncompressedSize > maxUnpacked || totalUnpacked + entry.uncompressedSize > maxUnpacked) {
        throw new Error(`the zip unpacks to more than ${maxUnpacked} bytes`);
      }

      await mkdir(dirname(target), { recursive: true, mode: 0o700 });
      const rawPerms = unixMode & 0o777;
      const mode = rawPerms ? entryMode(rawPerms, false) : (opts.defaultFileMode ?? 0o600);
      const stream = await zip.openReadStreamPromise(entry);
      const fh = await open(target, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), mode);
      let wrote = 0;
      let crc = 0;
      let ok = false;
      try {
        for await (const raw of stream) {
          const chunk = raw as Buffer;
          wrote += chunk.byteLength;
          totalUnpacked += chunk.byteLength;
          if (totalUnpacked > maxUnpacked) {
            stream.destroy();
            throw new Error(`the zip unpacks to more than ${maxUnpacked} bytes`);
          }
          crc = crc32(chunk, crc);
          await writeAllAsync(fh, chunk);
        }
        if (entry.uncompressedSize >= 0 && wrote !== entry.uncompressedSize) {
          throw new Error(`the zip has ${name}: size mismatch`);
        }
        if (crc >>> 0 !== entry.crc32 >>> 0) {
          throw new Error(`the zip has ${name}: crc32 mismatch`);
        }
        ok = true;
      } finally {
        await fh.close().catch(() => {});
        if (!ok) await rm(target, { force: true }).catch(() => {});
      }
      if (process.platform !== 'win32') await chmod(target, mode);
    }
  } finally {
    zip.close();
  }
}

// ---- Streaming resumable artifact downloader ----

interface PartMeta {
  url: string;
  etag?: string;
  lastModified?: string;
  totalBytes?: number;
  updatedAt: number;
}

export interface DownloadArtifactOptions {
  readonly url: string;
  /** Final destination file path (atomically renamed once verified). */
  readonly dest: string;
  /** Optional partial staging path (defaults to `${dest}.part`; sidecar is `${partPath}.json`). */
  readonly partPath?: string;
  /** Maximum permitted total artifact size in bytes. */
  readonly maxBytes: number;
  /** Optional expected lowercase hex SHA-256 digest. */
  readonly expectedSha256?: string;
  /** Optional expected SHA-512 SRI (`sha512-<base64>`). */
  readonly expectedSha512Sri?: string;
  /** Compute SHA-256 even if expectedSha256 is omitted (default true). */
  readonly computeSha256?: boolean;
  /** Compute SHA-512 SRI even if expectedSha512Sri is omitted (default false). */
  readonly computeSha512Sri?: boolean;
  /** Pinned sources can opt out of following redirects. */
  readonly redirect?: 'follow' | 'manual';
  /** Additional request headers (e.g. `{ 'Accept-Encoding': 'identity' }`). */
  readonly headers?: Record<string, string>;
  /** Preserve `<partPath>` + `<partPath>.json` on transient network/5xx errors so
   * the next call resumes via Range + If-Range (default true). */
  readonly keepPartOnError?: boolean;
  /** Remove `<partPath>` + `<partPath>.json` when aborted via signal (default false). */
  readonly removePartOnAbort?: boolean;
  /** Automatically delete a corrupted resumed `.part` and retry once from byte 0
   * when digest verification fails after resuming from offset > 0 (default true). */
  readonly selfHealOnMismatch?: boolean;
  /** Mode for partial and final files (default 0o600). */
  readonly fileMode?: number;
  /** Mode for created parent directories (default 0o700). */
  readonly dirMode?: number;
  readonly fetch?: FetchLike;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly onProgress?: (received: number, total: number) => void;
  readonly onVerifying?: (received: number, total: number) => void;
}

export interface DownloadArtifactResult {
  readonly path: string;
  readonly bytes: number;
  readonly resumedFrom: number;
  readonly sha256?: string;
  readonly sha512Sri?: string;
}

/** Returns a strong ETag validator suitable for RFC 9110 `If-Range`, or
 * undefined for weak (`W/...`) or absent ETags. */
function strongEtagOf(etag: string | undefined): string | undefined {
  if (!etag) return undefined;
  const trimmed = etag.trim();
  return trimmed.startsWith('"') && trimmed.endsWith('"') ? trimmed : undefined;
}

/** Parses `Content-Range` headers (`bytes start-end/total` or `bytes *\/total`). */
function parseContentRange(header: string | null): { start?: number; end?: number; total?: number } | null {
  if (!header) return null;
  const m = /^bytes\s+(?:(\d+)-(\d+)|\*)\/(\d+|\*)$/i.exec(header.trim());
  if (!m) return null;
  const total = m[3] === '*' ? undefined : Number(m[3]);
  if (total !== undefined && (!Number.isFinite(total) || total < 0)) return null;
  if (m[1] === undefined) return { total };
  const start = Number(m[1]);
  const end = Number(m[2]);
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end < start) return null;
  return { start, end, total };
}

/** Writes all bytes of chunk asynchronously without blocking the event loop. */
export async function writeAllAsync(fh: FileHandle, chunk: Uint8Array): Promise<void> {
  let off = 0;
  while (off < chunk.byteLength) {
    const { bytesWritten } = await fh.write(chunk, off, chunk.byteLength - off);
    if (bytesWritten <= 0) throw new Error('short write to file');
    off += bytesWritten;
  }
}

/** Computes SHA-256 and/or SHA-512 SRI of a regular file asynchronously in chunks. */
async function hashFileAsync(
  file: string,
  wantSha256: boolean,
  wantSha512: boolean,
  signal?: AbortSignal,
): Promise<{ sha256?: string; sha512Sri?: string }> {
  const h256 = wantSha256 ? createHash('sha256') : undefined;
  const h512 = wantSha512 ? createHash('sha512') : undefined;
  const rs = createReadStream(file, { highWaterMark: 256 << 10 });
  try {
    for await (const raw of rs) {
      signal?.throwIfAborted();
      const buf = raw as Buffer;
      h256?.update(buf);
      h512?.update(buf);
    }
  } finally {
    rs.destroy();
  }
  return {
    ...(h256 ? { sha256: h256.digest('hex') } : {}),
    ...(h512 ? { sha512Sri: `sha512-${h512.digest('base64')}` } : {}),
  };
}

async function readPartState(
  partPath: string,
  metaPath: string,
  url: string,
  maxBytes: number,
): Promise<{ offset: number; meta?: PartMeta }> {
  try {
    const st = await lstat(partPath);
    if (!st.isFile()) return { offset: 0 };
    if (st.size <= 0 || st.size > maxBytes) {
      await rm(partPath, { force: true }).catch(() => {});
      await rm(metaPath, { force: true }).catch(() => {});
      return { offset: 0 };
    }
    const mst = await lstat(metaPath);
    if (mst.isSymbolicLink() || !mst.isFile()) {
      await rm(metaPath, { force: true }).catch(() => {});
      return { offset: 0 };
    }
    const raw = await readFile(metaPath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<PartMeta>;
    if (!parsed || typeof parsed !== 'object' || parsed.url !== url) {
      await rm(partPath, { force: true }).catch(() => {});
      await rm(metaPath, { force: true }).catch(() => {});
      return { offset: 0 };
    }
    return {
      offset: st.size,
      meta: {
        url: parsed.url,
        ...(typeof parsed.etag === 'string' && parsed.etag ? { etag: parsed.etag } : {}),
        ...(typeof parsed.lastModified === 'string' && parsed.lastModified ? { lastModified: parsed.lastModified } : {}),
        ...(typeof parsed.totalBytes === 'number' && parsed.totalBytes >= 0 ? { totalBytes: parsed.totalBytes } : {}),
        updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : Date.now(),
      },
    };
  } catch {
    return { offset: 0 };
  }
}

async function savePartMeta(metaPath: string, meta: PartMeta): Promise<void> {
  // Reject symlinked metadata paths before writing.
  try {
    const st = await lstat(metaPath);
    if (st.isSymbolicLink()) await rm(metaPath, { force: true });
  } catch {
    // does not exist yet
  }
  const tmp = `${metaPath}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`;
  const fh = await open(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
  let committed = false;
  try {
    try {
      await writeAllAsync(fh, Buffer.from(JSON.stringify(meta) + '\n', 'utf8'));
    } finally {
      await fh.close().catch(() => {});
    }
    if (process.platform !== 'win32') await chmod(tmp, 0o600).catch(() => {});
    await rename(tmp, metaPath);
    committed = true;
  } finally {
    if (!committed) await rm(tmp, { force: true }).catch(() => {});
  }
}

/** Streams an HTTP/HTTPS artifact to disk with automatic `Range` + `If-Range`
 * resume via `<partPath>` + `<partPath>.json`, streaming SHA-256 / SHA-512 SRI
 * verification, self-healing on corrupt resumed partials, and atomic rename to
 * `dest`. Never blocks the event loop with synchronous writes or full-file
 * `Buffer.concat`. */
export async function downloadArtifactResumable(opts: DownloadArtifactOptions): Promise<DownloadArtifactResult> {
  const partPath = opts.partPath ?? `${opts.dest}.part`;
  // Large local-model files may take hours. Even when no caller supplies
  // a shorter budget, a stalled transport cannot hold a slot indefinitely.
  const deadline = AbortSignal.timeout(opts.timeoutMs ?? 2 * 60 * 60_000);
  const signal = opts.signal ? AbortSignal.any([opts.signal, deadline]) : deadline;
  const paths = [opts.dest, partPath, partPath + '.json'];
  return withArtifactPaths(paths, signal, () => transfer(opts, partPath, signal, deadline));
}

async function transfer(
  opts: DownloadArtifactOptions,
  partPath: string,
  signal: AbortSignal,
  deadline: AbortSignal,
): Promise<DownloadArtifactResult> {
  const metaPath = `${partPath}.json`;
  const fileMode = opts.fileMode ?? 0o600;
  const dirMode = opts.dirMode ?? 0o700;
  const keepPartOnError = opts.keepPartOnError ?? true;
  const selfHeal = opts.selfHealOnMismatch ?? true;
  const wantSha256 = (opts.computeSha256 ?? true) || Boolean(opts.expectedSha256);
  const wantSha512 = (opts.computeSha512Sri ?? false) || Boolean(opts.expectedSha512Sri);
  const fetcher = opts.fetch ?? createOutboundFetch({ policy: { kind: 'artifact' } });

  const redirect = opts.redirect ?? 'follow';
  signal.throwIfAborted();
  const u = new URL(opts.url);
  if (u.protocol !== 'https:' && u.protocol !== 'http:') {
    throw new Fail('bad_url', 400, `unsupported URL scheme: ${u.protocol}`);
  }

  const removePart = async () => {
    await rm(partPath, { force: true }).catch(() => {});
    await rm(metaPath, { force: true }).catch(() => {});
  };

  const partDir = dirname(partPath);
  const destDir = dirname(opts.dest);
  if (!existsSync(partDir)) await mkdir(partDir, { recursive: true, mode: dirMode });
  if (destDir !== partDir && !existsSync(destDir)) await mkdir(destDir, { recursive: true, mode: dirMode });

  const hashPart = () => hashFileAsync(partPath, wantSha256, wantSha512, signal);

  // Every successful response passes the same length, integrity and cancellation
  // checks before the single atomic publication of the staged file.
  const finish = async (
    startOffset: number,
    received: number,
    totalBytes: number,
    streamedHashes?: Awaited<ReturnType<typeof hashPart>>,
  ): Promise<{ result?: DownloadArtifactResult; retryFresh?: boolean }> => {
    // A 206 has already proved that the range ends at totalBytes - 1.
    if (totalBytes >= 0 && received !== totalBytes) {
      if (!keepPartOnError) await removePart();
      throw new ArtifactNetworkError(`GET ${shownURL(opts.url)}: received ${received} of ${totalBytes} bytes`);
    }

    signal.throwIfAborted();
    opts.onVerifying?.(received, totalBytes >= 0 ? totalBytes : received);
    signal.throwIfAborted();

    const hashes = streamedHashes ?? (await hashPart());
    signal.throwIfAborted();

    const mismatch256 = opts.expectedSha256 && hashes.sha256 !== opts.expectedSha256;
    const mismatch512 = opts.expectedSha512Sri && hashes.sha512Sri !== opts.expectedSha512Sri;
    if (mismatch256 || mismatch512) {
      await removePart();
      if (startOffset > 0 && selfHeal) return { retryFresh: true };
      if (mismatch256) {
        throw new ArtifactChecksumError(
          `SHA-256 mismatch: got ${hashes.sha256 ?? ''}, expected ${opts.expectedSha256}`,
          hashes.sha256 ?? '',
          opts.expectedSha256!,
        );
      }
      throw new ArtifactChecksumError(
        `SHA-512 integrity mismatch: got ${hashes.sha512Sri ?? ''}, expected ${opts.expectedSha512Sri}`,
        hashes.sha512Sri ?? '',
        opts.expectedSha512Sri!,
      );
    }

    signal.throwIfAborted();
    if (process.platform !== 'win32') await chmod(partPath, fileMode).catch(() => {});
    signal.throwIfAborted();
    await rename(partPath, opts.dest);
    await rm(metaPath, { force: true }).catch(() => {});
    return {
      result: {
        path: opts.dest,
        bytes: received,
        resumedFrom: startOffset,
        ...hashes,
      },
    };
  };

  const runOnce = async (allowResume: boolean): Promise<{ result?: DownloadArtifactResult; retryFresh?: boolean }> => {
    signal.throwIfAborted();
    const existing =
      allowResume && existsSync(partPath)
        ? await readPartState(partPath, metaPath, opts.url, opts.maxBytes)
        : { offset: 0, meta: undefined };
    const resumeOffset = existing.offset;

    const headers: Record<string, string> = { ...(opts.headers ?? {}) };
    if (resumeOffset > 0) {
      headers.Range = `bytes=${resumeOffset}-`;
      const ifRange = strongEtagOf(existing.meta?.etag) ?? existing.meta?.lastModified;
      if (ifRange) headers['If-Range'] = ifRange;
    }

    let res: Response;
    try {
      res = await receiveResponse(() => fetcher(opts.url, { method: 'GET', redirect, headers, signal }), signal);
    } catch {
      signal.throwIfAborted();
      if (!keepPartOnError) await removePart();
      throw new ArtifactNetworkError(`GET ${shownURL(opts.url)} failed`);
    }

    if (signal.aborted || (redirect === 'manual' && res.redirected) || (res.status >= 300 && res.status < 400)) {
      discardResponse(res);
      signal.throwIfAborted();
      if (!keepPartOnError) await removePart();
      throw new Fail('redirect_refused', 502, `redirects are refused for ${shownURL(opts.url)}`);
    }

    const pinned = Boolean(opts.expectedSha256 || opts.expectedSha512Sri);
    // A 416 describes today's remote length. It cannot authenticate an old
    // prefix, even if its length matches. Require a pinned digest for reuse.
    if (res.status === 416 && resumeOffset > 0) {
      discardResponse(res);
      const cr = parseContentRange(res.headers.get('content-range'));
      const knownTotal = existing.meta?.totalBytes;
      if (cr?.start === undefined && cr?.total === resumeOffset && (knownTotal === undefined || knownTotal === resumeOffset) && pinned) {
        opts.onProgress?.(resumeOffset, resumeOffset);
        return finish(resumeOffset, resumeOffset, cr.total);
      }
      await removePart();
      return { retryFresh: true };
    }

    let appending = false;
    let startOffset = 0;
    let totalBytes = -1;
    let expectedResponseLen = -1;
    const clRaw = res.headers.get('content-length');
    const cl = clRaw !== null && clRaw.trim() !== '' ? Number(clRaw) : Number.NaN;
    if (Number.isFinite(cl) && cl >= 0) expectedResponseLen = cl;

    if (res.status === 206 && resumeOffset > 0 && res.body) {
      const cr = parseContentRange(res.headers.get('content-range'));
      const rangeLen = cr && cr.start !== undefined && cr.end !== undefined ? cr.end - cr.start + 1 : -1;
      const originalTag = strongEtagOf(existing.meta?.etag);
      const validCompleteTail =
        (pinned || (originalTag !== undefined && originalTag === strongEtagOf(res.headers.get('etag') ?? undefined))) &&
        cr !== null &&
        cr.start === resumeOffset &&
        cr.end !== undefined &&
        cr.total !== undefined &&
        cr.end === cr.total - 1 &&
        (existing.meta?.totalBytes === undefined || cr.total === existing.meta.totalBytes) &&
        (expectedResponseLen < 0 || expectedResponseLen === rangeLen);
      if (!validCompleteTail) {
        discardResponse(res);
        await removePart();
        return { retryFresh: true };
      }
      appending = true;
      startOffset = resumeOffset;
      totalBytes = cr.total!;
      if (expectedResponseLen < 0) expectedResponseLen = rangeLen;
    } else if (res.status === 200 && res.body) {
      appending = false;
      startOffset = 0;
      totalBytes = expectedResponseLen >= 0 ? expectedResponseLen : -1;
    } else {
      discardResponse(res);
      if (!keepPartOnError || (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429)) {
        await removePart();
      }
      throw new ArtifactHttpError(res.status, opts.url);
    }

    if (totalBytes > opts.maxBytes || (expectedResponseLen >= 0 && startOffset + expectedResponseLen > opts.maxBytes)) {
      discardResponse(res);
      await removePart();
      throw new Fail('too_large', 413, `${shownURL(opts.url)} exceeds ${opts.maxBytes} bytes`);
    }

    // An unexpected directory or device is never a disposable download.
    // Only an obsolete symlink itself can be unlinked, never its target.
    try {
      const st = await lstat(partPath).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (st && !st.isFile()) {
        if (!st.isSymbolicLink()) throw new Fail('io', 500, 'Invalid artifact staging path');
        await rm(partPath, { force: true });
        if (appending) {
          discardResponse(res);
          await removePart();
          return { retryFresh: true };
        }
      }
    } catch (error) {
      discardResponse(res);
      throw error;
    }

    const etag = res.headers.get('etag') ?? (appending ? existing.meta?.etag : undefined) ?? undefined;
    const lastModified = res.headers.get('last-modified') ?? (appending ? existing.meta?.lastModified : undefined) ?? undefined;
    try {
      signal.throwIfAborted();
      await savePartMeta(metaPath, {
        url: opts.url,
        ...(etag ? { etag } : {}),
        ...(lastModified ? { lastModified } : {}),
        ...(totalBytes >= 0 ? { totalBytes } : {}),
        updatedAt: Date.now(),
      });
    } catch (e) {
      discardResponse(res);
      throw e;
    }

    const reader = res.body.getReader();
    const h256: Hash | undefined = !appending && wantSha256 ? createHash('sha256') : undefined;
    const h512: Hash | undefined = !appending && wantSha512 ? createHash('sha512') : undefined;
    let fh: FileHandle | undefined;
    let received = startOffset;

    try {
      signal.throwIfAborted();
      if (appending && startOffset > 0) opts.onProgress?.(startOffset, totalBytes);
      signal.throwIfAborted();
      const openFlags =
        constants.O_WRONLY | constants.O_CREAT | (appending ? constants.O_APPEND : constants.O_TRUNC) | (constants.O_NOFOLLOW ?? 0);
      fh = await open(partPath, openFlags, fileMode);
      for (;;) {
        signal.throwIfAborted();
        let next: Awaited<ReturnType<typeof reader.read>>;
        try {
          next = await waitForResult(reader.read(), signal);
        } catch {
          signal.throwIfAborted();
          throw new ArtifactNetworkError(`GET ${shownURL(opts.url)}: response ended early`);
        }
        signal.throwIfAborted();
        if (next.done) break;
        const value = next.value;
        if (!value || value.byteLength === 0) continue;
        received += value.byteLength;
        if (received > opts.maxBytes) {
          await fh.close().catch(() => {});
          fh = undefined;
          await removePart();
          throw new Fail('too_large', 413, `${shownURL(opts.url)} exceeds ${opts.maxBytes} bytes`);
        }
        h256?.update(value);
        h512?.update(value);
        await writeAllAsync(fh, value);
        signal.throwIfAborted();
        opts.onProgress?.(received, totalBytes);
      }
      await fh.close();
      fh = undefined;
    } catch (e) {
      void reader.cancel().catch(() => {});
      await fh?.close().catch(() => {});
      signal.throwIfAborted();
      if (!keepPartOnError) await removePart();
      throw e;
    } finally {
      reader.releaseLock();
    }

    return finish(
      startOffset,
      received,
      totalBytes,
      appending
        ? undefined
        : {
            ...(h256 ? { sha256: h256.digest('hex') } : {}),
            ...(h512 ? { sha512Sri: `sha512-${h512.digest('base64')}` } : {}),
          },
    );
  };

  try {
    const first = await runOnce(true);
    if (first.result) return first.result;
    const second = await runOnce(false);
    if (second.result) return second.result;
    throw new ArtifactNetworkError(`GET ${shownURL(opts.url)}: failed after restarting from byte 0`);
  } catch (error) {
    // Only clean up after the writer has closed. A deadline is transient,
    // while an explicit user cancellation may request removal of the prefix.
    if (opts.signal?.aborted) {
      if (opts.removePartOnAbort) await removePart();
      throw opts.signal.reason ?? new Fail('cancelled', 499, 'download cancelled');
    }
    if (deadline.aborted) {
      if (!keepPartOnError) await removePart();
      throw new ArtifactNetworkError('Artifact download timed out');
    }
    throw error;
  }
}

// ---- Unified cache pruning ----

/** Prunes unused artifacts past retentionMs (default 14d) and incomplete
 * `.part` / `.part.json` / scratch files past partRetentionMs (default 24h)
 * without following symlinks. */
export async function pruneArtifactCache(
  dir: string,
  opts: {
    nowMs?: number;
    retentionMs?: number;
    partRetentionMs?: number;
    keep?: ReadonlySet<string>;
    /** Only the installer knows which staging directories it created. */
    stagingDirectory?: (name: string) => boolean;
    logger?: (line: string) => void;
  } = {},
): Promise<{ removed: number }> {
  const nowMs = opts.nowMs ?? Date.now();
  const retentionMs = opts.retentionMs ?? DEFAULT_CACHE_RETENTION_MS;
  const partRetentionMs = opts.partRetentionMs ?? DEFAULT_PART_RETENTION_MS;
  let names: string[];
  let root: Stats;
  try {
    root = await lstat(dir);
    if (!root.isDirectory()) return { removed: 0 };
    names = await readdir(dir);
  } catch {
    return { removed: 0 };
  }
  let removed = 0;
  for (const name of names) {
    if (opts.keep?.has(name)) continue;
    const p = join(dir, name);
    try {
      if (artifactBusy(p)) continue;
      const st = await lstat(p);
      const limit = PART_FILE_RE.test(name) ? partRetentionMs : retentionMs;
      if (nowMs - st.mtimeMs <= limit || artifactBusy(p)) continue;
      const directory = st.isDirectory();
      if (directory ? !opts.stagingDirectory?.(name) : !st.isFile() && !st.isSymbolicLink()) continue;
      await withArtifactPaths([p], undefined, async () => {
        const parent = await lstat(dir);
        if (!parent.isDirectory() || parent.dev !== root.dev || parent.ino !== root.ino) return;
        const current = await lstat(p);
        if (!sameArtifact(st, current) || opts.keep?.has(name)) return;
        await rm(p, { recursive: directory, force: true });
        removed++;
      });
    } catch (e) {
      opts.logger?.(`prune ${name}: ${(e as Error).message}`);
    }
  }
  return { removed };
}
