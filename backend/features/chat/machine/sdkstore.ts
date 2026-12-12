// Anthropic's Agent SDK on a machine (../claudesdk.ts): the pinned tarball,
// downloaded by the machine (curl or wget, from the URL the hub names) or
// uploaded by the hub, lands in a file beside the versions
// (<data dir>/claude-agent-sdk), which is checked against the pinned
// integrity before anything of it is unpacked; of it only the entry, its
// package.json, license and readme are unpacked, into a directory of their
// own that becomes the version once the entry's SHA-256 is the pinned one
// too. A version unused for SDK_RETENTION_MS goes (housekeeping; a load by
// the chat host and a hub's look both count as a use), and what an
// interrupted install left goes after a day. Everything goes through
// #machine/artifacts.ts: no file or program holds the node's thread.
import { randomBytes } from 'node:crypto';
import { chmod, lstat, mkdir, readFile, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { posix } from 'node:path';
import { isSafeFilename, isValidSemver, isValidSha256, isValidSha512Sri } from '#shared/artifacts/manifest.ts';
import type { Logger } from '#shared/lib/log.ts';
import { digestOf, download, prune, receive, staged, unpack, type ArtifactRoot, type Staged } from '#machine/artifacts.ts';
import { CLAUDE_SDK, MAX_SDK_TARBALL, MAX_SDK_UNPACKED, SDK_DIR, integrityRefusal, sdkDir, type NpmTarball } from '../claudesdk.ts';

/** File in `<base>` naming the active overridden Claude SDK pin (outside `SDK_DIR` so prune() never removes it). */
export const ACTIVE_SDK_PIN_FILE = 'claude-agent-sdk.pin.json';

/** Matches valid npm package names (matching #shared/artifacts/manifest.ts). */
const NPM_PKG_RE = /^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]{1,128}$/;

/** Validates and normalizes a wire/stored SDK pin into a frozen NpmTarball, or undefined when invalid. */
export function normalizeSdkPin(raw: unknown): NpmTarball | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  if (
    typeof r.version !== 'string' ||
    !isValidSemver(r.version) ||
    typeof r.file !== 'string' ||
    !isSafeFilename(r.file) ||
    typeof r.integrity !== 'string' ||
    !isValidSha512Sri(r.integrity) ||
    typeof r.entry !== 'string' ||
    !isSafeFilename(r.entry) ||
    typeof r.entrySha256 !== 'string' ||
    !isValidSha256(r.entrySha256)
  ) {
    return undefined;
  }
  let name = CLAUDE_SDK.name;
  if (r.name !== undefined) {
    if (typeof r.name !== 'string' || r.name.length === 0 || r.name.length > 128 || !NPM_PKG_RE.test(r.name) || r.name.includes('..')) {
      return undefined;
    }
    name = r.name;
  }
  let files: readonly string[] = CLAUDE_SDK.files;
  if (r.files !== undefined) {
    if (
      !Array.isArray(r.files) ||
      r.files.length === 0 ||
      r.files.length > 32 ||
      !r.files.every((f): f is string => typeof f === 'string' && isSafeFilename(f))
    ) {
      return undefined;
    }
    files = Object.freeze([...r.files]);
  }
  return Object.freeze({
    name,
    version: r.version,
    file: r.file,
    integrity: r.integrity,
    entry: r.entry,
    entrySha256: r.entrySha256,
    files,
  });
}

export function sameSdkPin(a: NpmTarball, b: NpmTarball): boolean {
  return (
    a.name === b.name &&
    a.version === b.version &&
    a.file === b.file &&
    a.integrity === b.integrity &&
    a.entry === b.entry &&
    a.entrySha256 === b.entrySha256 &&
    a.files.length === b.files.length &&
    a.files.every((f, i) => f === b.files[i])
  );
}

/** Canonical cache/map key incorporating every field of an NpmTarball pin. */
export function sdkPinKey(pin: NpmTarball): string {
  return JSON.stringify([pin.name, pin.version, pin.file, pin.integrity, pin.entry, pin.entrySha256, pin.files]);
}

