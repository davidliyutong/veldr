// @state installed-models | Hub and model storage root | installation, removal or catalog change | compare installed metadata with one catalog | verify continued ownership before dependent removal | Verified model files and installed metadata
// @state-input catalog-selection | Reconcile stored weights against the selected catalog
// Hub-side model download, SHA-256 verification, atomic enable, retention and
// explicit removal manager (docs/features/43-ai-assistant.md).
// Models live in a private 0700 directory under the OS user cache directory
// (<userCacheDir>/<slug>/models/) so multi-hundred-MB weights stay out of NFS
// homes and user backups while maintaining strict ownership/symlink hygiene.
import { Pending } from '../../../../backend/plugin-api/async.ts';
import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  createReadStream,
  createWriteStream,
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
  type WriteStream,
} from 'node:fs';
import { join } from 'node:path';
import { DEFAULT_PART_RETENTION_MS, downloadArtifactResumable, pruneArtifactCache } from '../../../../backend/plugin-api/downloads.ts';
import { ensurePrivateDirSync, userCacheDir } from '../../../../backend/plugin-api/filesystem.ts';
import { SLUG } from '../../../../backend/shared/contracts/brand.ts';
import type { Logger } from '../../../../backend/plugin-api/log.ts';
import { createOutboundFetch } from '../../../../backend/plugin-api/network.ts';
import { classifySystemError } from '../../../../backend/plugin-api/errors.ts';
import { Fail } from '../../../../backend/plugin-api/errors.ts';
import type { FetchLike } from '../providers/types.ts';
import {
  MODEL_CATALOG,
  RUNTIME_ABI_VERSION,
  modelById,
  type CatalogFile,
  type CatalogModel,
  type ModelCatalogEntry,
  type ModelId,
  type ModelRole,
} from '../../../../backend/plugin-api/models.ts';

export type { CatalogModel, ModelCatalogEntry };

import type { ModelInstallState, ModelStatusView } from '../contract.ts';
import { areSpecsCurrent, isSpecCurrent, modelArtifactSpec, type PinnedArtifactSpec } from '../artifact-spec.ts';
export type { ModelInstallState, ModelStatusView };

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
  role?: ModelRole;
  version: string;
  abi: number;
  sha256: string;
  fileSha256s?: Record<string, string>;
  files: Record<string, string>;
  installedAt: string;
}

/** One install: the models it downloads (those the requested model requires
 * and lacks first, then the model), its progress over all of them. */
interface ActiveRun {
  ac: AbortController;
  state: 'downloading' | 'verifying';
  received: number;
  total: number;
  tmpPaths: string[];
  closeStream?: () => void;
  models: readonly CatalogModel[];
  /** The models it stands for, in `active` and its events: those it
   * downloads and the requested one, last. */
  ids: readonly ModelId[];
  /** Pinned catalog specs captured at startInstall for staleness detection. */
  specs: readonly PinnedArtifactSpec[];
}

export interface ModelManagerOptions {
  /** Override private model directory (tests). */
  modelsDir?: string;
  /** Override catalog entries (tests). */
  catalog?: readonly CatalogModel[];
  /** Dynamic catalog resolver (e.g. depsFeature.effectiveModelCatalog). */
  resolveCatalog?: () => readonly CatalogModel[];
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
  return join(userCacheDir(), SLUG, 'models');
}

function isSafeSegment(s: string): boolean {
  return s.length > 0 && s !== '.' && s !== '..' && !s.includes('/') && !s.includes('\\') && !s.includes('\0');
}

function isSafeModelId(s: string): boolean {
  return isSafeSegment(s) && !s.startsWith('.');
}

function isModelRole(v: unknown): v is ModelRole {
  return v === 'fim' || v === 'text' || v === 'asr' || v === 'vad';
}

