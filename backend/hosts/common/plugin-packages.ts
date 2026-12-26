import { z } from 'zod';
import { digest, readPackage, type CheckModule, type Distribution } from '#shared/plugins/archive.ts';
import {
  installationStore,
  loadInstalled,
  type InstalledRecord,
  type PackageWrite,
  type PendingRecord,
} from '#shared/plugins/installed.ts';
import { compatible, HOST_API, requireCompatible } from '#shared/plugins/package.ts';
import { byPreference, dependencyProblem, resolveDependencies } from '#shared/plugins/dependencies.ts';
import { removePluginCache } from '#shared/plugins/storage.ts';
import { pluginId } from '#shared/plugins/manifest.ts';
import { SerialQueue } from '#shared/lib/wait.ts';
import type { CatalogEntry } from '#kernel/plugins/catalog.ts';
import { packageEntry } from '#kernel/plugins/packages/entry.ts';
import {
  PackageFailure,
  describePackage,
  installAction,
  sourceRequest,
  type PackageApproval,
} from '#kernel/plugins/packages/management.ts';
import type { PluginRuntime } from '#kernel/plugins/runtime.ts';
import {
  restartRequest,
  type InstalledPackage,
  type SourceRequest,
  type PackageSpec,
  type PluginSource,
} from '../../../packages/hub-contract/src/plugins.ts';
import { builtinIds } from './builtins.ts';
import { PackageSources, type BundledSource, type Candidate, type Release } from './plugin-sources.ts';
import {
  dependencyFailure,
  describePlan,
  graph,
  preflight,
  requireApproval,
  selectDefaults,
  updateIssue,
  writeRelease,
} from './plugin-installation.ts';

export const packageAction = z.union([
  sourceRequest,
  z.strictObject({ action: z.enum(['list', 'restart']) }),
  installAction,
  z.strictObject({ action: z.literal('uninstall'), id: pluginId }),
]);
export type PackageAction = z.output<typeof packageAction>;
type Install = Extract<PackageAction, { action: 'install' | 'update' }>;

/** The hub lock excludes offline writers. The command queue covers source
 * discovery, signature verification, installation and any rollback. Only
 * verified distributions are ever passed to the runtime. */
export class PluginPackages {
  readonly #store;
  readonly #base: string;
  readonly #queue = new SerialQueue();
  readonly #builtins;
  readonly #check;
  readonly #bundled?: BundledSource;
  readonly #sources;
  #ready?: Promise<void>;
  readonly #warnings: string[] = [];
  #ensureReady(report: (error: unknown) => void = (error) => this.#warnings.push(String(error))) {
    return (this.#ready ??= this.#initialize(report));
  }
  #live?: PluginRuntime;
  readonly #current = new Map<string, Distribution>();
  readonly #pending = new Map<string, Distribution | null>();

  constructor(base: string, builtins: readonly CatalogEntry[], check: CheckModule, bundled?: BundledSource) {
    this.#bundled = bundled;
    this.#base = base;
    this.#store = installationStore(base);
    this.#builtins = builtins;
    this.#check = check;
    this.#sources = new PackageSources(this.#store, (bytes) => this.#validate(bytes));
  }

  #reserved(id: string) {
    if (builtinIds.has(id) || this.#builtins.some((e) => e.manifest.id === id))
      throw new PackageFailure('reserved', 'built-in plugin id: ' + id);
  }

  #target() {
    const target = new Map(this.#current);
    for (const [id, dist] of this.#pending) {
      if (dist) target.set(id, dist);
      else target.delete(id);
    }
    return target;
  }

