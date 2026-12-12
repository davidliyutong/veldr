// Hub-managed local AI runtime downloader, SHA-256 verifier, safe archive
// extractor, and lifecycle manager (docs/features/43-ai-assistant.md).
// Mirrors ModelManager's security invariants: private 0700 cache directory
// under <userCacheDir>/<slug>/ai-runtime/<version>/<platform>/, single-flight
// download lock, streaming byte-cap + incremental SHA-256 verification before
// extraction, strict path-traversal and escaping-symlink rejection, atomic
// directory swap, and worker stop hook before removal.
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  createReadStream,
  existsSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { classifySystemError } from '#shared/lib/syserr.ts';
import {
  AI_RUNTIME,
  MAX_AI_RUNTIME_ARCHIVE,
  aiRuntimeUrlOf,
  detectHostAiRuntimePlatform,
  type AiRuntimeArtifact,
  type AiRuntimePlatform,
  type AiRuntimeRelease,
} from '#shared/ai-runtime/manifest.ts';
import { ensurePrivateDirSync, userCacheDir } from '#shared/host/hostdirs.ts';
import { SLUG, env as brandEnv } from '#shared/lib/brand.ts';
import type { Logger } from '#shared/lib/log.ts';
import { Fail } from '#kernel/fail.ts';
import type { FetchLike } from '../providers/types.ts';

const execFileAsync = promisify(execFile);

const LLAMA_WORKER_NAME = process.platform === 'win32' ? `${SLUG}-llama-worker.exe` : `${SLUG}-llama-worker`;
const SPEECH_WORKER_NAME = process.platform === 'win32' ? `${SLUG}-speech-worker.exe` : `${SLUG}-speech-worker`;

export type RuntimeInstallState = 'bundled' | 'installed' | 'downloading' | 'verifying' | 'not_installed' | 'unsupported';

export interface RuntimeInstallStatus {
  platform: string | null;
  supported: boolean;
  version: string;
  state: RuntimeInstallState;
  path?: string;
  sizeBytes?: number;
  received?: number;
  total?: number;
  error?: string;
  canInstall: boolean;
  canRemove: boolean;
}

export interface RuntimeDownloadEvent {
  type: 'runtime_download';
  state: RuntimeInstallState;
  received?: number;
  total?: number;
  error?: string;
}

export interface RuntimeManagerOptions {
  /** Explicit bundled/external AI runtime directory (desktop bundle, CLI flag, or test override). */
  runtimeDir?: string;
  /** Override private user cache root for downloaded runtimes (tests). */
  cacheDir?: string;
  /** Override detected host platform (tests; null simulates musl/unsupported). */
  platform?: AiRuntimePlatform | null;
  /** Override pinned release manifest (tests). */
  release?: AiRuntimeRelease;
  /** Dynamic pinned release resolver (e.g. depsFeature.effectiveAiRuntime). */
  resolveRelease?: () => AiRuntimeRelease;
  /** Operator seed directories searched before downloading from upstream. */
  seedDirs?: readonly string[];
  /** Additional dynamic seed directories (e.g. deps ArtifactStore ai-runtime cache). */
  extraSeedDirs?: () => readonly string[];
  /** Disable outbound network downloads; install only from verified seedDirs. */
  offline?: boolean;
  /** Override fetch implementation (tests). */
  fetch?: FetchLike;
  /** Override max archive byte cap (tests). */
  maxArchiveBytes?: number;
  /** Throttled download progress / state-change broadcast callback. */
  onBroadcast?: (ev: RuntimeDownloadEvent) => void;
  /** Called before deleting an installed runtime so Hub stops llama & speech workers first. */
  onBeforeRemove?: () => Promise<void> | void;
  logger: Logger;
}

interface InstalledRuntimeMeta {
  version: string;
  platform: string;
  archive: string;
  sha256: string;
  installedAt: string;
  files: readonly string[];
  symlinks: Readonly<Record<string, string>>;
}

interface ActiveRuntimeRun {
  ac: AbortController;
  rel: AiRuntimeRelease;
  art: AiRuntimeArtifact;
  state: 'downloading' | 'verifying';
  received: number;
  total: number;
  tmpPaths: string[];
  closeStream?: () => void;
}

