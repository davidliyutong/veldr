// Unified content-verified ArtifactStore (<dataDir>/artifacts/):
//   - Atomic 0600 file activation in 0700 directories
//   - SHA-256 and/or SHA-512 SRI digest verification before activation
//   - lastUsed mtime touching on hits
//   - 14-day retention pruning (pruneUnused) respecting an active keepSet
//   - Persistent manifest-cache.json (0600, atomic via userfile.write) tracking
//     monotonic anti-downgrade `lastSeq` and the latest verified manifest.
import { z } from 'zod';
import { createHash, randomBytes } from 'node:crypto';
import { constants, lstatSync } from 'node:fs';
import { chmod, lstat, open, readdir, rename, rm, utimes, unlink, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { ensurePrivateDir, ensurePrivateDirSync } from '#shared/host/hostdirs.ts';
import { openRegular, readHandleMax } from '#shared/host/regular.ts';
import { missing, read as readUserFile, write as writeUserFile, type Sig } from '#shared/host/userfile.ts';
import { artifactBusy, sameArtifact, withArtifactPaths } from './paths.ts';
import { Fail } from '#shared/lib/fail.ts';
import type { Logger } from '#shared/lib/log.ts';
import {
  manifestV1Schema,
  MANIFEST_CHANNELS,
  MAX_MANIFEST_BYTES,
  PINNED_MANIFEST_PUBKEYS,
  verifySignedManifest,
  type ManifestPublicKey,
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

export type VerifyDigestResult = VerifiedDigestResult | { readonly ok: false; readonly mismatch?: true; readonly message: string };

export interface ManifestCacheState {
  readonly version: 1;
  readonly lastSeq: number;
  readonly issue?: 'unverified' | 'invalid';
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
  readonly pubkeys?: readonly ManifestPublicKey[];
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
    return { ok: false, mismatch: true, message: `sha256 mismatch: got ${gotSha256}, expected ${expected.sha256}` };
  }
  const gotIntegrity = sha512Sri(bytes);
  if (expected.integrity !== undefined && gotIntegrity !== expected.integrity) {
    return { ok: false, mismatch: true, message: `sha512 integrity mismatch: got ${gotIntegrity}, expected ${expected.integrity}` };
  }
  return { ok: true, sha256: gotSha256, integrity: gotIntegrity };
}

function emptyManifestCache(): ManifestCacheState {
  return { version: MANIFEST_VERSION, lastSeq: 0 };
}

// The two disk forms deliberately have disjoint payloads. A damaged
// signed envelope must not be interpreted as a legacy parsed manifest.
const cacheHeader = {
  version: z.literal(MANIFEST_VERSION),
  lastSeq: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  checkedAt: z
    .string()
    .refine((s) => Number.isFinite(Date.parse(s)))
    .optional(),
};
const cacheSchema = z.union([
  z.strictObject({
    ...cacheHeader,
    channel: z.enum(MANIFEST_CHANNELS),
    keyId: z.string().min(1),
    rawSha256: z.string().refine(isValidSha256),
    bytes: z.string().min(1),
    signature: z.string().min(1),
  }),
  z.strictObject({
    ...cacheHeader,
    channel: z.enum(MANIFEST_CHANNELS).optional(),
    keyId: z.string().optional(),
    rawSha256: z.string().refine(isValidSha256).optional(),
    manifest: manifestV1Schema.optional(),
  }),
]);

export class ArtifactStore {
  readonly rootDir: string;
  private readonly logger?: Logger;
  private readonly now: () => number;
  private readonly pubkeys: readonly ManifestPublicKey[];
  private snapshot?: Buffer;
  private manifestSig?: Sig;
  private memoryCache: ManifestCacheState = emptyManifestCache();

  constructor(o: ArtifactStoreOptions) {
    this.rootDir = o.rootDir;
    this.pubkeys = o.pubkeys ?? PINNED_MANIFEST_PUBKEYS;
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
    const dest = this.pathOf(namespace, filename);
    // Verify and publish the same bytes across asynchronous file operations.
    const payload = Buffer.from(bytes);
    return withArtifactPaths([dest], undefined, async () => {
      const check = verifyArtifactDigest(payload, expected);
      if (!check.ok) throw new Error('artifact ' + filename + ' digest refused: ' + check.message);

      const dir = join(this.rootDir, namespace);
      await ensurePrivateDir(this.rootDir, 'artifact directory');
      await ensurePrivateDir(dir, 'artifact directory');

      const tmp = join(dir, `.tmp-${filename}-${randomBytes(6).toString('hex')}`);
      let fh: FileHandle | undefined;
      try {
        fh = await open(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
        let off = 0;
        while (off < payload.byteLength) {
          const { bytesWritten } = await fh.write(payload, off, payload.byteLength - off);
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

      return { path: dest, sha256: check.sha256, integrity: check.integrity, sizeBytes: payload.byteLength };
    });
  }

  private async directory(namespace: string) {
    if (!(await lstat(this.rootDir)).isDirectory()) return false;
    return (await lstat(join(this.rootDir, namespace))).isDirectory();
  }

  // Never turn an I/O error into evidence of corruption. Last-use touches
  // belong to the descriptor we verified, even if the name is later reused.
  async get(namespace: string, filename: string, expected?: ExpectedDigest): Promise<Buffer | null> {
    const dest = this.pathOf(namespace, filename);
    return withArtifactPaths([dest], undefined, async () => {
      let fh: FileHandle | undefined;
      try {
        if (!(await this.directory(namespace))) return null;
        const opened = await openRegular(dest, { noFollow: true, setTimes: true });
        fh = opened.fh;
        if (opened.stat.size > MAX_ARTIFACT_BYTES) return null;
        const buf = await readHandleMax(fh, MAX_ARTIFACT_BYTES);
        if (expected) {
          const check = verifyArtifactDigest(buf, expected);
          if (!check.ok) {
            if (check.mismatch) {
              await fh.close();
              fh = undefined;
              if ((await this.directory(namespace)) && sameArtifact(opened.stat, await lstat(dest))) await unlink(dest);
            }
            return null;
          }
        }
        const t = new Date(this.now());
        await fh.utimes(t, t).catch(() => {});
        return buf;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') this.logger?.('artifacts: cannot read ' + namespace + '/' + filename);
        return null;
      } finally {
        await fh?.close().catch(() => {});
      }
    });
  }

  async touch(namespace: string, filename: string, nowMs = this.now()): Promise<boolean> {
    const dest = this.pathOf(namespace, filename);
    return withArtifactPaths([dest], undefined, async () => {
      try {
        if (!(await this.directory(namespace))) return false;
        const { fh } = await openRegular(dest, { noFollow: true, setTimes: true });
        try {
          const t = new Date(nowMs);
          await fh.utimes(t, t);
          return true;
        } finally {
          await fh.close();
        }
      } catch {
        return false;
      }
    });
  }

  async has(namespace: string, filename: string): Promise<boolean> {
    if (!this.rootDir) return false;
    const dest = this.pathOf(namespace, filename);
    try {
      return (await this.directory(namespace)) && (await lstat(dest)).isFile();
    } catch {
      return false;
    }
  }

  async remove(namespace: string, filename: string): Promise<boolean> {
    if (!this.rootDir) return false;
    const dest = this.pathOf(namespace, filename);
    return withArtifactPaths([dest], undefined, async () => {
      try {
        if (!(await this.directory(namespace)) || !(await lstat(dest)).isFile()) return false;
        await unlink(dest);
        return true;
      } catch {
        return false;
      }
    });
  }

  /** Removes cached artifact files older than maxAgeMs (default 14 days) that are not in keepSet.
   * keepSet entries may be either `<namespace>/<filename>` or bare `<filename>`.
   * Never removes `manifest-cache.json`. */
  async pruneUnused(
    maxAgeMs = DEFAULT_RETENTION_MS,
    keepSet: ReadonlySet<string> = new Set(),
    nowMs = this.now(),
    current: () => boolean = () => true,
  ): Promise<PruneResult> {
    const removed: string[] = [];
    const kept: string[] = [];
    if (!this.rootDir) return { removed, kept };

    let topEntries: string[];
    try {
      if (!(await lstat(this.rootDir)).isDirectory()) return { removed, kept };
      topEntries = await readdir(this.rootDir);
    } catch {
      return { removed, kept };
    }

    for (const ns of topEntries) {
      if (!isSafeNamespace(ns)) continue;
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

        const temporary = /^\.tmp-.+-[a-f0-9]{12}$/.test(file);
        if (!temporary && !isSafeFilename(file)) continue;
        const limit = temporary ? 60 * 60_000 : maxAgeMs;
        const protectedFile = () => keepSet.has(rel) || keepSet.has(file);
        if (!Number.isFinite(limit) || nowMs - st.mtimeMs <= limit || protectedFile() || artifactBusy(full)) {
          kept.push(rel);
          continue;
        }
        try {
          const deleted = await withArtifactPaths([full], undefined, async () => {
            if (!(await this.directory(ns))) return false;
            const parent = await lstat(nsDir);
            if (parent.dev !== nsStat.dev || parent.ino !== nsStat.ino) return false;
            const last = await lstat(full);
            if (!last.isFile() || !sameArtifact(st, last) || protectedFile() || !current()) return false;
            await unlink(full);
            return true;
          });
          (deleted ? removed : kept).push(rel);
        } catch {
          kept.push(rel);
        }
      }
    }

    return { removed, kept };
  }

  // Cache the verification result only for byte-identical files. A new
  // store always verifies against this build's non-retired signing keys.
  readManifestCache(): ManifestCacheState {
    if (!this.rootDir) return structuredClone(this.memoryCache);
    const invalid = (): ManifestCacheState => {
      this.manifestSig = undefined;
      return { version: 1, lastSeq: this.memoryCache.lastSeq, issue: 'invalid' };
    };
    try {
      const dir = lstatSync(this.rootDir, { throwIfNoEntry: false });
      if (dir && !dir.isDirectory()) return invalid();
      const loaded = dir
        ? readUserFile(this.manifestCachePath, { private: true, maxBytes: 4 * MAX_MANIFEST_BYTES })
        : { data: null, sig: missing };
      const data = loaded.data;
      if (!data) {
        if (this.memoryCache.lastSeq) return invalid();
        this.manifestSig = loaded.sig;
        return emptyManifestCache();
      }
      if (this.snapshot?.equals(data)) {
        this.manifestSig = loaded.sig;
        return structuredClone(this.memoryCache);
      }
      const raw = cacheSchema.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data)));
      if (raw.lastSeq < this.memoryCache.lastSeq) return invalid();
      const base: ManifestCacheState = {
        version: MANIFEST_VERSION,
        lastSeq: raw.lastSeq,
        ...(typeof raw.checkedAt === 'string' ? { checkedAt: raw.checkedAt } : {}),
      };
      let state: ManifestCacheState;
      if (!('bytes' in raw)) {
        // Older releases retained only parsed JSON. Its sequence is a
        // floor for the next signed check, never a source of active pins.
        if (raw.manifest && (raw.manifest.seq !== raw.lastSeq || (raw.channel && raw.channel !== raw.manifest.channel))) return invalid();
        state = raw.lastSeq ? { ...base, issue: 'unverified' } : base;
      } else {
        const bytes = Buffer.from(raw.bytes, 'base64');
        if (bytes.toString('base64') !== raw.bytes || sha256Hex(bytes) !== raw.rawSha256) return invalid();
        // Expiry affects activation, not the persisted anti-downgrade floor.
        const result = verifySignedManifest(bytes, raw.signature, this.pubkeys, { now: Number.NEGATIVE_INFINITY });
        if (!result.ok) {
          if (result.code !== 'manifest_untrusted' || this.pubkeys.some((k) => k.id === raw.keyId && !k.retired)) return invalid();
          state = { ...base, issue: 'unverified' };
        } else {
          if (result.manifest.seq !== raw.lastSeq || result.manifest.channel !== raw.channel) return invalid();
          state = {
            ...base,
            channel: result.manifest.channel,
            keyId: result.keyId,
            rawSha256: result.rawSha256,
            manifest: result.manifest,
          };
        }
      }
      this.snapshot = data;
      this.manifestSig = loaded.sig;
      this.memoryCache = state;
      return structuredClone(state);
    } catch {
      return invalid();
    }
  }

  /** Only an authenticated payload can advance the sequence or replace pins. */
  acceptManifest(rawJson: Buffer, signature: string, expectedChannel?: ManifestChannel) {
    const current = this.readManifestCache();
    if (current.issue === 'invalid') throw new Fail('manifest_cache_invalid', 409);
    const now = this.now();
    const result = verifySignedManifest(rawJson, signature, this.pubkeys, { now, lastSeq: current.lastSeq, expectedChannel });
    if (!result.ok) throw new Fail(result.code, 422, result.message);
    const { manifest, keyId, rawSha256 } = result;
    const checkedAt = new Date(now).toISOString();
    const header = { version: MANIFEST_VERSION, lastSeq: manifest.seq, channel: manifest.channel, keyId, rawSha256, checkedAt };
    if (this.rootDir) {
      ensurePrivateDirSync(this.rootDir, 'artifact directory');
      const data = Buffer.from(JSON.stringify({ ...header, bytes: rawJson.toString('base64'), signature }) + '\n');
      this.manifestSig = writeUserFile(this.manifestCachePath, data, {
        expected: this.manifestSig ?? missing,
        private: true,
        changed: () => new Fail('manifest_cache_changed', 409, 'manifest cache changed on disk'),
      });
      this.snapshot = data;
    }
    this.memoryCache = { ...header, manifest: structuredClone(manifest) };
    return { manifest, keyId, checkedAt };
  }
}
