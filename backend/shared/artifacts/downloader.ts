// Unified streaming resumable artifact downloader, URL/SSRF guard, safe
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
import { lookup } from 'node:dns/promises';
import { constants, createReadStream, existsSync } from 'node:fs';
import { chmod, lstat, mkdir, open, readdir, readFile, rename, rm, type FileHandle } from 'node:fs/promises';
import { dirname, join, posix } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';
import { extract, type ReadEntry } from 'tar';
import { Fail } from '#shared/lib/fail.ts';
import {
  isLoopbackIp,
  isNonPublicHost,
  isPrivateOrReservedIp as isSharedPrivateOrReservedIp,
  isPrivateOrReservedIpv4,
  isPrivateOrReservedIpv6,
  parseIpv4,
  parseIpv6,
  unwrapIpLiteral,
} from '#shared/lib/ip.ts';
import { shownURL } from '#shared/lib/urls.ts';

/** Retention for unused cached artifacts (14 days). */
export const DEFAULT_CACHE_RETENTION_MS = 14 * 24 * 60 * 60_000;
/** Retention for incomplete `.part` / `.part.json` / scratch files (24 hours). */
export const DEFAULT_PART_RETENTION_MS = 24 * 60 * 60_000;

const MAX_URL_LENGTH = 1024;
const PART_FILE_RE = /(\.part(\.json)?$)|(^\.(dl|tmp|upload|download|install|digest)-)|(\.\d+\.[0-9a-f-]{8,}$)/;

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;
export type DnsLookupLike = (hostname: string, options: { all: true; verbatim: true }) => Promise<readonly { address: string }[]>;

/** HTTP status failure from an upstream artifact download (preserves status for retry decisions). */
export class ArtifactHttpError extends Fail {
  readonly httpStatus: number;
  readonly statusText: string;
  constructor(status: number, statusText: string, url: string) {
    super('provider_error', 502, `GET ${shownURL(url)}: ${status}${statusText ? ` ${statusText}` : ''}`);
    this.httpStatus = status;
    this.statusText = statusText;
  }
}

