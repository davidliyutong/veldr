import { readdir, realpath, stat, unlink } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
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
  for (const { id, bytes, defaultInstall } of await bundled()) {
    const sha = digest(bytes);
    const name = 'plugin-' + pluginId.parse(id) + '-' + sha + '.zip';
    if ([...pins.values()].some((p) => p.id === id)) throw Error('duplicate bundled plugin: ' + id);
    pins.set(name, { id, digest: sha, defaultInstall });
    const path = join(directory, name);
    const cached = await readRegular(path, MAX_ZIP, { noFollow: true }).catch(() => null);
    if (!cached || digest(cached) !== sha) write(path, bytes, { private: true, lock: false });
  }
  const source = localSource('builtin', await realpath(directory));
  for (const { name } of await source.files()) {
    if (/^plugin-[a-z][a-z0-9]*-[0-9a-f]{64}\.zip$/.test(name) && !pins.has(name)) await unlink(join(directory, name));
  }
  return { source, pins };
}

async function index(source: Source, validate: Validate, pins?: ReadonlyMap<string, Pin>): Promise<Index> {
  const { id, kind, location } = source;
  const info: PluginSource = { id, kind, location, unavailable: false, rejected: [], packages: [] };
  const candidates: Candidate[] = [];
  const files = await source.files().catch(() => {
    info.unavailable = true;
    return [];
  });
  const seen = new Set<string>();
  for (const file of files) {
    const pin = pins?.get(file.name);
    if (pins && !pin) continue;
    try {
      const dist = await validate(await file.read());
      if (pin && (dist.digest !== pin.digest || dist.manifest.id !== pin.id)) throw new PackageFailure('changed');
      if (seen.has(dist.digest)) continue;
      seen.add(dist.digest);
      const preview = { ...describePackage(dist), source: id, defaultInstall: !!pin?.defaultInstall };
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
    } catch (error) {
      info.rejected.push({ file: file.name, issue: packageIssue(error) });
    }
  }
  return { info, candidates };
}

export const directoryId = (directory: string) => digest(Buffer.from(directory));

export class PackageSources {
  #builtin?: Index;
  readonly #store;
  readonly #validate;
  constructor(store: ReturnType<typeof installationStore>, validate: Validate) {
    this.#store = store;
    this.#validate = validate;
  }

  async initialize(base: string, bundled: BundledSource, report: (error: unknown) => void) {
    const { source, pins } = await materialize(base, bundled);
    this.#builtin = await index(source, this.#validate, pins);
    if (this.#builtin.candidates.length !== pins.size) report(Error('incomplete bundled plugin source'));
    return this.#builtin.candidates.filter((item) => item.defaultInstall);
  }

  shipped(id: string, sha: string) {
    return !!this.#builtin?.candidates.some((item) => item.id === id && item.digest === sha);
  }

  async scan(only?: string) {
    const sources = this.#builtin && (!only || only === 'builtin') ? [this.#builtin] : [];
    for (const { id, kind, location } of this.#store.sources()) {
      if (only && only !== id) continue;
      if (kind === 'directory') sources.push(await index(localSource(id, location), this.#validate));
    }
    return sources;
  }

  async manage(request: SourceRequest) {
    if (request.action === 'addSource') {
      if (!isAbsolute(request.directory)) throw new PackageFailure('source', 'expected an absolute directory');
      const directory = await realpath(request.directory).catch(() => undefined);
      if (!directory || directory === this.#builtin?.info.location || !(await stat(directory).catch(() => undefined))?.isDirectory())
        throw new PackageFailure('source', 'unavailable plugin directory');
      this.#store.addSource(directoryId(directory), 'directory', directory);
    } else if (request.action === 'removeSource') {
      if (!this.#store.sources().some((s) => s.id === request.source)) throw new PackageFailure('source', 'unknown plugin directory');
      this.#store.removeSource(request.source);
    }
    return (await this.scan()).map(({ info }) => info);
  }
}
