// Hub-side model download, SHA-256 verification, atomic enable, retention and
// explicit removal manager (docs/features/43-ai-assistant.md).
// Models live in a private 0700 directory under the OS user cache directory
// (<userCacheDir>/<slug>/models/) so multi-hundred-MB weights stay out of NFS
// homes and user backups while maintaining strict ownership/symlink hygiene.
import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  createReadStream,
  createWriteStream,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
  type WriteStream,
} from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { SLUG } from '#shared/lib/brand.ts';
import type { Logger } from '#shared/lib/log.ts';
import { Fail } from '#kernel/fail.ts';
import type { FetchLike } from '../providers/types.ts';
import {
  MODEL_CATALOG,
  RUNTIME_ABI_VERSION,
  type CatalogFile,
  type CatalogModel,
  type ModelCatalogEntry,
  type ModelId,
  type ModelRole,
} from './catalog.ts';

export type { CatalogModel, ModelCatalogEntry };

export type ModelInstallState = 'not_installed' | 'downloading' | 'verifying' | 'installed' | 'error';

export interface ModelStatusView {
  id: ModelId;
  role: ModelRole;
  title: string;
  version: string;
  sizeBytes: number;
  license: string;
  url: string;
  sha256: string;
  state: ModelInstallState;
  receivedBytes?: number;
  totalBytes?: number;
  error?: string;
  installedVersion?: string;
  /** Where the model suits best (completion models: a GPU or the CPU). */
  recommendedFor?: 'gpu' | 'cpu';
}

export interface ModelDownloadEvent {
  type: 'model_download';
  id: ModelId;
  state: ModelInstallState;
  received?: number;
  total?: number;
  error?: string;
}

interface InstalledMeta {
  id: ModelId;
  version: string;
  abi: number;
  sha256: string;
  files: Record<string, string>;
  installedAt: string;
}

interface ActiveRun {
  ac: AbortController;
  state: 'downloading' | 'verifying';
  received: number;
  total: number;
  tmpPaths: string[];
  closeStream?: () => void;
}

export interface ModelManagerOptions {
  /** Override private model directory (tests). */
  modelsDir?: string;
  /** Override catalog entries (tests). */
  catalog?: readonly CatalogModel[];
  fetch?: FetchLike;
  /** Disable outbound network downloads; install only from verified seedDirs. */
  offline?: boolean;
  /** Operator seed directories searched before downloading from upstream. */
  seedDirs?: readonly string[];
  onBroadcast?: (ev: ModelDownloadEvent) => void;
  onBeforeRemove?: (model: ModelCatalogEntry, modelPaths: readonly string[]) => Promise<void> | void;
  logger: Logger;
}

export function defaultModelsDir(): string {
  const home = homedir();
  let cacheBase: string;
  if (process.platform === 'darwin') {
    cacheBase = join(home, 'Library', 'Caches');
  } else if (process.platform === 'win32') {
    cacheBase = process.env.LOCALAPPDATA || join(home, 'AppData', 'Local');
  } else {
    const xdg = process.env.XDG_CACHE_HOME;
    cacheBase = xdg && xdg.startsWith('/') ? xdg : join(home, '.cache');
  }
  return join(cacheBase, SLUG, 'models');
}

function isSafeSegment(s: string): boolean {
  return s.length > 0 && s !== '.' && s !== '..' && !s.includes('/') && !s.includes('\\') && !s.includes('\0');
}

function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = lstatSync(dir);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Fail('io', 500, 'model directory is unsafe');
  }
  if (process.platform !== 'win32' && (st.mode & 0o777) !== 0o700) {
    chmodSync(dir, 0o700);
  }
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