/** Network or premature-EOF failure while streaming an artifact (retryable; `.part` kept). */
export class ArtifactNetworkError extends Fail {
  constructor(message: string, cause?: unknown) {
    super('provider_error', 502, message);
    if (cause !== undefined) (this as { cause?: unknown }).cause = cause;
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

// ---- URL & SSRF security discipline (shared with features/deps/fetch.ts) ----

/** Whether host is an explicit loopback address or localhost name. */
export function isLoopbackHost(host: string): boolean {
  const raw = host.trim().toLowerCase();
  if (!raw || raw.includes('..')) return false;
  if (isLoopbackIp(raw)) return true;
  if (raw.startsWith('[') || raw.includes(':')) return false;
  return raw.replace(/\.+$/, '') === 'localhost';
}

/** Whether ip (v4 or v6) is non-global / private / loopback / link-local / multicast / reserved. */
export function isPrivateOrReservedIp(rawIp: string): boolean {
  return isSharedPrivateOrReservedIp(rawIp, { blockAllIpv4Mapped: true, blockAllNat64: true });
}

/** Whether a hostname is disallowed for strict public artifact/manifest fetches (SSRF guard). */
export function isDisallowedPublicHost(hostname: string): boolean {
  return isNonPublicHost(hostname, {
    blockAllIpv4Mapped: true,
    blockAllNat64: true,
    blockSingleLabel: true,
    blockInternalNames: true,
  });
}

/** Strict fail-closed check for a resolved DNS IP string. */
function isPublicResolvedIp(raw: unknown): boolean {
  if (typeof raw !== 'string') return false;
  const addr = raw.trim();
  if (!addr || addr.includes('%')) return false;
  const v4 = parseIpv4(addr);
  if (v4) return !isPrivateOrReservedIpv4(v4);
  const v6 = parseIpv6(addr, { allowZone: false });
  if (v6) return !isPrivateOrReservedIpv6(v6, { blockAllIpv4Mapped: true, blockAllNat64: true });
  return false;
}

/** Validates a strict HTTPS-only URL without credentials, query parameters,
 * fragments, or private/loopback/local hosts (unless allowLoopback in tests). */
export function strictUrlRefusal(raw: string, opts: { allowLoopback?: boolean; label?: string } = {}): string | undefined {
  const label = opts.label ?? 'URL';
  const trimmed = raw.trim();
  if (!trimmed) return `${label} is empty`;
  if (trimmed.length > MAX_URL_LENGTH) return `${label} exceeds ${MAX_URL_LENGTH} characters`;
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return `${label} contains control characters`;

  let u: URL;
  try {
    u = new URL(trimmed);
  } catch {
    return 'not a valid URL';
  }

  const loopback = Boolean(opts.allowLoopback) && isLoopbackHost(u.hostname);
  if (u.protocol !== 'https:' && !(loopback && u.protocol === 'http:')) {
    return 'must use https';
  }
  if (!u.hostname) return 'missing host';
  if (u.username !== '' || u.password !== '') return `credentials are forbidden in ${label}`;
  if (u.search !== '' || trimmed.includes('?')) return `query parameters are forbidden in ${label}`;
  if (u.hash !== '' || trimmed.includes('#')) return `fragments are forbidden in ${label}`;

  if (!loopback && isDisallowedPublicHost(u.hostname)) {
    return `private, loopback, or local addresses are not allowed for ${label}s`;
  }
  return undefined;
}

/** Verifies via literal parsing and DNS lookup that hostname resolves only to
 * global public unicast IP addresses. */
export async function assertPublicDns(
  hostname: string,
  lookupFn: DnsLookupLike = lookup,
  errorCode = 'manifest_url_refused',
): Promise<void> {
  const trimmed = hostname.trim();
  if (isDisallowedPublicHost(trimmed)) {
    throw new Fail(errorCode, 400, 'private, loopback, or invalid host refused');
  }
  const clean = unwrapIpLiteral(trimmed);
  if (!clean) {
    throw new Fail(errorCode, 400, 'invalid host');
  }
  if (parseIpv4(clean) || parseIpv6(clean, { allowZone: false })) {
    if (!isPublicResolvedIp(clean)) {
      throw new Fail(errorCode, 400, 'private IP address refused');
    }
    return;
  }
  let records: readonly { address: string }[];
  try {
    records = await lookupFn(clean, { all: true, verbatim: true });
  } catch {
    // Let fetch report the network/DNS failure uniformly.
    return;
  }
  for (const r of records) {
    if (!isPublicResolvedIp(r?.address)) {
      throw new Fail(errorCode, 400, `manifest host ${clean} resolved to a private, reserved, or unparseable IP address`);
    }
  }
}

/** Reads a small bounded HTTP response into memory, refusing 3xx redirects and
 * bodies over maxBytes (used for manifests and small metadata fetches). */
export async function readBoundedResponse(
  res: Response,
  maxBytes: number,
  url: string,
  codes: { redirect?: string; fetch?: string; tooLarge?: string } = {},
): Promise<Buffer> {
  const redirectCode = codes.redirect ?? 'manifest_redirect_refused';
  const fetchCode = codes.fetch ?? 'manifest_fetch_failed';
  const tooLargeCode = codes.tooLarge ?? 'manifest_too_large';
  if (res.status >= 300 && res.status < 400) {
    await res.body?.cancel().catch(() => {});
    throw new Fail(redirectCode, 502, `redirects are refused for ${shownURL(url)}`);
  }
  if (!res.ok || !res.body) {
    await res.body?.cancel().catch(() => {});
    throw new Fail(fetchCode, 502, `GET ${shownURL(url)} returned HTTP ${res.status}`);
  }
  const declaredLen = Number(res.headers.get('content-length') ?? '0');
  if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
    await res.body.cancel().catch(() => {});
    throw new Fail(tooLargeCode, 502, `${shownURL(url)} exceeds ${maxBytes} bytes`);
  }
  const reader = res.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        throw new Fail(tooLargeCode, 502, `${shownURL(url)} exceeds ${maxBytes} bytes`);
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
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
  let refused: Error | null = null;
  let n = 0;
  const x = extract({
    cwd: dest,
    strip,
    strict: true,
    preservePaths: false,
    preserveOwner: false,
    noMtime: true,
    filter: (path: string, entry: unknown) => {
      if (refused) return false;
      const e = entry as ReadEntry;
      const why = refusal(path, e.type, e.linkpath ?? '', strip);
      if (why) {
        refused = new Error(`the tarball has ${why}`);
        x.abort(refused);
        return false;
      }
      if (opts.keep && !opts.keep(path.split('/').slice(strip).join('/'))) return false;
      if (typeof e.mode === 'number') e.mode = entryMode(e.mode, e.type === 'Directory');
      return true;
    },
  });
  const count = new Transform({
    transform(b: Buffer, _enc, cb) {
      n += b.length;
      if (n > maxUnpacked) cb(new Error(`the tarball unpacks to more than ${maxUnpacked} bytes`));
      else cb(null, b);
    },
  });
  try {
    await pipeline(createReadStream(tarball, { highWaterMark: 256 << 10 }), createGunzip(), count, x);
  } catch (e) {
    throw refused ?? e;
  }
  if (refused) throw refused;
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
  /** Redirect behavior ('manual' when strictUrl is true, else 'follow'; 'manual' refuses 3xx). */
  readonly redirect?: 'follow' | 'manual';
  /** Enforce strict HTTPS/no-query/SSRF DNS check on url (default false). */
  readonly strictUrl?: boolean;
  readonly allowLoopback?: boolean;
  readonly lookup?: DnsLookupLike;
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
    if (st.isSymbolicLink() || !st.isFile() || st.size <= 0 || st.size > maxBytes) {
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
  const metaPath = `${partPath}.json`;
  const fileMode = opts.fileMode ?? 0o600;
  const dirMode = opts.dirMode ?? 0o700;
  const keepPartOnError = opts.keepPartOnError ?? true;
  const selfHeal = opts.selfHealOnMismatch ?? true;
  const wantSha256 = (opts.computeSha256 ?? true) || Boolean(opts.expectedSha256);
  const wantSha512 = (opts.computeSha512Sri ?? false) || Boolean(opts.expectedSha512Sri);
  const fetcher = opts.fetch ?? globalThis.fetch;

  const u = new URL(opts.url);
  if (u.protocol !== 'https:' && u.protocol !== 'http:') {
    throw new Fail('bad_url', 400, `unsupported URL scheme: ${u.protocol}`);
  }
  if (opts.strictUrl) {
    const why = strictUrlRefusal(opts.url, { allowLoopback: opts.allowLoopback, label: 'artifact URL' });
    if (why) throw new Fail('url_refused', 400, why);
    if (!(opts.allowLoopback && isLoopbackHost(u.hostname))) {
      await assertPublicDns(u.hostname, opts.lookup, 'url_refused');
    }
  }

  const removePart = async () => {
    await rm(partPath, { force: true }).catch(() => {});
    await rm(metaPath, { force: true }).catch(() => {});
  };

  const abortError = (): unknown => opts.signal?.reason ?? new Fail('cancelled', 499, 'download cancelled');

  const partDir = dirname(partPath);
  const destDir = dirname(opts.dest);
  if (!existsSync(partDir)) await mkdir(partDir, { recursive: true, mode: dirMode });
  if (destDir !== partDir && !existsSync(destDir)) await mkdir(destDir, { recursive: true, mode: dirMode });

  const timeoutSignal = opts.timeoutMs !== undefined ? AbortSignal.timeout(opts.timeoutMs) : undefined;
  const signal = opts.signal && timeoutSignal ? AbortSignal.any([opts.signal, timeoutSignal]) : (opts.signal ?? timeoutSignal);

  const checkAborted = async (): Promise<void> => {
    if (opts.signal?.aborted) {
      if (opts.removePartOnAbort) await removePart();
      throw abortError();
    }
    signal?.throwIfAborted();
  };

  const hashPart = async (): Promise<{ sha256?: string; sha512Sri?: string }> => {
    try {
      await checkAborted();
      const hashes = await hashFileAsync(partPath, wantSha256, wantSha512, signal);
      await checkAborted();
      return hashes;
    } catch (e) {
      if (opts.signal?.aborted) {
        if (opts.removePartOnAbort) await removePart();
        throw abortError();
      }
      throw e;
    }
  };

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

    await checkAborted();
    opts.onVerifying?.(received, totalBytes >= 0 ? totalBytes : received);
    await checkAborted();

    const hashes = streamedHashes ?? (await hashPart());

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

    await checkAborted();
    if (process.platform !== 'win32') await chmod(partPath, fileMode).catch(() => {});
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
    await checkAborted();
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
      res = await fetcher(opts.url, {
        method: 'GET',
        redirect: opts.redirect ?? (opts.strictUrl ? 'manual' : 'follow'),
        headers,
        signal,
      });
    } catch (e) {
      if (opts.signal?.aborted) {
        if (opts.removePartOnAbort) await removePart();
        throw opts.signal.reason ?? new Fail('cancelled', 499, 'download cancelled');
      }
      if (!keepPartOnError) await removePart();
      throw new ArtifactNetworkError(`GET ${shownURL(opts.url)} failed: ${(e as Error).message}`, e);
    }

    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel().catch(() => {});
      if (!keepPartOnError) await removePart();
      throw new Fail('redirect_refused', 502, `redirects are refused for ${shownURL(opts.url)}`);
    }

