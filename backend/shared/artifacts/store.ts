// Unified content-verified ArtifactStore (<dataDir>/artifacts/):
//   - Atomic 0600 file activation in 0700 directories
//   - SHA-256 and/or SHA-512 SRI digest verification before activation
//   - lastUsed mtime touching on hits
//   - 14-day retention pruning (pruneUnused) respecting an active keepSet
//   - Persistent manifest-cache.json (0600, atomic via userfile.write) tracking
//     monotonic anti-downgrade `lastSeq` and the latest verified manifest.
import { createHash, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, lstat, mkdir, open, readdir, rename, rm, utimes, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { read as readUserFile, write as writeUserFile } from '#shared/host/userfile.ts';
import type { Logger } from '#shared/lib/log.ts';
import {
  MANIFEST_CHANNELS,
  MANIFEST_VERSION,
  isSafeFilename,
  isValidSha256,
  isValidSha512Sri,
  type DepsManifestV1,
  type ManifestChannel,
} from './manifest.ts';

/** Default retention window for unused cached artifacts: 14 days. */
export const DEFAULT_RETENTION_MS = 14 * 24 * 60 * 60 * 1000;

/** Filename of the verified manifest cache stored inside the artifacts root. */
export const MANIFEST_CACHE_FILE = 'manifest-cache.json';

/** Bounds a single in-memory artifact read/write (128 MiB). */
export const MAX_ARTIFACT_BYTES = 128 << 20;

export interface ExpectedDigest {
  readonly sha256?: string;
  readonly integrity?: string;
}

export interface VerifiedDigestResult {
  readonly ok: true;
  readonly sha256: string;
  readonly integrity: string;
}

export type VerifyDigestResult = VerifiedDigestResult | { readonly ok: false; readonly message: string };

export interface ManifestCacheState {
  readonly version: 1;
  readonly lastSeq: number;
  readonly channel?: ManifestChannel;
  readonly checkedAt?: string;
  readonly keyId?: string;
  readonly rawSha256?: string;
  readonly manifest?: DepsManifestV1;
}

export interface PruneResult {
  readonly removed: string[];
  readonly kept: string[];
}

export interface ArtifactStoreOptions {
  /** Root directory (<dataDir>/artifacts); empty string keeps manifest cache in memory only. */
  readonly rootDir: string;
  readonly logger?: Logger;
  readonly now?: () => number;
}

const SAFE_NAMESPACE_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** Validates a storage namespace (single subdirectory name, no traversal). */
export function isSafeNamespace(ns: string): boolean {
  return SAFE_NAMESPACE_RE.test(ns);
}

/** Computes lowercase hex SHA-256 of bytes. */
export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** Computes Subresource Integrity SHA-512 (`sha512-<base64>`) of bytes. */
export function sha512Sri(bytes: Uint8Array): string {
  return `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
}

/** Verifies bytes against expected SHA-256 and/or SHA-512 SRI digests.
 * At least one digest must be supplied. */
export function verifyArtifactDigest(bytes: Uint8Array, expected: ExpectedDigest): VerifyDigestResult {
  if (!expected.sha256 && !expected.integrity) {
    return { ok: false, message: 'at least one expected digest (sha256 or integrity) is required' };
  }
  if (expected.sha256 !== undefined && !isValidSha256(expected.sha256)) {
    return { ok: false, message: 'expected sha256 is not a valid 64-char lowercase hex digest' };
  }
  if (expected.integrity !== undefined && !isValidSha512Sri(expected.integrity)) {
    return { ok: false, message: 'expected integrity is not a valid sha512 SRI digest' };
  }
  const gotSha256 = sha256Hex(bytes);
  if (expected.sha256 !== undefined && gotSha256 !== expected.sha256) {
    return { ok: false, message: `sha256 mismatch: got ${gotSha256}, expected ${expected.sha256}` };
  }
  const gotIntegrity = sha512Sri(bytes);
  if (expected.integrity !== undefined && gotIntegrity !== expected.integrity) {
    return { ok: false, message: `sha512 integrity mismatch: got ${gotIntegrity}, expected ${expected.integrity}` };
  }
  return { ok: true, sha256: gotSha256, integrity: gotIntegrity };
}

/** Opens a regular file without blocking on FIFOs/devices and reads up to max bytes; null if ENOENT. */
async function readRegularFile(path: string, max: number): Promise<Buffer | null> {
  let fh: FileHandle;
  try {
    fh = await open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOCTTY ?? 0));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
  try {
    const st = await fh.stat();
    if (!st.isFile()) throw new Error(`${path}: not a regular file`);
    if (st.size > max) throw new Error(`${path}: exceeds ${max} bytes`);
    const parts: Buffer[] = [];
    let total = 0;
    for (;;) {
      const chunk = Buffer.allocUnsafe(256 << 10);
      const { bytesRead } = await fh.read(chunk, 0, chunk.length, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > max) throw new Error(`${path}: exceeds ${max} bytes`);
      parts.push(chunk.subarray(0, bytesRead));
    }
    return Buffer.concat(parts, total);
  } finally {
    await fh.close().catch(() => {});
  }
}

async function ensurePrivateDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (process.platform === 'win32') return;
  try {
    const st = await lstat(dir);
    if (st.isDirectory() && st.uid === process.getuid!() && (st.mode & 0o077) !== 0) {
      await chmod(dir, st.mode & 0o700);
    }
  } catch {
    // Non-fatal on filesystems without POSIX perms.
  }
}

function emptyManifestCache(): ManifestCacheState {
  return { version: MANIFEST_VERSION, lastSeq: 0 };
}

export class ArtifactStore {
  readonly rootDir: string;
  private readonly logger?: Logger;
  private readonly now: () => number;
  private memoryCache: ManifestCacheState = emptyManifestCache();

  constructor(o: ArtifactStoreOptions) {
    this.rootDir = o.rootDir;
    this.logger = o.logger;
    this.now = o.now ?? Date.now;
  }

  /** Resolves a validated path inside rootDir/<namespace>/<filename>. */
  pathOf(namespace: string, filename: string): string {
    if (!this.rootDir) throw new Error('artifact store has no rootDir configured');
    if (!isSafeNamespace(namespace)) throw new Error(`unsafe artifact namespace: ${JSON.stringify(namespace)}`);
    if (!isSafeFilename(filename)) throw new Error(`unsafe artifact filename: ${JSON.stringify(filename)}`);
    return join(this.rootDir, namespace, filename);
  }

  /** Path of manifest-cache.json inside rootDir, or empty string in memory-only mode. */
  get manifestCachePath(): string {
    return this.rootDir ? join(this.rootDir, MANIFEST_CACHE_FILE) : '';
  }

  /** Verifies bytes against expected digest(s) before atomically writing (mode 0600)
   * into `<rootDir>/<namespace>/<filename>` and setting lastUsed mtime. */
  async put(
    namespace: string,
    filename: string,
    bytes: Uint8Array,
    expected: ExpectedDigest,
  ): Promise<{ path: string; sha256: string; integrity: string; sizeBytes: number }> {
    if (bytes.byteLength > MAX_ARTIFACT_BYTES) {
      throw new Error(`artifact ${filename} exceeds ${MAX_ARTIFACT_BYTES} bytes`);
    }
    const check = verifyArtifactDigest(bytes, expected);
    if (!check.ok) throw new Error(`artifact ${filename} digest refused: ${check.message}`);

    const dest = this.pathOf(namespace, filename);
    const dir = join(this.rootDir, namespace);
    await ensurePrivateDir(this.rootDir);
    await ensurePrivateDir(dir);

    const tmp = join(dir, `.tmp-${filename}-${randomBytes(6).toString('hex')}`);
    let fh: FileHandle | undefined;
    try {
      fh = await open(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
      let off = 0;
      while (off < bytes.byteLength) {
        const { bytesWritten } = await fh.write(bytes, off, bytes.byteLength - off);
        if (bytesWritten <= 0) throw new Error(`short write for ${filename}`);
        off += bytesWritten;
      }
      await fh.sync();
      await fh.close();
      fh = undefined;
      if (process.platform !== 'win32') await chmod(tmp, 0o600);
      const t = new Date(this.now());
      await utimes(tmp, t, t).catch(() => {});
      await rename(tmp, dest);
    } finally {
      if (fh) await fh.close().catch(() => {});
      await rm(tmp, { force: true }).catch(() => {});
    }

    return { path: dest, sha256: check.sha256, integrity: check.integrity, sizeBytes: bytes.byteLength };
  }

  /** Reads a cached artifact, optionally verifying its digest and touching lastUsed on hit.
   * Corrupt artifacts that fail digest verification are deleted and treated as a miss (null). */
  async get(namespace: string, filename: string, expected?: ExpectedDigest): Promise<Buffer | null> {
    const dest = this.pathOf(namespace, filename);
    let buf: Buffer | null;
    try {
      buf = await readRegularFile(dest, MAX_ARTIFACT_BYTES);
    } catch (e) {
      this.logger?.(`artifacts: refusing ${namespace}/${filename}: ${(e as Error).message}`);
      await rm(dest, { force: true }).catch(() => {});
      return null;
    }
    if (!buf) return null;
    if (expected) {
      const check = verifyArtifactDigest(buf, expected);
      if (!check.ok) {
        this.logger?.(`artifacts: discarding corrupt ${namespace}/${filename}: ${check.message}`);
        await rm(dest, { force: true }).catch(() => {});
        return null;
      }
    }
    const t = new Date(this.now());
    await utimes(dest, t, t).catch(() => {});
    return buf;
  }

  /** Marks an existing artifact as recently used (updates atime/mtime). Returns true if present. */
  async touch(namespace: string, filename: string, nowMs = this.now()): Promise<boolean> {
    const dest = this.pathOf(namespace, filename);
    try {
      const st = await lstat(dest);
      if (!st.isFile()) return false;
      const t = new Date(nowMs);
      await utimes(dest, t, t);
      return true;
    } catch {
      return false;
    }
  }

  /** Checks whether a regular file exists at `<namespace>/<filename>` without modifying mtime. */
  async has(namespace: string, filename: string): Promise<boolean> {
    if (!this.rootDir) return false;
    const dest = this.pathOf(namespace, filename);
    try {
      return (await lstat(dest)).isFile();
    } catch {
      return false;
    }
  }

  /** Removes a cached artifact if present. */
  async remove(namespace: string, filename: string): Promise<boolean> {
    if (!this.rootDir) return false;
    const dest = this.pathOf(namespace, filename);
    try {
      await lstat(dest);
      await rm(dest, { force: true });
      return true;
    } catch {
      return false;
    }
  }

  /** Removes cached artifact files older than maxAgeMs (default 14 days) that are not in keepSet.
   * keepSet entries may be either `<namespace>/<filename>` or bare `<filename>`.
   * Never removes `manifest-cache.json`. */
  async pruneUnused(maxAgeMs = DEFAULT_RETENTION_MS, keepSet: ReadonlySet<string> = new Set(), nowMs = this.now()): Promise<PruneResult> {
    const removed: string[] = [];
    const kept: string[] = [];
    if (!this.rootDir) return { removed, kept };

    let topEntries: string[];
    try {
      topEntries = await readdir(this.rootDir);
    } catch {
      return { removed, kept };
    }

    for (const ns of topEntries) {
      if (ns === MANIFEST_CACHE_FILE || ns.startsWith('.')) continue;
      const nsDir = join(this.rootDir, ns);
      let nsStat;
      try {
        nsStat = await lstat(nsDir);
      } catch {
        continue;
      }
      if (!nsStat.isDirectory()) continue;

      let files: string[];
      try {
        files = await readdir(nsDir);
      } catch {
        continue;
      }

      for (const file of files) {
        const full = join(nsDir, file);
        const rel = `${ns}/${file}`;
        let st;
        try {
          st = await lstat(full);
        } catch {
          continue;
        }
        if (!st.isFile()) continue;

        const ageMs = nowMs - st.mtimeMs;
        // Clean up orphaned temporary files older than 1 hour.
        if (file.startsWith('.tmp-')) {
          if (ageMs > 60 * 60 * 1000) {
            await rm(full, { force: true }).catch(() => {});
            removed.push(rel);
          }
          continue;
        }

        if (keepSet.has(rel) || keepSet.has(file) || ageMs <= maxAgeMs) {
          kept.push(rel);
          continue;
        }
        await rm(full, { force: true }).catch(() => {});
        removed.push(rel);
      }
    }

    return { removed, kept };
  }

  /** Reads manifest-cache.json (0600), returning a safe default `{ version: 1, lastSeq: 0 }`
   * when absent or unreadable. */
  readManifestCache(): ManifestCacheState {
    if (!this.rootDir) return this.memoryCache;
    const p = this.manifestCachePath;
    try {
      const { data } = readUserFile(p);
      if (data === null) return emptyManifestCache();
      const raw = JSON.parse(data.toString('utf8')) as Partial<ManifestCacheState>;
      if (raw.version !== MANIFEST_VERSION || typeof raw.lastSeq !== 'number' || !Number.isSafeInteger(raw.lastSeq) || raw.lastSeq < 0) {
        this.logger?.(`artifacts: ignoring invalid ${MANIFEST_CACHE_FILE}`);
        return emptyManifestCache();
      }
      const channel =
        typeof raw.channel === 'string' && (MANIFEST_CHANNELS as readonly string[]).includes(raw.channel)
          ? (raw.channel as ManifestChannel)
          : undefined;
      return {
        version: MANIFEST_VERSION,
        lastSeq: raw.lastSeq,
        ...(channel ? { channel } : {}),
        ...(typeof raw.checkedAt === 'string' ? { checkedAt: raw.checkedAt } : {}),
        ...(typeof raw.keyId === 'string' ? { keyId: raw.keyId } : {}),
        ...(typeof raw.rawSha256 === 'string' && isValidSha256(raw.rawSha256) ? { rawSha256: raw.rawSha256 } : {}),
        ...(raw.manifest && typeof raw.manifest === 'object' ? { manifest: raw.manifest } : {}),
      };
    } catch (e) {
      this.logger?.(`artifacts: reading ${MANIFEST_CACHE_FILE}: ${(e as Error).message}`);
      return emptyManifestCache();
    }
  }

  /** Atomically writes manifest-cache.json (mode 0600 in 0700 dir).
   * Enforces monotonic anti-downgrade: refuses lowering lastSeq below the persisted value. */
  writeManifestCache(next: ManifestCacheState): void {
    const cur = this.readManifestCache();
    if (next.lastSeq < cur.lastSeq) {
      throw new Error(`manifest cache anti-downgrade refusal: seq ${next.lastSeq} < ${cur.lastSeq}`);
    }
    const clean: ManifestCacheState = {
      version: MANIFEST_VERSION,
      lastSeq: next.lastSeq,
      ...(next.channel ? { channel: next.channel } : {}),
      ...(next.checkedAt ? { checkedAt: next.checkedAt } : {}),
      ...(next.keyId ? { keyId: next.keyId } : {}),
      ...(next.rawSha256 ? { rawSha256: next.rawSha256 } : {}),
      ...(next.manifest ? { manifest: next.manifest } : {}),
    };
    if (!this.rootDir) {
      this.memoryCache = clean;
      return;
    }
    writeUserFile(this.manifestCachePath, JSON.stringify(clean, null, 2) + '\n');
  }

  /** Updates only checkedAt in manifest-cache.json without altering lastSeq or manifest. */
  recordCheckedAt(iso = new Date(this.now()).toISOString()): ManifestCacheState {
    const cur = this.readManifestCache();
    const next: ManifestCacheState = { ...cur, checkedAt: iso };
    this.writeManifestCache(next);
    return next;
  }
}