function writeChunkSafe(ws: WriteStream, chunk: Uint8Array, getErr: () => Error | null): Promise<void> {
  const existing = getErr();
  if (existing) return Promise.reject(existing);
  if (ws.write(chunk)) {
    const after = getErr();
    return after ? Promise.reject(after) : Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    const onDrain = () => {
      ws.off('error', onErr);
      ws.off('close', onClose);
      const err = getErr();
      if (err) reject(err);
      else resolve();
    };
    const onErr = (err: Error) => {
      ws.off('drain', onDrain);
      ws.off('close', onClose);
      reject(err);
    };
    const onClose = () => {
      ws.off('drain', onDrain);
      ws.off('error', onErr);
      reject(getErr() ?? new Error('write stream closed'));
    };
    ws.once('drain', onDrain);
    ws.once('error', onErr);
    ws.once('close', onClose);
  });
}

function finishStreamSafe(ws: WriteStream, getErr: () => Error | null): Promise<void> {
  const existing = getErr();
  if (existing) return Promise.reject(existing);
  return new Promise<void>((resolve, reject) => {
    const onFinish = () => {
      ws.off('error', onErr);
      const err = getErr();
      if (err) reject(err);
      else resolve();
    };
    const onErr = (err: Error) => {
      ws.off('finish', onFinish);
      reject(err);
    };
    ws.once('finish', onFinish);
    ws.once('error', onErr);
    ws.end();
  });
}

export class ModelManager {
  readonly dir: string;
  private readonly catalog: readonly CatalogModel[];
  private readonly doFetch: FetchLike;
  private readonly offline: boolean;
  private readonly seedDirs: readonly string[];
  private readonly onBroadcast?: (ev: ModelDownloadEvent) => void;
  private readonly onBeforeRemove?: (model: ModelCatalogEntry, paths: readonly string[]) => Promise<void> | void;
  private readonly logger: Logger;

  /** At most one active download per model id. */
  private readonly active = new Map<ModelId, ActiveRun>();
  private readonly lastErrors = new Map<ModelId, string>();

  constructor(o: ModelManagerOptions) {
    this.dir = o.modelsDir ?? defaultModelsDir();
    this.catalog = o.catalog ?? MODEL_CATALOG;
    this.doFetch = o.fetch ?? ((u, init) => fetch(u, init));
    this.offline = Boolean(o.offline);
    this.seedDirs = (o.seedDirs ?? []).filter((d) => Boolean(d && d.trim()));
    this.onBroadcast = o.onBroadcast;
    this.onBeforeRemove = o.onBeforeRemove;
    this.logger = o.logger;
  }

  private spec(id: string): CatalogModel | undefined {
    return this.catalog.find((m) => m.id === id);
  }

  private metaPath(id: ModelId): string {
    return join(this.dir, id, 'installed.json');
  }

  private seedCandidates(m: CatalogModel, f: CatalogFile): string[] {
    const out: string[] = [];
    for (const root of this.seedDirs) {
      out.push(join(root, m.id, m.version, f.filename));
      out.push(join(root, m.id, f.filename));
      out.push(join(root, f.filename));
    }
    return out;
  }

  private hasAllSeedCandidates(m: CatalogModel): boolean {
    if (this.seedDirs.length === 0) return false;
    return m.files.every((f) => this.seedCandidates(m, f).some((p) => isRegularNonSymlink(p)));
  }

  private readInstalled(id: ModelId): InstalledMeta | undefined {
    const spec = this.spec(id);
    if (!spec) return undefined;
    const modelDir = join(this.dir, id);
    const p = this.metaPath(id);
    if (!isDirNonSymlink(this.dir) || !isDirNonSymlink(modelDir) || !isRegularNonSymlink(p)) return undefined;
    try {
      const meta = JSON.parse(readFileSync(p, 'utf8')) as InstalledMeta;
      // Only retain installed models whose ABI matches the current runtime ABI.
      if (meta.id !== id || typeof meta.abi !== 'number' || !Number.isInteger(meta.abi) || meta.abi !== RUNTIME_ABI_VERSION) {
        return undefined;
      }
      if (typeof meta.version !== 'string' || !isSafeSegment(meta.version)) return undefined;
      const verDir = join(modelDir, meta.version);
      if (!isDirNonSymlink(verDir)) return undefined;
      if (!meta.files || typeof meta.files !== 'object' || Array.isArray(meta.files)) return undefined;
      // Every file declared by the catalog spec must exist as a safe regular non-symlink file.
      for (const f of spec.files) {
        const rel = meta.files[f.key];
        if (typeof rel !== 'string' || !isSafeSegment(rel)) return undefined;
        if (!isRegularNonSymlink(join(verDir, rel))) return undefined;
      }
      // Every entry recorded in meta.files must also be safe and non-symlink.
      for (const rel of Object.values(meta.files)) {
        if (typeof rel !== 'string' || !isSafeSegment(rel)) return undefined;
        if (!isRegularNonSymlink(join(verDir, rel))) return undefined;
      }
      return meta;
    } catch {
      return undefined;
    }
  }