    const pinned = Boolean(opts.expectedSha256 || opts.expectedSha512Sri);
    // A 416 describes today's remote length. It cannot authenticate an old
    // prefix, even if its length matches. Require a pinned digest for reuse.
    if (res.status === 416 && resumeOffset > 0) {
      await res.body?.cancel().catch(() => {});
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
        await res.body.cancel().catch(() => {});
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
      await res.body?.cancel().catch(() => {});
      if (!keepPartOnError || (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429)) {
        await removePart();
      }
      throw new ArtifactHttpError(res.status, res.statusText, opts.url);
    }

    if (totalBytes > opts.maxBytes || (expectedResponseLen >= 0 && startOffset + expectedResponseLen > opts.maxBytes)) {
      await res.body.cancel().catch(() => {});
      await removePart();
      throw new Fail('too_large', 413, `${shownURL(opts.url)} exceeds ${opts.maxBytes} bytes`);
    }

    // Refuse symlink sitting at partPath before opening for write/append.
    try {
      const st = await lstat(partPath);
      if (st.isSymbolicLink() || !st.isFile()) {
        await rm(partPath, { recursive: true, force: true });
        if (appending) {
          await res.body.cancel().catch(() => {});
          await removePart();
          return { retryFresh: true };
        }
      }
    } catch {
      // does not exist yet
    }