  async #initialize(report: (error: unknown) => void) {
    const { active, pending, removed } = this.#store.snapshot();
    const { defaults, verified } = this.#bundled
      ? await this.#sources.initialize(this.#base, this.#bundled, report).catch((e) => {
          report(e);
          return { defaults: [] as Candidate[], verified: new Map<string, Distribution>() };
        })
      : { defaults: [] as Candidate[], verified: new Map<string, Distribution>() };
    // An application upgrade can replace a module that no longer matches
    // the SDK. Keep it out of preflight and report only unresolved mismatches.
    const incompatible = new Map<string, PackageFailure>();
    const rows: Array<{ staged: boolean; row: InstalledRecord | PendingRecord }> = [
      ...active.map((row) => ({ staged: false, row })),
      ...pending.map((row) => ({ staged: true, row })),
    ];
    type Loaded =
      | { ok: true; staged: boolean; id: string; dist: Distribution | null }
      | { ok: false; staged: boolean; id: string; source: string | null | undefined; error: unknown };
    const loaded: Loaded[] = await Promise.all(
      rows.map(async ({ staged, row }): Promise<Loaded> => {
        const { id, digest: expectedDigest, source } = row;
        try {
          this.#reserved(id);
          if (staged && expectedDigest === null) {
            return { ok: true, staged, id, dist: null };
          }
          if (!row.archive || !row.version || !expectedDigest) throw Error('missing plugin: ' + id);
          const bytes = Buffer.from(row.archive.buffer, row.archive.byteOffset, row.archive.byteLength);
          const actual = digest(bytes);
          if (actual !== expectedDigest) throw Error('damaged installed plugin: ' + id);
          const hit = verified.get(actual);
          let dist: Distribution;
          if (
            hit &&
            (row.signer ?? null) === (hit.signer ?? null) &&
            id === hit.manifest.id &&
            row.version === hit.manifest.version &&
            compatible(hit.manifest)
          ) {
            requireCompatible(hit.manifest);
            dist = { ...hit };
          } else {
            dist = await loadInstalled(
              { id, version: row.version, digest: expectedDigest, signer: row.signer, source, archive: row.archive },
              this.#check,
            );
          }
          dist.shipped = this.#sources.shipped(id, dist.digest);
          return { ok: true, staged, id, dist };
        } catch (error) {
          return { ok: false, staged, id, source, error };
        }
      }),
    );
    for (const outcome of loaded) {
      if (outcome.ok) {
        if (outcome.staged) this.#pending.set(outcome.id, outcome.dist);
        else if (outcome.dist) this.#current.set(outcome.id, outcome.dist);
      } else if (
        !outcome.staged &&
        outcome.source === 'builtin' &&
        outcome.error instanceof PackageFailure &&
        outcome.error.issue === 'incompatible'
      ) {
        incompatible.set(outcome.id, outcome.error);
      } else {
        report(outcome.error);
      }
    }
    if (defaults.length) {
      const reserved = new Set(removed);
      for (const { id } of pending) reserved.add(id);
      const changes = await selectDefaults(defaults, active, reserved, this.#target(), this.#builtins, report).catch((error) => {
        report(error);
        return [];
      });
      this.#store.install(changes.map(writeRelease));
      for (const { dist } of changes) this.#current.set(dist.manifest.id, { ...dist, shipped: true });
    }
    for (const [id, error] of incompatible) if (!this.#current.has(id)) report(error);
  }

  idle() {
    return this.#queue.idle();
  }

  // Only a committed catalog may replace the machine's approved code.
  // Active reload entries keep their original bytes until that moment.
  #publish = () => {
    const ready = [...this.#pending].filter(([id, next]) => this.#live?.distribution(id)?.digest === next?.digest);
    this.#store.commit(ready.map(([id]) => id));
    for (const [id, dist] of ready) {
      this.#pending.delete(id);
      if (dist) this.#current.set(id, dist);
      else {
        this.#current.delete(id);
        removePluginCache(this.#base, id);
      }
    }
  };

  async restore(runtime: PluginRuntime, report: (error: unknown) => void) {
    await this.#ensureReady(report);
    this.#live = runtime;
    runtime.onCatalogChange(this.#publish);
    const additions = [...this.#target().values()].map(packageEntry);
    try {
      await runtime.change({ add: [...this.#builtins, ...additions] });
    } catch (error) {
      if (!additions.length) throw error;
      await runtime.change({ add: this.#builtins });
      if (additions.length === 1) report(error);
      else for (const entry of additions) await runtime.change({ add: [entry] }).catch(report);
    }
    this.#publish();
  }

  #status() {
    const active = this.#store.list();
    const pending = this.#store.pending();
    const document = this.#live?.document();
    const consumers = new Map<string, Set<string>>();
    for (const catalog of [this.#current, this.#target()]) {
      for (const m of graph(this.#builtins, catalog).values()) {
        for (const key of Object.keys(m.dependencies ?? {})) {
          const users = consumers.get(key) ?? new Set<string>();
          users.add(m.id);
          consumers.set(key, users);
        }
      }
    }
    const plugins = [...new Set([...active, ...pending].map((row) => row.id))].sort().map((id) => {
      const current = active.find((p) => p.id === id);
      const next = pending.find((p) => p.id === id);
      const running = document?.plugins.find((p) => p.id === id);
      const dist = this.#current.get(id);
      const preview = dist && describePackage(dist);
      return {
        id,
        version: current?.version,
        digest: current?.digest,
        signer: current?.signer ?? null,
        source: current?.source ?? undefined,
        dependencies: preview?.dependencies,
        requiredBy: [...(consumers.get(id) ?? [])],
        entries: preview?.entries ?? [],
        title: preview?.title,
        applied: !!running?.applied,
        shipped: !!dist?.shipped,
        state: document ? (running?.state.kind ?? ('unavailable' as const)) : undefined,
        ...(next && {
          pending: next.digest ? ('replace' as const) : ('remove' as const),
          nextVersion: next.version,
          nextSigner: next.signer,
          nextDigest: next.digest,
        }),
      };
    });
    return { hostAPI: HOST_API, running: !!document, plugins };
  }

  installed(): InstalledPackage[] {
    return this.#status().plugins.map((row) => ({ ...row, state: row.state ?? 'unavailable' }));
  }

  async inspect(archive: Uint8Array) {
    const dist = await this.#validate(Buffer.from(archive));
    return describePackage(dist);
  }

  async #validate(archive: Buffer) {
    const dist = await readPackage(archive, this.#check);
    if (!compatible(dist.manifest))
      throw new PackageFailure('incompatible', 'incompatible host API: expected ' + dist.manifest.engines.host + ', installed ' + HOST_API);
    this.#reserved(dist.manifest.id);
    return dist;
  }

  #versions() {
    const installed = new Map(this.#store.list().map((p) => [p.id, p]));
    for (const { id, version, digest, signer } of this.#store.pending()) {
      if (version && digest) installed.set(id, { id, version, digest, signer });
    }
    return installed;
  }

  async #manage(query: SourceRequest) {
    const sources = await this.#sources.manage(query);
    const current = this.#versions();
    return sources.map((s) => ({ ...s, packages: s.packages.map((p) => ({ ...p, blocked: updateIssue(p, current.get(p.id)) })) }));
  }

  sources(query: SourceRequest) {
    return this.#queue.run(async () => {
      await this.#ensureReady();
      return this.#manage(query);
    });
  }

  plan(spec: PackageSpec) {
    return this.#queue.run(async () => {
      await this.#ensureReady();
      return (await this.#resolve(spec)).plan;
    });
  }

  async #candidates(source?: string) {
    return (await this.#sources.scan(source)).flatMap((s) => s.candidates);
  }

  async #resolve(spec: PackageSpec, candidates?: Candidate[]) {
    const target = graph(this.#builtins, this.#target());
    const reserved = new Set([...this.#store.list(), ...this.#store.pending()].map((p) => p.id));
    const resolve = (choices: Candidate[]) => resolveDependencies(spec, target, choices, reserved);
    let result = resolve(candidates ?? []);
    if (!candidates && 'problem' in result && result.problem.kind === 'missing') result = resolve(await this.#candidates());
    if ('problem' in result) throw dependencyFailure(result.problem);
    const { add } = result;
    const rows = this.#live?.document().plugins ?? [];
    const current = graph(this.#builtins, this.#current);
    const row = rows.find((p) => p.id === spec.id);
    const changes: PackageSpec[] = row?.reload && row.state.kind === 'active' ? [...add] : [spec, ...add];
    for (const item of changes) current.set(item.id, item);
    const problem = dependencyProblem(current, new Set(changes.map((p) => p.id)));
    if (problem) throw dependencyFailure(problem);
    const disabled = new Set(add.filter((p) => p.defaultOff).map((p) => p.id));
    for (const item of [spec, ...add]) {
      for (const id of Object.keys(item.dependencies ?? {})) {
        if (rows.some((p) => p.id === id && !p.desired)) disabled.add(id);
      }
    }
    return { add, plan: describePlan(spec, add, [...disabled]) };
  }

  async #install(request: Install, archive?: Uint8Array, review?: PackageApproval) {
    let candidates: Candidate[] | undefined;
    let input: Release;
    if ('id' in request) {
      candidates = await this.#candidates(request.source);
      const matches = candidates
        .filter(
          (p) =>
            p.id === request.id && (!request.version || p.version === request.version) && (!request.digest || p.digest === request.digest),
        )
        .sort(byPreference);
      const current = this.#versions().get(request.id);
      const match = matches.find((p) => !updateIssue(p, current)) ?? matches[0];
      if (!match) throw new PackageFailure(request.digest ? 'changed' : 'missing', 'plugin not found in configured sources: ' + request.id);
      input = await match.open();
    } else {
      if (!archive?.byteLength) throw Error('missing plugin ZIP');
      const bytes = Buffer.from(archive);
      input = { dist: await this.#validate(bytes), bytes };
    }
    const spec = describePackage(input.dist);
    const check = this.#checkChange(spec.id, request.action, input, review);
    const { plan, add } = await this.#resolve(spec, 'id' in request && request.source ? undefined : candidates);
    requireApproval(input, plan, request);
    const releases: Release[] = [];
    for (const candidate of add) releases.push(await candidate.open());
    releases.push(input);
    return this.#change(spec.id, releases, check);
  }

  run(request: PackageAction, archive?: Uint8Array, review?: PackageApproval) {
    return this.#queue.run(async () => {
      await this.#ensureReady();
      const runtime = this.#live;
      let sources: PluginSource[] | undefined;
      if (request.action === 'restart') {
        if (!runtime) throw Error('hub is not running');
        const result = runtime.restart(restartRequest(runtime.document()));
        if ('error' in result) throw Error(result.error);
        await runtime.idle();
        this.#publish();
      } else if (request.action === 'uninstall') {
        const { id } = request;
        const check = this.#checkChange(id, request.action, undefined, review);
        for (const catalog of [this.#current, this.#target()]) {
          const index = graph(this.#builtins, catalog);
          index.delete(id);
          const problem = dependencyProblem(index, new Set([id]));
          if (problem) throw dependencyFailure(problem);
        }
        await this.#change(id, [], check);
      } else if (request.action === 'install' || request.action === 'update') {
        await this.#install(request, archive, review);
      } else if (request.action === 'sources' || request.action === 'addSource' || request.action === 'removeSource') {
        sources = await this.#manage(request);
      }
      return { ...this.#status(), ...(sources && { sources }), ...(this.#warnings.length && { warnings: this.#warnings }) };
    });
  }

  #checkChange(id: string, action: 'install' | 'update' | 'uninstall', input?: Release, review?: PackageApproval) {
    const stored = this.#store.list().find((p) => p.id === id);
    const pending = this.#store.pending().find((p) => p.id === id);
    const checkReview = () => {
      if (!review) return;
      const live = this.#live?.document();
      if (
        !live ||
        live.hubId !== review.hubId ||
        live.bootId !== review.bootId ||
        live.catalogRevision !== review.catalogRevision ||
        id !== review.id ||
        (stored?.digest ?? null) !== review.previous ||
        (input?.dist.digest ?? null) !== review.digest ||
        (pending?.digest ?? (pending ? 'remove' : null)) !== review.pending
      )
        throw new PackageFailure('changed');
    };
    checkReview();
    if (action === 'install' && (stored || pending)) throw new PackageFailure('exists', 'plugin already installed: ' + id);
    if (action !== 'install' && !stored && !pending) throw new PackageFailure('missing', 'plugin not installed: ' + id);
    const prior = this.#versions().get(id);
    const issue = input && updateIssue(describePackage(input.dist), prior);
    if (issue === 'signer_changed') throw new PackageFailure(issue, 'plugin signing key differs from the installed version: ' + id);
    if (issue === 'version') throw new PackageFailure(issue, 'plugin update requires a newer version than ' + prior?.version);
    return checkReview;
  }

  async #change(id: string, releases: Release[], check: () => void) {
    const runtime = this.#live;
    const writes: PackageWrite[] = releases.length ? releases.map(writeRelease) : [{ id }];
    const changes = new Map<string, Distribution | null>();
    if (!releases.length) changes.set(id, null);
    for (const { dist } of releases) {
      dist.shipped = this.#sources.shipped(dist.manifest.id, dist.digest);
      changes.set(dist.manifest.id, dist);
    }
    const before = runtime?.distribution(id);
    if (!runtime || (!before && !releases.length)) {
      if (releases.length) {
        const target = this.#target();
        for (const { dist } of releases) target.set(dist.manifest.id, dist);
        preflight(this.#builtins, target);
      }
      this.#store.install(writes);
      for (const [key, dist] of changes) {
        this.#pending.delete(key);
        if (dist) this.#current.set(key, dist);
        else {
          this.#current.delete(key);
          removePluginCache(this.#base, key);
        }
      }
      return;
    }
    try {
      await runtime.change(
        { remove: before ? [id] : [], add: releases.map(({ dist }) => packageEntry(dist)) },
        {
          stage: () => {
            check();
            const undo = this.#store.stage(writes);
            return (failed) => {
              undo();
              throw new PackageFailure('activation', 'plugin activation failed: ' + failed);
            };
          },
        },
      );
    } catch (error) {
      if (error instanceof PackageFailure) throw error;
      throw new PackageFailure('conflict', error instanceof Error ? error.message : 'plugin conflict');
    }
    for (const [key, dist] of changes) this.#pending.set(key, dist);
    this.#publish();
  }
}
export type PackageStatus = Awaited<ReturnType<PluginPackages['run']>>;