function ensurePrivateDir(dir: string): void {
  ensurePrivateDirSync(dir, 'model directory');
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
  private readonly installs = new Pending();
  idle() {
    return this.installs.idle();
  }
  readonly dir: string;
  private readonly staticCatalog: readonly CatalogModel[];
  private readonly resolveCatalog?: () => readonly CatalogModel[];
  private readonly doFetch: FetchLike;
  private readonly offline: boolean;
  private readonly seedDirs: readonly string[];
  private readonly onBroadcast?: (ev: ModelDownloadEvent) => void;
  private readonly onBeforeRemove?: (model: ModelCatalogEntry, paths: readonly string[]) => Promise<void> | void;
  private readonly logger: Logger;

  /** At most one active download per model id (an install's every model). */
  private readonly active = new Map<ModelId, ActiveRun>();
  private readonly lastErrors = new Map<ModelId, string>();

  constructor(o: ModelManagerOptions) {
    this.dir = o.modelsDir ?? defaultModelsDir();
    this.staticCatalog = o.catalog ?? MODEL_CATALOG;
    this.resolveCatalog = o.resolveCatalog;
    this.offline = Boolean(o.offline);
    this.doFetch = o.fetch ?? createOutboundFetch({ policy: { kind: 'artifact', offline: this.offline } });
    this.seedDirs = (o.seedDirs ?? []).filter((d) => Boolean(d && d.trim()));
    this.onBroadcast = o.onBroadcast;
    this.onBeforeRemove = o.onBeforeRemove;
    this.logger = o.logger;
  }

  /** Returns the active model catalog entries (dynamic when resolveCatalog is wired). */
  catalogEntries(): readonly CatalogModel[] {
    return this.resolveCatalog ? this.resolveCatalog() : this.staticCatalog;
  }

  spec(id: string): CatalogModel | undefined {
    return this.catalogEntries().find((m) => m.id === id);
  }

  /** The models m requires (catalog.ts `requires`). */
  private requirements(m: CatalogModel, catalog: readonly CatalogModel[]): CatalogModel[] {
    return (m.requires ?? []).map((id) => catalog.find((x) => x.id === id)).filter((r): r is CatalogModel => r !== undefined);
  }

  /** Whether the model and every model it requires are installed. */
  ready(id: ModelId): boolean {
    const catalog = this.catalogEntries();
    const m = catalog.find((x) => x.id === id);
    return !!m && [m, ...this.requirements(m, catalog)].every((x) => this.readInstalled(x) !== undefined);
  }

  /** Whether run is still the install of its models (not cancelled or replaced). */
  private owns(run: ActiveRun): boolean {
    return this.active.get(run.ids[0]!) === run;
  }

  private release(run: ActiveRun): void {
    for (const id of run.ids) if (this.active.get(id) === run) this.active.delete(id);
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

  private readInstalled(spec: CatalogModel): InstalledMeta | undefined {
    const { id } = spec;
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
    const spec = this.spec(id);
    const meta = spec && this.readInstalled(spec);
    const rel = meta?.files[fileKey];
    if (!meta || !rel) return undefined;
    return { path: join(this.dir, id, meta.version, rel), version: meta.version };
  }

  list(): ModelStatusView[] {
    const catalog = this.catalogEntries();
    return catalog.map((m) => this.statusOf(m, catalog));
  }

  private statusOf(m: CatalogModel, catalog: readonly CatalogModel[]): ModelStatusView {
    const run = this.active.get(m.id);
    const installed = this.readInstalled(m);
    const err = this.lastErrors.get(m.id);
    const ready = installed && this.requirements(m, catalog).every((x) => this.readInstalled(x));
    const state: ModelInstallState = run ? run.state : ready ? 'installed' : err ? 'error' : 'not_installed';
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
  }

  /** Whether x is installed at the current catalog spec's version and digest(s). */
  private isInstalledCurrent(x: CatalogModel): boolean {
    const meta = this.readInstalled(x);
    if (!meta) return false;
    if (meta.version !== x.version) return false;
    if (meta.sha256 !== (x.files[0]?.sha256 ?? '')) return false;
    if (meta.fileSha256s && x.files.some((f) => meta.fileSha256s?.[f.key] !== f.sha256)) return false;
    if (x.files.some((f) => meta.files[f.key] !== f.filename)) return false;
    return true;
  }

  /** Starts downloading (or seeding) & verifying model id in the background
   * (single-flight per id), with the models it requires that are missing or
   * outdated relative to the current catalog spec, as one install whose
   * progress covers them all: when only those need updating, only they are
   * downloaded. */
  startInstall(id: string): ModelStatusView {
    const catalog = this.catalogEntries();
    const m = catalog.find((x) => x.id === id);
    if (!m) throw new Fail('not_found', 404, `unknown model: ${id}`);
    const missing = [...this.requirements(m, catalog), m].filter((x) => !this.isInstalledCurrent(x));
    const models = missing.length > 0 ? missing : [m];
    for (const x of models) {
      if (x.files.some((f) => !/^[a-f0-9]{64}$/.test(f.sha256))) {
        throw new Fail('not_configured', 503, `model ${x.id} digest is not pinned yet`);
      }
    }
    const ids = [...new Set([...models.map((x) => x.id), m.id])];
    if (ids.some((x) => this.active.has(x))) {
      throw new Fail('already_downloading', 409, `model ${m.id} is already downloading`);
    }
    const unseeded = this.offline ? models.find((x) => !this.hasAllSeedCandidates(x)) : undefined;
    if (unseeded) {
      throw new Fail('offline', 503, `model ${unseeded.id} is unavailable offline (no matching seed file)`);
    }

    ensurePrivateDir(this.dir);
    ensurePrivateDir(join(this.dir, '.tmp'));
    for (const x of ids) this.lastErrors.delete(x);

    const ac = new AbortController();
    const total = models.reduce((sum, x) => sum + x.files.reduce((n, f) => n + f.sizeBytes, 0), 0);
    const specModels = [...new Map([...models, m].map((x) => [x.id, x])).values()];
    const run: ActiveRun = {
      ac,
      state: 'downloading',
      received: 0,
      total,
      tmpPaths: [],
      models,
      ids,
      specs: specModels.map(modelArtifactSpec),
    };
    for (const x of ids) this.active.set(x, run);
    this.emitRun(run, { state: 'downloading', received: 0, total });

    void this.installs.track(
      pruneArtifactCache(join(this.dir, '.tmp'), {
        partRetentionMs: DEFAULT_PART_RETENTION_MS,
        retentionMs: DEFAULT_PART_RETENTION_MS,
        stagingDirectory: (name) => /^[a-zA-Z0-9_.-]+-[a-f0-9]{12}$/.test(name),
      }),
    );
    void this.installs.track(this.performDownload(run));
    return this.statusOf(m, catalog);
  }

  private emit(ev: ModelDownloadEvent): void {
    try {
      this.onBroadcast?.(ev);
    } catch {
      // ignore broadcast errors
    }
  }

  /** The event of every model the install stands for. */
  private emitRun(run: ActiveRun, ev: Omit<ModelDownloadEvent, 'type' | 'id'>): void {
    for (const id of run.ids) this.emit({ type: 'model_download', id, ...ev });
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

  private async performDownload(run: ActiveRun): Promise<void> {
    const nonce = randomBytes(6).toString('hex');
    let lastEmit = 0;
    const staged: Array<{ m: CatalogModel; stageDir: string; files: Record<string, string> }> = [];

    try {
      for (const m of run.models) {
        const stageDir = join(this.dir, '.tmp', `${m.id}-${nonce}`);
        run.tmpPaths.push(stageDir);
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
            if (this.owns(run)) this.emitRun(run, { state: 'verifying', received: run.received, total: run.total });
            fileMap[f.key] = f.filename;
            continue;
          }
          if (this.offline) {
            throw new Fail('offline', 503, `model ${m.id} is unavailable offline (no verified seed matched)`);
          }

          const maxAllowed = Math.max(f.sizeBytes + (16 << 20), Math.ceil(f.sizeBytes * 1.05));
          const partPath = join(this.dir, '.tmp', `${m.id}-${m.version}-${f.filename}.part`);
          const baseReceived = run.received;

          const dl = await downloadArtifactResumable({
            url: f.url,
            dest: dst,
            partPath,
            maxBytes: maxAllowed,
            expectedSha256: f.sha256,
            fetch: this.doFetch,
            signal: run.ac.signal,
            keepPartOnError: true,
            removePartOnAbort: true,
            fileMode: 0o600,
            dirMode: 0o700,
            onProgress: (fileRecv) => {
              run.received = baseReceived + fileRecv;
              const now = Date.now();
              if (now - lastEmit >= 250 && this.owns(run)) {
                lastEmit = now;
                this.emitRun(run, { state: 'downloading', received: run.received, total: run.total });
              }
            },
            onVerifying: (fileRecv) => {
              run.received = baseReceived + fileRecv;
              run.state = 'verifying';
              if (this.owns(run)) this.emitRun(run, { state: 'verifying', received: run.received, total: run.total });
            },
          });
          run.received = baseReceived + dl.bytes;
          fileMap[f.key] = f.filename;
        }
        staged.push({ m, stageDir, files: fileMap });
      }

      if (run.ac.signal.aborted || !this.owns(run)) {
        throw new Fail('cancelled', 499, 'download cancelled');
      }

      // Every model verified: enable each (those required first).
      for (const { m, stageDir, files } of staged) {
        this.activate(m, stageDir, files, nonce);
        run.tmpPaths.splice(run.tmpPaths.indexOf(stageDir), 1);
      }

      if (this.owns(run)) {
        this.release(run);
        this.emitRun(run, { state: 'installed', received: run.total, total: run.total });
      }
    } catch (e) {
      run.closeStream?.();
      run.closeStream = undefined;
      this.cleanupTmp(run.tmpPaths);
      const stillCurrent = this.owns(run);
      if (stillCurrent) this.release(run);
      if (run.ac.signal.aborted || !stillCurrent) {
        if (stillCurrent) this.emitRun(run, { state: 'not_installed' });
        return;
      }
      const sys = classifySystemError(e);
      const code = e instanceof Fail ? e.code : (sys?.code ?? 'provider_error');
      for (const id of run.ids) this.lastErrors.set(id, code);
      this.logger(`ai model ${run.ids.join(' + ')}: download failed (${code}): ${(e as Error)?.message ?? String(e)}`);
      this.emitRun(run, { state: 'error', error: code });
    }
  }

  /** Atomic enable: moves the verified version dir into place, atomically
   * replaces installed.json, and prunes superseded version directories. */
  private activate(m: CatalogModel, stageDir: string, files: Record<string, string>, nonce: string): void {
    const modelRoot = join(this.dir, m.id);
    ensurePrivateDir(modelRoot);
    const targetVerDir = join(modelRoot, m.version);
    if (existsSync(targetVerDir)) rmSync(targetVerDir, { recursive: true, force: true });
    renameSync(stageDir, targetVerDir);

    const meta: InstalledMeta = {
      id: m.id,
      role: m.role,
      version: m.version,
      abi: m.abi,
      sha256: m.files[0]!.sha256,
      fileSha256s: Object.fromEntries(m.files.map((f) => [f.key, f.sha256])),
      files,
      installedAt: new Date().toISOString(),
    };
    const tmpMeta = join(modelRoot, `.installed-${nonce}.json`);
    writeFileSync(tmpMeta, JSON.stringify(meta, null, 2) + '\n', { mode: 0o600 });
    if (process.platform !== 'win32') chmodSync(tmpMeta, 0o600);
    renameSync(tmpMeta, this.metaPath(m.id));
    this.pruneSupersededVersions(modelRoot, m.version);
  }

  private pruneSupersededVersions(modelRoot: string, activeVersion: string): void {
    try {
      for (const entry of readdirSync(modelRoot)) {
        if (entry === activeVersion || entry === 'installed.json' || entry.startsWith('.')) continue;
        const full = join(modelRoot, entry);
        try {
          if (isDirNonSymlink(full)) rmSync(full, { recursive: true, force: true });
        } catch {
          // best-effort cleanup after atomic activation
        }
      }
    } catch {
      // non-fatal
    }
  }

  /** Reads `<dir>/<id>/installed.json` without requiring `id` to exist in the
   * current catalog (used to unload and remove models stranded by catalog rollback). */
  private readInstalledRaw(id: ModelId): { meta?: InstalledMeta; paths: string[] } {
    const modelDir = join(this.dir, id);
    const p = this.metaPath(id);
    if (!isDirNonSymlink(this.dir) || !isDirNonSymlink(modelDir) || !isRegularNonSymlink(p)) {
      return { paths: [] };
    }
    try {
      const meta = JSON.parse(readFileSync(p, 'utf8')) as Partial<InstalledMeta>;
      if (!meta || typeof meta !== 'object' || meta.id !== id) return { paths: [] };
      const paths: string[] = [];
      if (typeof meta.version === 'string' && isSafeSegment(meta.version) && !meta.version.startsWith('.')) {
        const verDir = join(modelDir, meta.version);
        if (isDirNonSymlink(verDir) && meta.files && typeof meta.files === 'object' && !Array.isArray(meta.files)) {
          for (const rel of Object.values(meta.files)) {
            if (typeof rel !== 'string' || !isSafeSegment(rel)) continue;
            const full = join(verDir, rel);
            if (isRegularNonSymlink(full)) paths.push(full);
          }
        }
      }
      return { meta: meta as InstalledMeta, paths };
    } catch {
      return { paths: [] };
    }
  }

  private abortRun(run: ActiveRun, catalog = this.catalogEntries()): void {
    this.release(run);
    run.ac.abort();
    run.closeStream?.();
    run.closeStream = undefined;
    this.cleanupTmp(run.tmpPaths);
    for (const id of run.ids) {
      const m = catalog.find((x) => x.id === id);
      const ready = Boolean(m && [m, ...this.requirements(m, catalog)].every((x) => this.readInstalled(x) !== undefined));
      this.emit({ type: 'model_download', id, state: ready ? 'installed' : 'not_installed' });
    }
  }

  /** Cancels any active download whose in-flight catalog spec(s) no longer match
   * the current catalog (e.g. after a deps manifest/override update). */
  cancelIfStale(): ModelId[] {
    if (this.active.size === 0) return [];
    const catalog = this.catalogEntries();
    const byId = new Map(catalog.map((m) => [m.id, modelArtifactSpec(m)]));
    const cancelled: ModelId[] = [];
    for (const run of new Set(this.active.values())) {
      if (areSpecsCurrent(run.specs, (id) => byId.get(id))) continue;
      this.abortRun(run, catalog);
      cancelled.push(...run.ids);
    }
    return cancelled;
  }

  /** Cancels an active download and cleans temporary files. Works even if a
   * dynamic catalog rollback removed `id` from `catalogEntries()` mid-download. */
  cancelInstall(id: string): boolean {
    if (!isSafeModelId(id)) throw new Fail('not_found', 404, `unknown model: ${id}`);
    const run = this.active.get(id);
    if (!run) {
      if (!this.spec(id)) throw new Fail('not_found', 404, `unknown model: ${id}`);
      return false;
    }
    this.abortRun(run);
    return true;
  }

  /** Unloads any active worker holding this model and removes its files from
   * disk, with the models it requires that no other installed model requires.
   * Also removes installed directories or active downloads whose id was removed
   * by a dynamic catalog rollback. */
  async remove(id: string): Promise<boolean> {
    if (!isSafeModelId(id)) throw new Fail('not_found', 404, `unknown model: ${id}`);
    const catalog = this.catalogEntries();
    const m = catalog.find((x) => x.id === id);
    if (m) {
      const removed = await this.removeOne(m);
      for (const r of this.requirements(m, catalog)) {
        // A replacement catalog or a new install can acquire the same id
        // during either unload. Only collect an unchanged, unused requirement.
        const unused = () => {
          const current = this.catalogEntries();
          const currentSpec = current.find((x) => x.id === r.id);
          if (this.active.has(r.id) || !isSpecCurrent(modelArtifactSpec(r), currentSpec && modelArtifactSpec(currentSpec))) return false;
          return !current.some((o) => o.requires?.includes(r.id) && (this.active.has(o.id) || this.readInstalled(o)));
        };
        if (unused()) await this.removeOne(r, unused);
      }
      return removed;
    }

    const activeRun = this.active.get(id);
    const activeModel = activeRun?.models.find((x) => x.id === id);
    const modelRoot = join(this.dir, id);
    const onDisk = isDirNonSymlink(this.dir) && isDirNonSymlink(modelRoot);
    if (!activeRun && !onDisk) {
      throw new Fail('not_found', 404, `unknown model: ${id}`);
    }
    if (this.active.has(id)) this.cancelInstall(id);
    const { meta, paths } = onDisk ? this.readInstalledRaw(id) : { meta: undefined, paths: [] };
    const role = isModelRole(meta?.role) ? meta.role : (activeModel?.role ?? modelById(id)?.role);
    if ((paths.length > 0 || onDisk) && this.onBeforeRemove && role) {
      const entry: ModelCatalogEntry = activeModel ?? {
        id,
        role,
        title: id,
        version: typeof meta?.version === 'string' ? meta.version : '',
        abi: typeof meta?.abi === 'number' ? meta.abi : RUNTIME_ABI_VERSION,
        sizeBytes: 0,
        license: '',
        files: [],
      };
      await this.onBeforeRemove(entry, paths);
    }
    if (!onDisk || !existsSync(modelRoot)) return false;
    rmSync(modelRoot, { recursive: true, force: true });
    this.lastErrors.delete(id);
    this.emit({ type: 'model_download', id, state: 'not_installed' });
    return true;
  }

  private async removeOne(m: CatalogModel, stillUnused?: () => boolean): Promise<boolean> {
    if (this.active.has(m.id)) this.cancelInstall(m.id);
    const meta = this.readInstalled(m);
    const paths = meta ? Object.values(meta.files).map((rel) => join(this.dir, m.id, meta.version, rel)) : [];
    const modelRoot = join(this.dir, m.id);
    if ((paths.length > 0 || existsSync(modelRoot)) && this.onBeforeRemove) {
      await this.onBeforeRemove(m, paths);
    }
    if ((stillUnused && !stillUnused()) || !existsSync(modelRoot)) return false;
    rmSync(modelRoot, { recursive: true, force: true });
    this.lastErrors.delete(m.id);
    this.emit({ type: 'model_download', id: m.id, state: 'not_installed' });
    return true;
  }

  cancelAll(): void {
    for (const run of new Set(this.active.values())) {
      run.ac.abort();
      run.closeStream?.();
      this.cleanupTmp(run.tmpPaths);
    }
    this.active.clear();
  }
  async close() {
    this.cancelAll();
    await this.idle();
  }
}