    const etag = res.headers.get('etag') ?? (appending ? existing.meta?.etag : undefined) ?? undefined;
    const lastModified = res.headers.get('last-modified') ?? (appending ? existing.meta?.lastModified : undefined) ?? undefined;
    try {
      await savePartMeta(metaPath, {
        url: opts.url,
        ...(etag ? { etag } : {}),
        ...(lastModified ? { lastModified } : {}),
        ...(totalBytes >= 0 ? { totalBytes } : {}),
        updatedAt: Date.now(),
      });
    } catch (e) {
      await res.body.cancel().catch(() => {});
      throw e;
    }

    const reader = res.body.getReader();
    const h256: Hash | undefined = !appending && wantSha256 ? createHash('sha256') : undefined;
    const h512: Hash | undefined = !appending && wantSha512 ? createHash('sha512') : undefined;
    let fh: FileHandle | undefined;
    let received = startOffset;

    if (appending && startOffset > 0) {
      opts.onProgress?.(startOffset, totalBytes);
    }

    try {
      const openFlags =
        constants.O_WRONLY | constants.O_CREAT | (appending ? constants.O_APPEND : constants.O_TRUNC) | (constants.O_NOFOLLOW ?? 0);
      fh = await open(partPath, openFlags, fileMode);
      for (;;) {
        signal?.throwIfAborted();
        let next: Awaited<ReturnType<typeof reader.read>>;
        try {
          next = await reader.read();
        } catch (e) {
          if (opts.signal?.aborted) throw opts.signal.reason ?? new Fail('cancelled', 499, 'download cancelled');
          throw new ArtifactNetworkError(`GET ${shownURL(opts.url)}: response ended early`, e);
        }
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
        opts.onProgress?.(received, totalBytes);
      }
      await fh.close();
      fh = undefined;
    } catch (e) {
      await reader.cancel().catch(() => {});
      await fh?.close().catch(() => {});
      if (opts.signal?.aborted) {
        if (opts.removePartOnAbort) await removePart();
        throw opts.signal.reason ?? new Fail('cancelled', 499, 'download cancelled');
      }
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

  const first = await runOnce(true);
  if (first.result) return first.result;
  const second = await runOnce(false);
  if (second.result) return second.result;
  throw new ArtifactNetworkError(`GET ${shownURL(opts.url)}: failed after restarting from byte 0`);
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
    logger?: (line: string) => void;
  } = {},
): Promise<{ removed: number }> {
  const nowMs = opts.nowMs ?? Date.now();
  const retentionMs = opts.retentionMs ?? DEFAULT_CACHE_RETENTION_MS;
  const partRetentionMs = opts.partRetentionMs ?? DEFAULT_PART_RETENTION_MS;
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return { removed: 0 };
  }
  let removed = 0;
  for (const name of names) {
    if (opts.keep?.has(name)) continue;
    const p = join(dir, name);
    try {
      const st = await lstat(p);
      const limit = PART_FILE_RE.test(name) ? partRetentionMs : retentionMs;
      if (nowMs - st.mtimeMs <= limit) continue;
      await rm(p, { recursive: true, force: true });
      removed++;
    } catch (e) {
      opts.logger?.(`prune ${name}: ${(e as Error).message}`);
    }
  }
  return { removed };
}
