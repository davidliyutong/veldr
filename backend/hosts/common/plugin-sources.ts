import { PluginRegistry } from './plugin-registry.ts';
import { readdir, realpath, stat, unlink } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { ensurePrivateDir, hostDir } from '#shared/host/hostdirs.ts';
import { readRegular } from '#shared/host/regular.ts';
import { write } from '#shared/host/userfile.ts';
import { MAX_ZIP, digest, type Distribution } from '#shared/plugins/archive.ts';
import type { installationStore } from '#shared/plugins/installed.ts';
import { pluginId } from '#shared/plugins/manifest.ts';
import { describePackage, packageIssue, PackageFailure } from '#kernel/plugins/packages/management.ts';
import type { PluginSource, SourcePackage, SourceRequest } from '../../../packages/hub-contract/src/plugins.ts';

export type BundledSource = () => Promise<readonly { id: string; bytes: Uint8Array; defaultInstall: boolean }[]>;
export interface Release {
  dist: Distribution;
  bytes: Buffer;
  source?: string;
}

interface PackageFile {
  name: string;
  read(): Promise<Buffer>;
}

// The installer only sees release metadata and a way to reopen the exact
// reviewed bytes. Discovery never imports or activates a plugin.
interface Source extends Pick<PluginSource, 'id' | 'kind' | 'location'> {
  files(): Promise<PackageFile[]>;
}
export interface Candidate extends SourcePackage {
  location: string;
  open(): Promise<Release>;
}
type Index = { info: PluginSource; candidates: Candidate[] };
type Validate = (bytes: Buffer) => Promise<Distribution>;

function localSource(id: string, directory: string): Source {
  return {
    id,
    kind: 'directory',
    location: directory,
    async files() {
      const files = await readdir(directory, { withFileTypes: true });
      return files
        .filter((f) => f.isFile() && /\.zip$/i.test(f.name))
        .map((f) => f.name)
        .sort()
        .map((name) => ({
          name,
          async read() {
            const bytes = await readRegular(join(directory, name), MAX_ZIP, { noFollow: true });
            if (!bytes) throw new PackageFailure('changed');
            return bytes;
          },
        }));
    },
  };
}

type Pin = { id: string; digest: string; defaultInstall: boolean };

// Single-file hubs carry the source with them. The materialized directory is
// a cache, never the authority for membership, integrity or the default set.
async function materialize(base: string, bundled: BundledSource) {
  const directory = join(hostDir(base), 'plugin-source');
  await ensurePrivateDir(directory);
  const pins = new Map<string, Pin>();
  const seenIds = new Set<string>();
  const buffers = new Map<string, Buffer>();
  const entries = (await bundled()).map(({ id, bytes, defaultInstall }) => {
    const parsed = pluginId.parse(id);
    if (seenIds.has(parsed)) throw Error('duplicate bundled plugin: ' + id);
    seenIds.add(parsed);
    const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
    const sha = digest(buf);
    const name = 'plugin-' + parsed + '-' + sha + '.zip';
    pins.set(name, { id, digest: sha, defaultInstall });
    buffers.set(name, buf);
    return { name, sha, buf };
  });
  await Promise.all(
    entries.map(async ({ name, sha, buf }) => {
      const path = join(directory, name);
      const cached = await readRegular(path, MAX_ZIP, { noFollow: true }).catch(() => null);
      if (!cached || digest(cached) !== sha) write(path, buf, { private: true, lock: false });
    }),
  );
  const source = localSource('builtin', await realpath(directory));
  const stale = (await source.files()).filter(({ name }) => /^plugin-[a-z][a-z0-9]*-[0-9a-f]{64}\.zip$/.test(name) && !pins.has(name));
  await Promise.all(stale.map(({ name }) => unlink(join(directory, name))));
  return { source, pins, buffers: buffers as ReadonlyMap<string, Buffer> };
}

async function index(
  source: Source,
  validate: Validate,
  pins?: ReadonlyMap<string, Pin>,
  buffers?: ReadonlyMap<string, Buffer>,
): Promise<Index & { verified: Map<string, Distribution> }> {
  const { id, kind, location } = source;
  const info: PluginSource = { id, kind, location, unavailable: false, rejected: [], packages: [] };
  const candidates: Candidate[] = [];
  const verified = new Map<string, Distribution>();
  const files = await source.files().catch(() => {
    info.unavailable = true;
    return [];
  });
  const targets = pins ? files.filter((file) => pins.has(file.name)) : files;
  type Outcome = { ok: true; file: PackageFile; pin?: Pin; dist: Distribution } | { ok: false; file: PackageFile; error: unknown };
  const outcomes: Outcome[] = await Promise.all(
    targets.map(async (file): Promise<Outcome> => {
      const pin = pins?.get(file.name);
      try {
        const bytes = buffers?.get(file.name) ?? (await file.read());
        const dist = await validate(bytes);
        if (pin && (dist.digest !== pin.digest || dist.manifest.id !== pin.id)) throw new PackageFailure('changed');
        return { ok: true, file, pin, dist };
      } catch (error) {
        return { ok: false, file, error };
      }
    }),
  );
  const seen = new Set<string>();
  for (const outcome of outcomes) {
    if (!outcome.ok) {
      info.rejected.push({ file: outcome.file.name, issue: packageIssue(outcome.error) });
      continue;
    }
    const { file, pin, dist } = outcome;
    if (seen.has(dist.digest)) continue;
    seen.add(dist.digest);
    verified.set(dist.digest, dist);
    const preview = {
      ...describePackage(dist),
      category: dist.manifest.category,
      description: dist.manifest.description,
      source: id,
      defaultInstall: !!pin?.defaultInstall,
    };
    info.packages.push(preview);
    candidates.push({
      ...preview,
      location,
      async open() {
        const bytes = await file.read();
        if (digest(bytes) !== preview.digest) throw new PackageFailure('changed');
        return { dist: await validate(bytes), source: id, bytes };
      },
    });
  }
  return { info, candidates, verified };
}