  /** Returns the resolved on-disk file path for role/fileKey when installed and compatible. */
  installedFile(id: ModelId, fileKey = 'main'): { path: string; version: string } | undefined {
    const meta = this.readInstalled(id);
    const rel = meta?.files[fileKey];
    if (!meta || !rel) return undefined;
    return { path: join(this.dir, id, meta.version, rel), version: meta.version };
  }

  list(): ModelStatusView[] {
    return this.catalog.map((m) => {
      const run = this.active.get(m.id);
      const installed = this.readInstalled(m.id);
      const err = this.lastErrors.get(m.id);
      const state: ModelInstallState = run ? run.state : installed ? 'installed' : err ? 'error' : 'not_installed';
      return {
        id: m.id,
        role: m.role,
        title: m.title,
        ...(m.recommendedFor ? { recommendedFor: m.recommendedFor } : {}),
        version: m.version,
        sizeBytes: m.sizeBytes,
        license: m.license,
        url: m.files[0]?.url ?? '',
        sha256: m.files[0]?.sha256 ?? '',
        state,
        ...(run ? { receivedBytes: run.received, totalBytes: run.total } : {}),
        ...(installed ? { installedVersion: installed.version } : {}),
        ...(state === 'error' && err ? { error: err } : {}),
      };
    });
  }

  /** Starts downloading (or seeding) & verifying model id in the background (single-flight per id). */
  startInstall(id: string): ModelStatusView {
    const m = this.spec(id);
    if (!m) throw new Fail('not_found', 404, `unknown model: ${id}`);
    if (m.files.some((f) => !/^[a-f0-9]{64}$/.test(f.sha256))) {
      throw new Fail('not_configured', 503, `model ${m.id} digest is not pinned yet`);
    }
    if (this.active.has(m.id)) {
      throw new Fail('already_downloading', 409, `model ${m.id} is already downloading`);
    }
    if (this.offline && !this.hasAllSeedCandidates(m)) {
      throw new Fail('offline', 503, `model ${m.id} is unavailable offline (no matching seed file)`);
    }

    ensurePrivateDir(this.dir);
    ensurePrivateDir(join(this.dir, '.tmp'));
    this.lastErrors.delete(m.id);

    const ac = new AbortController();
    const total = m.files.reduce((sum, f) => sum + f.sizeBytes, 0);
    const run: ActiveRun = { ac, state: 'downloading', received: 0, total, tmpPaths: [] };
    this.active.set(m.id, run);
    this.emit({ type: 'model_download', id: m.id, state: 'downloading', received: 0, total });

    void this.performDownload(m, run);
    return this.list().find((x) => x.id === m.id)!;
  }