export function defaultRuntimeCacheDir(): string {
  return join(userCacheDir(), SLUG, 'ai-runtime');
}

function isSafeSegment(s: string): boolean {
  return s.length > 0 && s !== '.' && s !== '..' && !s.includes('/') && !s.includes('\\') && !s.includes('\0');
}

function ensurePrivateDir(dir: string): void {
  ensurePrivateDirSync(dir, 'AI runtime directory');
}

function isRegularNonSymlink(path: string): boolean {
  try {
    const st = lstatSync(path);
    return !st.isSymbolicLink() && st.isFile();
  } catch {
    return false;
  }
}

function isDirNonSymlink(path: string): boolean {
  try {
    const st = lstatSync(path);
    return !st.isSymbolicLink() && st.isDirectory();
  } catch {
    return false;
  }
}

function hasAnyWorkerBinary(dir: string): boolean {
  return existsSync(join(dir, LLAMA_WORKER_NAME)) || existsSync(join(dir, SPEECH_WORKER_NAME));
}

/** Validates an archive member path before extraction. */
export function assertSafeRuntimeArchiveEntry(rawPath: string, archiveName: string): void {
  const entry = rawPath.replace(/\r$/, '');
  if (!entry) return;
  if (entry.includes('\0')) throw new Fail('provider_error', 502, `${archiveName}: entry contains NUL byte`);
  if (entry.startsWith('/') || entry.startsWith('\\') || /^[A-Za-z]:/.test(entry)) {
    throw new Fail('provider_error', 502, `${archiveName}: absolute entry path is forbidden`);
  }
  const normalized = entry.replaceAll('\\', '/').replace(/^(\.\/)+/, '');
  if (!normalized || normalized === '.') return;
  for (const seg of normalized.split('/')) {
    if (seg === '..') throw new Fail('provider_error', 502, `${archiveName}: path traversal entry is forbidden`);
  }
}

async function execCaptureAsync(cmd: string, args: string[], signal: AbortSignal): Promise<string> {
  const { stdout } = await execFileAsync(cmd, args, {
    encoding: 'utf8',
    maxBuffer: 32 << 20,
    signal,
    windowsHide: true,
  });
  return stdout;
}

/** Windows' own bsdtar (System32, Windows 10 1803 and later), which reads
 * tar.gz and zip and takes drive-letter paths. A tar found earlier in PATH,
 * such as Git's GNU tar, reads `C:\…` as a remote host `C:`. */
const windowsTar = () => join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe');

const lines = (out: string) => out.split(/\r?\n/).filter(Boolean);