// Use the same realpath implementation at registration and at CLI lookup.
// On Windows a short path and its expanded spelling hash differently.
async function directorySource(path: string) {
  const absolute = resolve(path);
  const location = await realpath(absolute).catch(() => undefined);
  return { location, id: digest(Buffer.from(location ?? absolute)) };
}

export async function selectSource(value: string) {
  if (value === 'builtin' || value === 'registry' || /^[0-9a-f]{64}$/.test(value)) return value;
  return (await directorySource(value)).id;
}

export class PackageSources {
  #builtin?: Index;
  #complete = false;
  get complete() {
    return this.#complete;
  }
  #registry?: Index;
  readonly registry: PluginRegistry;
  readonly #onChange: () => Promise<void>;
  readonly #store;
  readonly #validate;
  constructor(
    store: ReturnType<typeof installationStore>,
    validate: Validate,
    anchor: unknown,
    onChange: () => Promise<void>,
    offline = false,
    send?: import('#shared/lib/outbound.ts').OutboundFetch,
  ) {
    this.registry = new PluginRegistry(store, anchor, offline, send);
    this.#onChange = onChange;
    this.#store = store;
    this.#validate = validate;
  }

  async initialize(
    base: string,
    bundled: BundledSource,
    report: (error: unknown) => void,
  ): Promise<{ defaults: Candidate[]; verified: ReadonlyMap<string, Distribution> }> {
    const { source, pins, buffers } = await materialize(base, bundled);
    const { info, candidates, verified } = await index(source, this.#validate, pins, buffers);
    this.#builtin = { info, candidates };
    this.#complete = this.#builtin.candidates.length === pins.size;
    if (!this.#complete) report(Error('incomplete bundled plugin source'));
    return { defaults: this.#builtin.candidates.filter((item) => item.defaultInstall), verified };
  }

  shipped(id: string, sha: string) {
    return !!this.#builtin?.candidates.some((item) => item.id === id && item.digest === sha);
  }

  async scan(only?: string) {
    if (only === 'registry') {
      await this.#refresh();
      if (this.#registry?.info.unavailable) throw new PackageFailure('source', 'official registry unavailable');
    }
    const sources = this.#builtin && (!only || only === 'builtin') ? [this.#builtin] : [];
    if (this.#registry && (!only || only === 'registry')) sources.push(this.#registry);
    const dirs = this.#store.sources().filter(({ id, kind }) => (!only || only === id) && kind === 'directory');
    const scanned = await Promise.all(dirs.map(({ id, location }) => index(localSource(id, location), this.#validate)));
    for (const { info, candidates } of scanned) sources.push({ info, candidates });
    return sources;
  }

  async refreshRoots(signal: AbortSignal) {
    await this.registry.refreshRoots(this.#changed, signal);
  }

  #changed = async () => {
    this.#registry = undefined;
    const builtin = this.#builtin;
    if (builtin) {
      const available = (p: SourcePackage) => {
        try {
          this.registry.check(p);
          return true;
        } catch {
          return false;
        }
      };
      builtin.info.packages = builtin.info.packages.filter(available);
      builtin.candidates = builtin.candidates.filter(available);
    }
    await this.#onChange();
  };
  async #refresh() {
    this.#registry = await this.registry.refresh(this.#validate, this.#changed);
  }

  async manage(request: SourceRequest) {
    if (request.action === 'sources' && request.registry) await this.#refresh();
    if (request.action === 'addSource') {
      if (!isAbsolute(request.directory)) throw new PackageFailure('source', 'expected an absolute directory');
      const { id, location: directory } = await directorySource(request.directory);
      if (!directory || directory === this.#builtin?.info.location || !(await stat(directory).catch(() => undefined))?.isDirectory())
        throw new PackageFailure('source', 'unavailable plugin directory');
      this.#store.addSource(id, 'directory', directory);
    } else if (request.action === 'removeSource') {
      if (!this.#store.sources().some((s) => s.id === request.source)) throw new PackageFailure('source', 'unknown plugin directory');
      this.#store.removeSource(request.source);
    }
    return (await this.scan()).map(({ info }) => info);
  }
}