  private emit(ev: ModelDownloadEvent): void {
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

  private async tryInstallFromSeed(m: CatalogModel, f: CatalogFile, dst: string, run: ActiveRun): Promise<boolean> {
    const maxAllowed = Math.max(f.sizeBytes + (16 << 20), Math.ceil(f.sizeBytes * 1.05));
    for (const candidate of this.seedCandidates(m, f)) {
      if (!isRegularNonSymlink(candidate)) continue;
      run.ac.signal.throwIfAborted();
      const ws = createWriteStream(dst, { mode: 0o600 });
      let streamErr: Error | null = null;
      ws.on('error', (err) => {
        streamErr = err;
      });
      const rs = createReadStream(candidate);
      run.closeStream = () => {
        rs.destroy();
        ws.destroy();
      };
      const hash = createHash('sha256');
      let fileBytes = 0;
      const beforeReceived = run.received;
      try {
        for await (const raw of rs) {
          run.ac.signal.throwIfAborted();
          const chunk = raw as Buffer;
          fileBytes += chunk.byteLength;
          run.received += chunk.byteLength;
          if (fileBytes > maxAllowed) {
            throw new Fail('too_large', 413, 'seed model exceeded pinned size limit');
          }
          hash.update(chunk);
          await writeChunkSafe(ws, chunk, () => streamErr);
        }
        await finishStreamSafe(ws, () => streamErr);
        run.closeStream = undefined;
        if (process.platform !== 'win32') chmodSync(dst, 0o600);
        const digest = hash.digest('hex');
        if (digest === f.sha256) return true;
        // Seed digest did not match pinned SHA-256: rewind progress and try next source.
        run.received = beforeReceived;
        rmSync(dst, { force: true });
      } catch (e) {
        run.closeStream = undefined;
        rs.destroy();
        ws.destroy();
        rmSync(dst, { force: true });
        run.received = beforeReceived;
        if (run.ac.signal.aborted) throw e;
      }
    }
    return false;
  }

  private async performDownload(m: CatalogModel, run: ActiveRun): Promise<void> {
    const nonce = randomBytes(6).toString('hex');
    const stageDir = join(this.dir, '.tmp', `${m.id}-${nonce}`);
    run.tmpPaths.push(stageDir);
    let lastEmit = 0;

    try {
      ensurePrivateDir(stageDir);
      const fileMap: Record<string, string> = {};

      for (const f of m.files) {
        run.ac.signal.throwIfAborted();
        if (!isSafeSegment(f.filename)) throw new Fail('io', 500, 'invalid model filename');
        run.state = 'downloading';
        const dst = join(stageDir, f.filename);

        // Prefer verified local seed file before hitting upstream network.
        const seeded = await this.tryInstallFromSeed(m, f, dst, run);
        if (seeded) {
          run.state = 'verifying';
          if (this.active.get(m.id) === run) {
            this.emit({ type: 'model_download', id: m.id, state: 'verifying', received: run.received, total: run.total });
          }
          fileMap[f.key] = f.filename;
          continue;
        }
        if (this.offline) {
          throw new Fail('offline', 503, `model ${m.id} is unavailable offline (no verified seed matched)`);
        }

        const res = await this.doFetch(f.url, { method: 'GET', signal: run.ac.signal });
        if (!res.ok || !res.body) {
          throw new Fail('provider_error', 502, `download failed (HTTP ${res.status})`);
        }
        const ws = createWriteStream(dst, { mode: 0o600 });
        let streamErr: Error | null = null;
        ws.on('error', (err) => {
          streamErr = err;
        });
        const hash = createHash('sha256');
        const reader = res.body.getReader();
        run.closeStream = () => {
          ws.destroy();
          void reader.cancel().catch(() => {});
        };
        let fileBytes = 0;
        const maxAllowed = Math.max(f.sizeBytes + (16 << 20), Math.ceil(f.sizeBytes * 1.05));

        try {
          for (;;) {
            run.ac.signal.throwIfAborted();
            const { done, value } = await reader.read();
            if (done) break;
            fileBytes += value.byteLength;
            run.received += value.byteLength;
            if (fileBytes > maxAllowed) {
              throw new Fail('too_large', 413, 'downloaded model exceeded pinned size limit');
            }
            hash.update(value);
            await writeChunkSafe(ws, value, () => streamErr);
            const now = Date.now();
            if (now - lastEmit >= 250 && this.active.get(m.id) === run) {
              lastEmit = now;
              this.emit({ type: 'model_download', id: m.id, state: 'downloading', received: run.received, total: run.total });
            }
          }
          await finishStreamSafe(ws, () => streamErr);
          if (process.platform !== 'win32') chmodSync(dst, 0o600);
        } catch (e) {
          ws.destroy();
          await reader.cancel().catch(() => {});
          throw e;
        } finally {
          run.closeStream = undefined;
        }

        run.state = 'verifying';
        if (this.active.get(m.id) === run) {
          this.emit({ type: 'model_download', id: m.id, state: 'verifying', received: run.received, total: run.total });
        }
        const digest = hash.digest('hex');
        if (digest !== f.sha256) {
          throw new Fail('checksum_mismatch', 502, `SHA-256 mismatch for ${f.filename}`);
        }
        fileMap[f.key] = f.filename;
      }

      if (run.ac.signal.aborted || this.active.get(m.id) !== run) {
        throw new Fail('cancelled', 499, 'download cancelled');
      }

      // Atomic enable: move verified version dir into place, then atomically replace installed.json.
      const modelRoot = join(this.dir, m.id);
      ensurePrivateDir(modelRoot);
      const targetVerDir = join(modelRoot, m.version);
      if (existsSync(targetVerDir)) rmSync(targetVerDir, { recursive: true, force: true });
      renameSync(stageDir, targetVerDir);
      run.tmpPaths.length = 0;

      const meta: InstalledMeta = {
        id: m.id,
        version: m.version,
        abi: m.abi,
        sha256: m.files[0]!.sha256,
        files: fileMap,
        installedAt: new Date().toISOString(),
      };
      const tmpMeta = join(modelRoot, `.installed-${nonce}.json`);
      writeFileSync(tmpMeta, JSON.stringify(meta, null, 2) + '\n', { mode: 0o600 });
      if (process.platform !== 'win32') chmodSync(tmpMeta, 0o600);
      renameSync(tmpMeta, this.metaPath(m.id));

      if (this.active.get(m.id) === run) {
        this.active.delete(m.id);
        this.emit({ type: 'model_download', id: m.id, state: 'installed', received: run.total, total: run.total });
      }
    } catch (e) {
      run.closeStream?.();
      run.closeStream = undefined;
      this.cleanupTmp(run.tmpPaths);
      const stillCurrent = this.active.get(m.id) === run;
      if (stillCurrent) this.active.delete(m.id);
      if (run.ac.signal.aborted || !stillCurrent) {
        if (stillCurrent) this.emit({ type: 'model_download', id: m.id, state: 'not_installed' });
        return;
      }
      const code = e instanceof Fail ? e.code : 'provider_error';
      this.lastErrors.set(m.id, code);
      this.logger(`ai model ${m.id}: download failed (${code})`);
      this.emit({ type: 'model_download', id: m.id, state: 'error', error: code });
    }
  }

  /** Cancels an active download and cleans temporary files. */
  cancelInstall(id: string): boolean {
    const m = this.spec(id);
    if (!m) throw new Fail('not_found', 404, `unknown model: ${id}`);
    const run = this.active.get(m.id);
    if (!run) return false;
    this.active.delete(m.id);
    run.ac.abort();
    run.closeStream?.();
    run.closeStream = undefined;
    this.cleanupTmp(run.tmpPaths);
    this.emit({ type: 'model_download', id: m.id, state: 'not_installed' });
    return true;
  }

  /** Unloads any active worker holding this model and removes its files from disk. */
  async remove(id: string): Promise<boolean> {
    const m = this.spec(id);
    if (!m) throw new Fail('not_found', 404, `unknown model: ${id}`);
    if (this.active.has(m.id)) this.cancelInstall(m.id);
    const meta = this.readInstalled(m.id);
    const paths = meta ? Object.values(meta.files).map((rel) => join(this.dir, m.id, meta.version, rel)) : [];
    const modelRoot = join(this.dir, m.id);
    if ((paths.length > 0 || existsSync(modelRoot)) && this.onBeforeRemove) {
      await this.onBeforeRemove(m, paths);
    }
    if (!existsSync(modelRoot)) return false;
    rmSync(modelRoot, { recursive: true, force: true });
    this.lastErrors.delete(m.id);
    this.emit({ type: 'model_download', id: m.id, state: 'not_installed' });
    return true;
  }

  close(): void {
    for (const run of this.active.values()) {
      run.ac.abort();
      run.closeStream?.();
      this.cleanupTmp(run.tmpPaths);
    }
    this.active.clear();
  }
}