async function listArchiveEntriesAsync(archivePath: string, signal: AbortSignal): Promise<string[]> {
  if (process.platform === 'win32') return lines(await execCaptureAsync(windowsTar(), ['-tf', archivePath], signal));
  if (archivePath.endsWith('.zip')) {
    try {
      return lines(await execCaptureAsync('unzip', ['-Z1', archivePath], signal));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
    try {
      return lines(await execCaptureAsync('tar', ['-tf', archivePath], signal));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
    return lines(
      await execCaptureAsync(
        'python3',
        ['-c', 'import sys, zipfile; print("\\n".join(zipfile.ZipFile(sys.argv[1]).namelist()))', archivePath],
        signal,
      ),
    );
  }
  return lines(await execCaptureAsync('tar', ['-tzf', archivePath], signal));
}

async function unpackArchiveToDirAsync(archivePath: string, destDir: string, signal: AbortSignal): Promise<void> {
  if (process.platform === 'win32') {
    await execCaptureAsync(windowsTar(), ['-xf', archivePath, '-C', destDir], signal);
    return;
  }
  if (archivePath.endsWith('.zip')) {
    try {
      await execCaptureAsync('unzip', ['-qo', archivePath, '-d', destDir], signal);
      return;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
    try {
      await execCaptureAsync('tar', ['-xf', archivePath, '-C', destDir], signal);
      return;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
    await execCaptureAsync(
      'python3',
      ['-c', 'import sys, zipfile; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])', archivePath, destDir],
      signal,
    );
    return;
  }
  await execCaptureAsync('tar', ['-xzf', archivePath, '-C', destDir], signal);
}

interface VerifiedTree {
  files: string[];
  symlinks: Record<string, string>;
}

function walkAndHardenExtractedDir(rootDir: string, archiveName: string): VerifiedTree {
  const realRoot = realpathSync(rootDir);
  const files: string[] = [];
  const symlinks: Record<string, string> = {};

  const visit = (dir: string): void => {
    const realDir = realpathSync(dir);
    if (realDir !== realRoot && !realDir.startsWith(realRoot + sep)) {
      throw new Fail('provider_error', 502, `${archiveName}: directory escapes extraction root`);
    }
    for (const entry of readdirSync(dir).sort()) {
      const full = join(dir, entry);
      const rel = relative(rootDir, full).replaceAll('\\', '/');
      const st = lstatSync(full);
      if (st.isDirectory()) {
        if (process.platform !== 'win32') chmodSync(full, 0o700);
        visit(full);
      } else if (st.isFile()) {
        if (process.platform !== 'win32') {
          const execBit = (st.mode & 0o111) !== 0;
          chmodSync(full, execBit ? 0o700 : 0o600);
        }
        files.push(rel);
      } else if (st.isSymbolicLink()) {
        const target = readlinkSync(full);
        if (isAbsolute(target) || target.startsWith('\\') || /^[A-Za-z]:/.test(target)) {
          throw new Fail('provider_error', 502, `${archiveName}: symlink "${rel}" uses an absolute target`);
        }
        const resolved = resolve(dirname(full), target);
        const relFromRoot = relative(rootDir, resolved);
        if (relFromRoot === '..' || relFromRoot.startsWith(`..${sep}`) || isAbsolute(relFromRoot)) {
          throw new Fail('provider_error', 502, `${archiveName}: symlink "${rel}" escapes extraction root`);
        }
        symlinks[rel] = target;
      } else {
        throw new Fail('provider_error', 502, `${archiveName}: unsupported file type at "${rel}"`);
      }
    }
  };

  visit(rootDir);
  return { files, symlinks };
}

function writeAllSync(fd: number, chunk: Uint8Array): void {
  let off = 0;
  while (off < chunk.byteLength) {
    off += writeSync(fd, chunk, off, chunk.byteLength - off);
  }
}

export class RuntimeManager {
  readonly cacheDir: string;
  private readonly explicitRuntimeDir?: string;
  private readonly platform: AiRuntimePlatform | null;
  private readonly staticRelease: AiRuntimeRelease;
  private readonly resolveRelease?: () => AiRuntimeRelease;
  private readonly seedDirs: readonly string[];
  private readonly extraSeedDirs?: () => readonly string[];
  private readonly offline: boolean;
  private readonly doFetch: FetchLike;
  private readonly maxArchiveBytes: number;
  private readonly onBroadcast?: (ev: RuntimeDownloadEvent) => void;
  private readonly onBeforeRemove?: () => Promise<void> | void;
  private readonly logger: Logger;

  private active: ActiveRuntimeRun | null = null;
  private lastError?: string;

  constructor(o: RuntimeManagerOptions) {
    this.cacheDir = o.cacheDir ?? defaultRuntimeCacheDir();
    this.explicitRuntimeDir = o.runtimeDir;
    this.platform = o.platform !== undefined ? o.platform : detectHostAiRuntimePlatform();
    this.staticRelease = o.release ?? AI_RUNTIME;
    this.resolveRelease = o.resolveRelease;
    this.seedDirs = (o.seedDirs ?? []).filter((d) => Boolean(d && d.trim()));
    this.extraSeedDirs = o.extraSeedDirs;
    this.offline = Boolean(o.offline);
    this.doFetch = o.fetch ?? ((u, init) => fetch(u, init));
    this.maxArchiveBytes = o.maxArchiveBytes ?? MAX_AI_RUNTIME_ARCHIVE;
    this.onBroadcast = o.onBroadcast;
    this.onBeforeRemove = o.onBeforeRemove;
    this.logger = o.logger;
  }

  private currentRelease(): AiRuntimeRelease {
    return this.resolveRelease ? this.resolveRelease() : this.staticRelease;
  }

  private allSeedDirs(): string[] {
    const extra = this.extraSeedDirs?.().filter((d) => Boolean(d && d.trim())) ?? [];
    return extra.length > 0 ? [...this.seedDirs, ...extra] : [...this.seedDirs];
  }

  private artifact(rel = this.currentRelease()): AiRuntimeArtifact | undefined {
    return this.platform ? rel.artifacts[this.platform] : undefined;
  }

  private installTargetDir(rel = this.currentRelease()): string | undefined {
    if (!this.platform || !isSafeSegment(rel.version) || !isSafeSegment(this.platform)) return undefined;
    return join(this.cacheDir, rel.version, this.platform);
  }

  private metaPath(rel = this.currentRelease()): string | undefined {
    if (!this.platform || !isSafeSegment(rel.version) || !isSafeSegment(this.platform)) return undefined;
    return join(this.cacheDir, rel.version, `${this.platform}.installed.json`);
  }

  /** Detects a bundled/external AI runtime directory (desktop bundle, explicit
   * runtimeDir, env override, or executable-adjacent directory). Never matches
   * the Hub-managed cache install directory. */
  private bundledDir(): string | undefined {
    const managed = this.installTargetDir();
    const candidates: string[] = [];
    if (this.explicitRuntimeDir !== undefined) {
      if (this.explicitRuntimeDir.trim()) candidates.push(this.explicitRuntimeDir.trim());
    } else {
      const envDir = process.env[brandEnv('AI_RUNTIME_DIR')];
      if (envDir && envDir.trim()) candidates.push(envDir.trim());
      candidates.push(join(dirname(process.execPath), '..', 'lib', SLUG, 'ai-runtime'));
      candidates.push(join(dirname(process.execPath), 'ai-runtime'));
    }
    for (const dir of candidates) {
      if (managed && resolve(dir) === resolve(managed)) continue;
      if (hasAnyWorkerBinary(dir)) return dir;
    }
    return undefined;
  }

  private readInstalled(rel = this.currentRelease()): InstalledRuntimeMeta | undefined {
    const art = this.artifact(rel);
    const targetDir = this.installTargetDir(rel);
    const mp = this.metaPath(rel);
    if (!art || !this.platform || !targetDir || !mp) return undefined;
    const verDir = join(this.cacheDir, rel.version);
    if (!isDirNonSymlink(this.cacheDir) || !isDirNonSymlink(verDir) || !isDirNonSymlink(targetDir) || !isRegularNonSymlink(mp)) {
      return undefined;
    }
    try {
      const meta = JSON.parse(readFileSync(mp, 'utf8')) as InstalledRuntimeMeta;
      if (meta.version !== rel.version || meta.platform !== this.platform || meta.sha256 !== art.sha256) {
        return undefined;
      }
      if (!Array.isArray(meta.files) || meta.files.length === 0) return undefined;
      for (const rel of meta.files) {
        if (typeof rel !== 'string') return undefined;
        assertSafeRuntimeArchiveEntry(rel, meta.archive || art.name);
        if (!isRegularNonSymlink(join(targetDir, rel))) return undefined;
      }
      if (meta.symlinks && typeof meta.symlinks === 'object') {
        for (const [rel, target] of Object.entries(meta.symlinks)) {
          if (typeof rel !== 'string' || typeof target !== 'string') return undefined;
          assertSafeRuntimeArchiveEntry(rel, meta.archive || art.name);
          const full = join(targetDir, rel);
          const st = lstatSync(full);
          if (!st.isSymbolicLink() || readlinkSync(full) !== target) return undefined;
          const resolvedTarget = resolve(dirname(full), target);
          const relFromRoot = relative(targetDir, resolvedTarget);
          if (relFromRoot === '..' || relFromRoot.startsWith(`..${sep}`) || isAbsolute(relFromRoot)) return undefined;
        }
      }
      return meta;
    } catch {
      return undefined;
    }
  }

  /** Returns the active runtime directory (bundled/external takes precedence over Hub-installed). */
  resolvedDir(): string | undefined {
    const rel = this.currentRelease();
    const bundled = this.bundledDir();
    if (bundled) return bundled;
    const installed = this.readInstalled(rel);
    if (installed) return this.installTargetDir(rel);
    return undefined;
  }

  status(): RuntimeInstallStatus {
    const rel = this.currentRelease();
    const art = this.artifact(rel);
    const bundled = this.bundledDir();
    if (bundled) {
      return {
        platform: this.platform,
        supported: true,
        version: rel.version,
        state: 'bundled',
        path: bundled,
        ...(art?.sizeBytes !== undefined ? { sizeBytes: art.sizeBytes } : {}),
        canInstall: false,
        canRemove: false,
      };
    }
    if (this.active) {
      return {
        platform: this.platform,
        supported: true,
        version: this.active.rel.version,
        state: this.active.state,
        ...(this.active.art.sizeBytes !== undefined ? { sizeBytes: this.active.art.sizeBytes } : {}),
        received: this.active.received,
        total: this.active.total,
        canInstall: false,
        canRemove: false,
      };
    }
    const installed = this.readInstalled(rel);
    if (installed) {
      return {
        platform: this.platform,
        supported: true,
        version: rel.version,
        state: 'installed',
        path: this.installTargetDir(rel),
        ...(art?.sizeBytes !== undefined ? { sizeBytes: art.sizeBytes } : {}),
        canInstall: false,
        canRemove: true,
      };
    }
    if (!this.platform || !art) {
      return {
        platform: this.platform,
        supported: false,
        version: rel.version,
        state: 'unsupported',
        canInstall: false,
        canRemove: false,
      };
    }
    return {
      platform: this.platform,
      supported: true,
      version: rel.version,
      state: 'not_installed',
      ...(art.sizeBytes !== undefined ? { sizeBytes: art.sizeBytes } : {}),
      ...(this.lastError ? { error: this.lastError } : {}),
      canInstall: true,
      canRemove: false,
    };
  }

  private seedCandidates(rel: AiRuntimeRelease, platform: AiRuntimePlatform, art: AiRuntimeArtifact): string[] {
    const ext = platform.startsWith('windows-') ? 'zip' : 'tar.gz';
    const brandedName = `${SLUG}-ai-runtime-${platform}.${ext}`;
    const names = art.name === brandedName ? [art.name] : [art.name, brandedName];
    const out: string[] = [];
    for (const root of this.allSeedDirs()) {
      for (const name of names) {
        out.push(join(root, 'ai-runtime', rel.version, name));
        out.push(join(root, 'ai-runtime', name));
        out.push(join(root, name));
      }
    }
    return out;
  }

  private hasSeedCandidate(rel: AiRuntimeRelease, platform: AiRuntimePlatform, art: AiRuntimeArtifact): boolean {
    const dirs = this.allSeedDirs();
    if (dirs.length === 0) return false;
    return this.seedCandidates(rel, platform, art).some((p) => isRegularNonSymlink(p));
  }

  private emit(ev: RuntimeDownloadEvent): void {
    try {
      this.onBroadcast?.(ev);
    } catch {
      // ignore broadcast errors
    }
  }

  private cleanupTmp(paths: readonly string[]): void {
    for (const p of paths) {
      try {
        rmSync(p, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  }

  /** Starts downloading (or seeding), verifying, and extracting the pinned AI runtime. */
  startInstall(): RuntimeInstallStatus {
    if (this.bundledDir()) {
      throw new Fail('conflict', 409, 'AI runtime is already bundled with this installation');
    }
    const rel = this.currentRelease();
    const art = this.artifact(rel);
    if (!this.platform || !art) {
      throw new Fail('unsupported', 400, 'local AI runtime is not supported on this platform');
    }
    if (!/^[a-f0-9]{64}$/.test(art.sha256)) {
      throw new Fail('not_configured', 503, 'AI runtime digest is not pinned');
    }
    if (this.active) {
      throw new Fail('already_downloading', 409, 'AI runtime is already downloading');
    }
    if (this.readInstalled(rel)) {
      return this.status();
    }
    if (this.offline && !this.hasSeedCandidate(rel, this.platform, art)) {
      throw new Fail('offline', 503, 'AI runtime is unavailable offline (no matching seed archive)');
    }

    ensurePrivateDir(this.cacheDir);
    ensurePrivateDir(join(this.cacheDir, '.tmp'));
    this.lastError = undefined;

    const ac = new AbortController();
    const run: ActiveRuntimeRun = {
      ac,
      rel,
      art,
      state: 'downloading',
      received: 0,
      total: art.sizeBytes ?? 0,
      tmpPaths: [],
    };
    this.active = run;
    this.emit({ type: 'runtime_download', state: 'downloading', received: 0, total: run.total });

    void this.performInstall(rel, this.platform, art, run);
    return this.status();
  }

  private async tryCopyFromSeed(
    rel: AiRuntimeRelease,
    platform: AiRuntimePlatform,
    art: AiRuntimeArtifact,
    dst: string,
    run: ActiveRuntimeRun,
  ): Promise<boolean> {
    for (const candidate of this.seedCandidates(rel, platform, art)) {
      let candidateSize = 0;
      try {
        const st = lstatSync(candidate);
        if (st.isSymbolicLink() || !st.isFile()) continue;
        candidateSize = st.size;
      } catch {
        continue;
      }
      run.ac.signal.throwIfAborted();
      if (art.sizeBytes === undefined && candidateSize > 0) {
        run.total = candidateSize;
      }
      let fd: number | undefined = openSync(dst, 'w', 0o600);
      const rs = createReadStream(candidate);
      run.closeStream = () => {
        rs.destroy();
        if (fd !== undefined) {
          try {
            closeSync(fd);
          } catch {
            // already closed
          }
          fd = undefined;
        }
      };
      const hash = createHash('sha256');
      let fileBytes = 0;
      let lastEmit = 0;
      try {
        for await (const raw of rs) {
          run.ac.signal.throwIfAborted();
          const chunk = raw as Buffer;
          fileBytes += chunk.byteLength;
          run.received = fileBytes;
          if (fileBytes > this.maxArchiveBytes) {
            throw new Fail('too_large', 413, 'seed AI runtime archive exceeded size limit');
          }
          hash.update(chunk);
          if (fd === undefined) throw new Error('stream closed');
          writeAllSync(fd, chunk);
          const now = Date.now();
          if (now - lastEmit >= 200 && this.active === run) {
            lastEmit = now;
            this.emit({ type: 'runtime_download', state: 'downloading', received: run.received, total: run.total });
          }
        }
        if (fd !== undefined) {
          closeSync(fd);
          fd = undefined;
        }
        run.closeStream = undefined;
        if (process.platform !== 'win32') chmodSync(dst, 0o600);
        const digest = hash.digest('hex');
        if (digest === art.sha256) return true;
        run.received = 0;
        run.total = art.sizeBytes ?? 0;
        rmSync(dst, { force: true });
      } catch (e) {
        run.closeStream = undefined;
        rs.destroy();
        if (fd !== undefined) {
          try {
            closeSync(fd);
          } catch {
            // ignore
          }
          fd = undefined;
        }
        rmSync(dst, { force: true });
        run.received = 0;
        run.total = art.sizeBytes ?? 0;
        if (run.ac.signal.aborted) throw e;
      }
    }
    return false;
  }

  private async performInstall(
    rel: AiRuntimeRelease,
    platform: AiRuntimePlatform,
    art: AiRuntimeArtifact,
    run: ActiveRuntimeRun,
  ): Promise<void> {
    const nonce = randomBytes(6).toString('hex');
    const ext = platform.startsWith('windows-') ? 'zip' : 'tar.gz';
    const archiveTmp = join(this.cacheDir, '.tmp', `${platform}-${nonce}.${ext}`);
    const stageDir = join(this.cacheDir, '.tmp', `${platform}-extract-${nonce}`);
    run.tmpPaths.push(archiveTmp, stageDir);

    let lastEmit = 0;
    try {
      const seeded = await this.tryCopyFromSeed(rel, platform, art, archiveTmp, run);
      if (!seeded) {
        if (this.offline) {
          throw new Fail('offline', 503, 'AI runtime is unavailable offline (no verified seed matched)');
        }
        const url = aiRuntimeUrlOf(art, rel);
        const res = await this.doFetch(url, { method: 'GET', redirect: 'follow', signal: run.ac.signal });
        if (!res.ok || !res.body) {
          throw new Fail('provider_error', 502, `AI runtime download failed (HTTP ${res.status})`);
        }
        const cl = Number(res.headers.get('content-length') ?? '');
        if (Number.isFinite(cl) && cl > this.maxArchiveBytes) {
          await res.body.cancel().catch(() => {});
          throw new Fail('too_large', 413, 'AI runtime archive exceeded maximum size limit');
        }
        if (Number.isFinite(cl) && cl > 0) run.total = cl;

        let fd: number | undefined = openSync(archiveTmp, 'w', 0o600);
        const hash = createHash('sha256');
        const reader = res.body.getReader();
        run.closeStream = () => {
          void reader.cancel().catch(() => {});
          if (fd !== undefined) {
            try {
              closeSync(fd);
            } catch {
              // ignore
            }
            fd = undefined;
          }
        };
        try {
          for (;;) {
            run.ac.signal.throwIfAborted();
            const { done, value } = await reader.read();
            if (done) break;
            if (!value || value.byteLength === 0) continue;
            run.received += value.byteLength;
            if (run.received > this.maxArchiveBytes) {
              throw new Fail('too_large', 413, 'AI runtime archive exceeded maximum size limit');
            }
            hash.update(value);
            if (fd === undefined) throw new Error('stream closed');
            writeAllSync(fd, value);
            const now = Date.now();
            if (now - lastEmit >= 200 && this.active === run) {
              lastEmit = now;
              this.emit({ type: 'runtime_download', state: 'downloading', received: run.received, total: run.total });
            }
          }
          if (fd !== undefined) {
            closeSync(fd);
            fd = undefined;
          }
          run.closeStream = undefined;
          if (process.platform !== 'win32') chmodSync(archiveTmp, 0o600);
        } catch (e) {
          run.closeStream = undefined;
          void reader.cancel().catch(() => {});
          if (fd !== undefined) {
            try {
              closeSync(fd);
            } catch {
              // ignore
            }
            fd = undefined;
          }
          throw e;
        }

        run.state = 'verifying';
        if (this.active === run) {
          this.emit({ type: 'runtime_download', state: 'verifying', received: run.received, total: run.total });
        }
        const digest = hash.digest('hex');
        if (digest !== art.sha256) {
          throw new Fail('checksum_mismatch', 502, `AI runtime SHA-256 mismatch (got ${digest.slice(0, 12)})`);
        }
      } else {
        run.state = 'verifying';
        if (this.active === run) {
          this.emit({ type: 'runtime_download', state: 'verifying', received: run.received, total: run.total });
        }
      }

      run.ac.signal.throwIfAborted();
      const entries = await listArchiveEntriesAsync(archiveTmp, run.ac.signal);
      for (const e of entries) assertSafeRuntimeArchiveEntry(e, art.name);

      ensurePrivateDir(stageDir);
      await unpackArchiveToDirAsync(archiveTmp, stageDir, run.ac.signal);
      run.ac.signal.throwIfAborted();

      const verified = walkAndHardenExtractedDir(stageDir, art.name);
      if (verified.files.length === 0) {
        throw new Fail('provider_error', 502, 'AI runtime archive contained no files');
      }
      run.ac.signal.throwIfAborted();

      const verDir = join(this.cacheDir, rel.version);
      ensurePrivateDir(verDir);
      const targetDir = this.installTargetDir(rel)!;
      const mp = this.metaPath(rel)!;
      const oldDir = join(verDir, `.${platform}.old.${nonce}`);
      const metaTmp = join(verDir, `.${platform}.installed.${nonce}.tmp`);
      run.tmpPaths.push(metaTmp);

      if (existsSync(targetDir)) renameSync(targetDir, oldDir);
      try {
        renameSync(stageDir, targetDir);
      } catch (err) {
        if (existsSync(oldDir) && !existsSync(targetDir)) renameSync(oldDir, targetDir);
        throw err;
      }
      rmSync(oldDir, { recursive: true, force: true });

      const meta: InstalledRuntimeMeta = {
        version: rel.version,
        platform,
        archive: art.name,
        sha256: art.sha256,
        installedAt: new Date().toISOString(),
        files: verified.files,
        symlinks: verified.symlinks,
      };
      writeFileSync(metaTmp, JSON.stringify(meta, null, 2) + '\n', { mode: 0o600 });
      if (process.platform !== 'win32') chmodSync(metaTmp, 0o600);
      renameSync(metaTmp, mp);
      this.pruneSupersededVersions(rel.version, platform);

      if (this.active === run) {
        this.active = null;
        this.lastError = undefined;
        this.emit({ type: 'runtime_download', state: 'installed', received: run.received, total: run.total });
      }
    } catch (e) {
      const cancelled = run.ac.signal.aborted;
      const sys = classifySystemError(e);
      const code = e instanceof Fail ? e.code : (sys?.code ?? 'provider_error');
      const msg = e instanceof Fail ? e.message : (e as Error).message || 'download failed';
      if (this.active === run) {
        this.active = null;
        if (cancelled) {
          this.lastError = undefined;
          this.emit({ type: 'runtime_download', state: 'not_installed' });
        } else {
          this.lastError = code;
          this.logger(`ai runtime download failed (${platform}, ${code}): ${msg}`);
          this.emit({ type: 'runtime_download', state: 'not_installed', error: code });
        }
      }
    } finally {
      run.closeStream = undefined;
      this.cleanupTmp(run.tmpPaths);
    }
  }

  /** Prunes superseded `<cacheDir>/<otherVersion>/<platform>` directories and
   * metadata (plus now-empty `<otherVersion>` dirs) after activating a new version. */
  private pruneSupersededVersions(activeVersion: string, platform: AiRuntimePlatform): void {
    try {
      if (!isDirNonSymlink(this.cacheDir)) return;
      for (const entry of readdirSync(this.cacheDir)) {
        if (entry === activeVersion || entry.startsWith('.')) continue;
        const verDir = join(this.cacheDir, entry);
        if (!isDirNonSymlink(verDir)) continue;
        try {
          rmSync(join(verDir, `${platform}.installed.json`), { force: true });
          rmSync(join(verDir, platform), { recursive: true, force: true });
          if (readdirSync(verDir).length === 0) {
            rmSync(verDir, { recursive: true, force: true });
          }
        } catch {
          // best-effort cleanup after atomic activation
        }
      }
    } catch {
      // non-fatal
    }
  }

  /** Cancels an active download if the current release version or platform
   * artifact digest has changed (e.g. after a deps manifest/override update). */
  cancelIfStale(): { cancelled: boolean } {
    const run = this.active;
    if (!run) return { cancelled: false };
    const rel = this.currentRelease();
    const art = this.artifact(rel);
    if (rel.repo === run.rel.repo && rel.version === run.rel.version && art?.name === run.art.name && art?.sha256 === run.art.sha256) {
      return { cancelled: false };
    }
    return this.cancelInstall();
  }

  /** Cancels an active AI runtime download and cleans temporary files. */
  cancelInstall(): { cancelled: boolean } {
    const run = this.active;
    if (!run) return { cancelled: false };
    this.active = null;
    this.lastError = undefined;
    run.ac.abort();
    run.closeStream?.();
    this.cleanupTmp(run.tmpPaths);
    const next = this.status().state;
    const state: RuntimeInstallState = next === 'installed' || next === 'bundled' ? next : 'not_installed';
    this.emit({ type: 'runtime_download', state });
    return { cancelled: true };
  }

  /** Stops workers via onBeforeRemove and removes a Hub-installed AI runtime. */
  async remove(): Promise<{ removed: boolean }> {
    if (this.bundledDir()) {
      throw new Fail('conflict', 409, 'bundled AI runtime cannot be removed');
    }
    if (this.active) this.cancelInstall();

    const rel = this.currentRelease();
    const targetDir = this.installTargetDir(rel);
    const mp = this.metaPath(rel);
    const hadAny = Boolean((targetDir && existsSync(targetDir)) || (mp && existsSync(mp)));
    if (!hadAny) return { removed: false };

    await this.onBeforeRemove?.();
    if (mp) rmSync(mp, { force: true });
    if (targetDir) rmSync(targetDir, { recursive: true, force: true });
    if (isSafeSegment(rel.version)) {
      const verDir = join(this.cacheDir, rel.version);
      try {
        if (isDirNonSymlink(verDir) && readdirSync(verDir).length === 0) {
          rmSync(verDir, { recursive: true, force: true });
        }
      } catch {
        // non-fatal
      }
    }
    this.lastError = undefined;
    this.emit({ type: 'runtime_download', state: 'not_installed' });
    return { removed: true };
  }

  /** Aborts any in-flight download on Hub shutdown. */
  close(): void {
    if (this.active) this.cancelInstall();
  }
}