/** Records the active overridden SDK pin in `<base>` (or removes it when reverting to `defaultPin`). */
export async function writeActiveSdkPin(base: string, pin: NpmTarball, defaultPin: NpmTarball = CLAUDE_SDK): Promise<void> {
  const dst = posix.join(base, ACTIVE_SDK_PIN_FILE);
  if (sameSdkPin(pin, defaultPin)) {
    await rm(dst, { force: true }).catch(() => {});
    return;
  }
  await mkdir(base, { recursive: true, mode: 0o700 });
  const tmp = `${dst}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    await writeFile(tmp, JSON.stringify(pin) + '\n', { mode: 0o600, flag: 'wx' });
    if (process.platform !== 'win32') await chmod(tmp, 0o600).catch(() => {});
    await rename(tmp, dst);
  } catch (e) {
    await rm(tmp, { force: true }).catch(() => {});
    throw e;
  }
}

/** Reads the active overridden SDK pin from `<base>` if present and valid; else undefined. */
export async function readActiveSdkPin(base: string): Promise<NpmTarball | undefined> {
  const p = posix.join(base, ACTIVE_SDK_PIN_FILE);
  try {
    const st = await lstat(p);
    if (!st.isFile() || st.size > 16 << 10) return undefined;
    return normalizeSdkPin(JSON.parse(await readFile(p, 'utf8')));
  } catch {
    return undefined;
  }
}

const DAY = 24 * 60 * 60_000;
/** A version of the SDK unused this long goes. */
export const SDK_RETENTION_MS = 14 * DAY;
/** What an interrupted install left goes after this long. */
export const SDK_STAGING_MS = DAY;

export interface SdkStoreOptions {
  /** The instance's data directory. */
  base: string;
  logger: Logger;
  /** The pinned tarball (tests pin their own). */
  pin?: NpmTarball;
  /** Bounds a download, the whole of it. */
  downloadMs?: number;
}

/** Whether the entry of t in dir is the pinned one. */
export async function entryOk(dir: string, t: NpmTarball): Promise<boolean> {
  try {
    const p = posix.join(dir, t.entry);
    if (!(await stat(p)).isFile()) return false;
    return (await digestOf(p)) === t.entrySha256;
  } catch {
    return false;
  }
}

/** Shared per-(base, version) install lock across SdkStore instances so
 * concurrent installs with different digests for the same version serialize
 * instead of racing on rename(this.dir, old). Cleaned up when idle. */
const versionLocks = new Map<string, Promise<void>>();

/** The SDK's versions in a machine's data directory. */
export class SdkStore {
  readonly pin: NpmTarball;
  /** The directory of the versions (ArtifactRoot), and the pinned one's. */
  readonly root: ArtifactRoot;
  readonly dir: string;
  private readonly logger: Logger;
  private readonly downloadMs: number;
  private readonly lockKey: string;

  constructor(o: SdkStoreOptions) {
    this.pin = o.pin ?? CLAUDE_SDK;
    this.root = { root: posix.join(o.base, SDK_DIR) };
    this.dir = sdkDir(o.base, this.pin);
    this.logger = o.logger;
    this.downloadMs = o.downloadMs ?? 5 * 60_000;
    this.lockKey = `${posix.normalize(o.base)}\0${this.pin.version}`;
  }

  private locked<T>(fn: () => Promise<T>): Promise<T> {
    const prev = versionLocks.get(this.lockKey) ?? Promise.resolve();
    const run = prev.then(fn);
    const tail = run.then(
      () => {},
      () => {},
    );
    versionLocks.set(this.lockKey, tail);
    void tail.then(() => {
      if (versionLocks.get(this.lockKey) === tail) versionLocks.delete(this.lockKey);
    });
    return run;
  }

  /** Whether the pinned version is there whole; one that is counts as used
   * now. */
  async installed(now = new Date()): Promise<boolean> {
    if (!(await entryOk(this.dir, this.pin))) return false;
    await utimes(this.dir, now, now).catch(() => {});
    return true;
  }

  /** Has the machine download the tarball from url and installs it; a
   * version there already is kept. Whether it was downloaded. */
  fetch(url: string, o: { env: Record<string, string>; signal: AbortSignal }): Promise<boolean> {
    return this.locked(async () => {
      if (await this.installed()) return false;
      const s = await download(this.root, url, { env: o.env, signal: o.signal, max: MAX_SDK_TARBALL, timeoutMs: this.downloadMs });
      try {
        await this.install(s);
      } finally {
        await rm(s.file, { force: true });
      }
      return true;
    });
  }

  /** Installs the tarball the hub sends in chunks. */
  receive(chunks: AsyncIterable<Buffer>): Promise<void> {
    return this.locked(async () => {
      const s = await receive(this.root, chunks, MAX_SDK_TARBALL);
      try {
        await this.install(s);
      } finally {
        await rm(s.file, { force: true });
      }
    });
  }

  /** Checks the staged tarball against the pinned integrity, unpacks what
   * is needed of it beside the versions, and puts it in place of what was
   * there once its entry is the pinned one. */
  private async install(s: Staged, now = new Date()): Promise<void> {
    const why = integrityRefusal(this.pin, await digestOf(s.file, 'sha512', 'base64'));
    if (why) throw new Error(why);
    const tmp = staged(this.root, 'install');
    await mkdir(tmp, { mode: 0o755 });
    try {
      const keep = new Set([...this.pin.files, this.pin.entry]);
      await unpack(s.file, tmp, MAX_SDK_UNPACKED, (rel) => keep.has(rel));
      if (!(await entryOk(tmp, this.pin))) throw new Error(`${this.pin.file}: its ${this.pin.entry} is not the pinned one`);
      await utimes(tmp, now, now);
      const old = staged(this.root, 'old');
      let moved = false;
      try {
        await rename(this.dir, old);
        moved = true;
      } catch {
        // none there
      }
      await rename(tmp, this.dir);
      if (moved) await rm(old, { recursive: true, force: true });
    } finally {
      await rm(tmp, { recursive: true, force: true, maxRetries: 3 });
    }
    this.logger(`chat: installed ${this.pin.name} ${this.pin.version}`);
    await this.prune(now, this.pin.version);
  }

  /** Removes the versions unused for SDK_RETENTION_MS (all but keep) and
   * what interrupted installs left. */
  prune(now: Date, keep = ''): Promise<void> {
    return prune(this.root, keep, now, {
      retentionMs: SDK_RETENTION_MS,
      stagingMs: SDK_STAGING_MS,
      logger: this.logger,
      what: 'chat: the Agent SDK',
    });
  }
}
