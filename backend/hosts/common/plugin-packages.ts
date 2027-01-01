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
import roots from '../../../spec/plugin-roots.json';
import { revoked } from '#shared/plugins/trust.ts';
import { SerialQueue, sleep } from '#shared/lib/wait.ts';
import { pluginSettingKeys } from '#kernel/config/modules.ts';
import { pluginSettings } from '../../../spec/generated/registry.json';
import type { CatalogEntry } from '#kernel/plugins/catalog.ts';
import { sdk } from './workbench-sdk.ts';
import { prepareService, packageEntry } from '#kernel/plugins/packages/entry.ts';
import { PackageFailure, describePackage, installAction, sourceRequest, type PackageChange } from '#kernel/plugins/packages/management.ts';
import type { PluginRuntime } from '#kernel/plugins/runtime.ts';
import {
  restartRequest,
  type InstalledPackage,
  type SourceRequest,
  type PackageSpec,
  type PackagePick,
  type PluginSource,
} from '../../../packages/hub-contract/src/plugins.ts';
import { packageIds, distributedIds } from './distributions.ts';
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
type PendingPackage = { dist: Distribution } | { dist: null; batch: readonly string[] };

/** The hub lock excludes offline writers. The command queue covers source
 * discovery, signature verification, installation and any rollback. Only
 * verified distributions are ever passed to the runtime. */
export class PluginPackages {
  readonly #store;
  readonly #base: string;
  readonly #queue = new SerialQueue();
  readonly #builtins;
  readonly #linked: ReadonlySet<string>;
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
  readonly #pending = new Map<string, PendingPackage>();

  constructor(
    base: string,
    builtins: readonly CatalogEntry[],
    check: CheckModule,
    bundled?: BundledSource,
    offline = false,
    send?: import('#shared/lib/outbound.ts').OutboundFetch,
    anchor: unknown = roots,
  ) {
    this.#bundled = bundled;
    this.#base = base;
    this.#store = installationStore(base);
    this.#builtins = builtins;
    this.#linked = new Set([...builtinIds, ...builtins.map((e) => e.manifest.id)]);
    this.#check = check;
    this.#sources = new PackageSources(
      this.#store,
      (bytes) => this.#validate(bytes),
      anchor,
      () => this.#revoke(),
      offline,
      send,
    );
  }

  #reserved(id: string) {
    if (this.#linked.has(id)) throw new PackageFailure('reserved', 'built-in plugin id: ' + id);
  }

  #removal(id: string) {
    const installed = this.#current.get(id);
    return { id, settingKeys: installed && pluginSettingKeys(packageEntry(installed).declarations()) };
  }

  #target() {
    const target = new Map(this.#current);
    for (const [id, { dist }] of this.#pending) {
      if (dist) target.set(id, dist);
      else target.delete(id);
    }
    return target;
  }

  async #initialize(report: (error: unknown) => void) {
    // A linked implementation supersedes an earlier ZIP. Never execute
    // that ZIP or offer it as an uninstallable copy of the linked plugin.
    const registry = this.#sources.registry;
    await registry.initialize();
    const snapshot = this.#store.snapshot();
    const { removed } = snapshot;
    const active = snapshot.active.filter((row) => !this.#linked.has(row.id));
    const pending = snapshot.pending.filter(
      (row) => !this.#linked.has(row.id) && !(row.digest && revoked(registry.trust, { ...row, digest: row.digest })),
    );
    this.#store.discardPending(snapshot.pending.filter((row) => !this.#linked.has(row.id) && !pending.includes(row)).map((row) => row.id));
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
          registry.check(dist, true);
          await prepareService(dist, sdk);
          dist.shipped = this.#sources.shipped(id, dist.digest);
          return { ok: true, staged, id, dist };
        } catch (error) {
          return { ok: false, staged, id, source, error };
        }
      }),
    );
    for (const outcome of loaded) {
      if (outcome.ok) {
        if (outcome.staged) this.#pending.set(outcome.id, outcome.dist ? { dist: outcome.dist } : { dist: null, batch: [outcome.id] });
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
    // An upgrade may move an application-owned ZIP to the online catalog.
    // Only retire it after a complete scan. Preserve both sides of a pending
    // change and the transitive dependencies of user-managed installations.
    if (this.#sources.complete && defaults.length && loaded.every((row) => row.ok)) {
      const bundledIds = new Set([...verified.values()].map((p) => p.manifest.id));
      const retiring = new Set(
        active
          .filter(
            (row) =>
              row.source === 'builtin' &&
              packageIds.includes(row.id) &&
              !distributedIds.includes(row.id) &&
              (!row.signer || defaults.every((p) => p.signer === row.signer)) &&
              !bundledIds.has(row.id) &&
              !this.#pending.has(row.id),
          )
          .map((row) => row.id),
      );
      for (const catalog of [this.#current, this.#target()]) {
        const all = graph(this.#builtins, catalog);
        const keep = [...all.keys()].filter((id) => !retiring.has(id));
        for (const id of keep) for (const dep of Object.keys(all.get(id)?.dependencies ?? {})) if (retiring.delete(dep)) keep.push(dep);
      }
      if (retiring.size) {
        this.#store.install([...retiring].map((id) => this.#removal(id)));
        for (const id of retiring) {
          this.#current.delete(id);
          removePluginCache(this.#base, id);
        }
      }
    }
    if (defaults.length) {
      const reserved = new Set(removed);
      for (const { id } of pending) reserved.add(id);
      const changes = await selectDefaults(registry.trust, defaults, active, reserved, this.#target(), this.#builtins, report).catch(
        (error) => {
          report(error);
          return [];
        },
      );
      this.#store.install(changes.map(writeRelease));
      for (const { dist } of changes) this.#current.set(dist.manifest.id, { ...dist, shipped: true });
    }
    for (const [id, error] of incompatible) if (!this.#current.has(id)) report(error);
  }

  // The trust decision is already durable. Withdraw unsafe activations
  // even for reload-only packages and never import a revoked pending ZIP.
  async #revoke() {
    const trust = this.#sources.registry.trust;
    const remove: string[] = [];
    const add: CatalogEntry[] = [];
    const discard: string[] = [];
    for (const id of new Set([...this.#current.keys(), ...this.#pending.keys()])) {
      const current = this.#current.get(id);
      const next = this.#pending.get(id)?.dist;
      const unsafe = current && revoked(trust, current);
      const cancelled = next && revoked(trust, next);
      if (!unsafe && !cancelled) continue;
      if (cancelled) discard.push(id);
      if (this.#live?.distribution(id)) {
        remove.push(id);
        const safe = unsafe ? (cancelled ? undefined : next) : current;
        if (safe) add.push(packageEntry(safe));
      }
    }
    if (remove.length) await this.#live!.change({ remove, add, immediate: true });
    this.#store.discardPending(discard);
    for (const id of discard) this.#pending.delete(id);
    // The catalog publication may already have promoted a safe replacement.
    for (const [id, dist] of this.#current) if (revoked(trust, dist)) this.#current.delete(id);
  }

  async followTrust(signal: AbortSignal, report: (error: unknown) => void) {
    while (!signal.aborted) {
      try {
        await this.#queue.run(async () => {
          await this.#ensureReady();
          if ([...this.#current.values()].some((p) => p.signer) || [...this.#pending.values()].some((p) => p.dist?.signer))
            await this.#sources.refreshRoots(signal);
        }, signal);
      } catch (error) {
        if (!signal.aborted) report(error);
      }
      await sleep(6 * 3600_000, signal);
    }
  }

  idle() {
    return this.#queue.idle();
  }

  // Only a committed catalog may replace the machine's approved code.
  // Active reload entries keep their original bytes until that moment.
  #publish = () => {
    const ready = [...this.#pending].filter(([id, change]) => {
      if (change.dist) return this.#live?.distribution(id)?.digest === change.dist.digest;
      // An unavailable member has no live distribution even before removal.
      // Commit only when every still-selected member has left the catalog.
      return change.batch.every((member) => this.#pending.get(member) !== change || !this.#live?.distribution(member));
    });
    this.#store.commit(ready.map(([id, { dist }]) => (dist ? { id } : this.#removal(id))));
    for (const [id, { dist }] of ready) {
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
    // The shared settings file may already contain options for plugins
    // this host has never installed. The build supplies names only.
    const removedSettings = new Map([...Object.entries(pluginSettings), ...this.#store.removedSettings()]);
    // A queued uninstall can take effect on this first catalog, before
    // publish commits the pending row to the removal list.
    for (const [id, { dist }] of this.#pending) {
      if (dist) continue;
      const { settingKeys } = this.#removal(id);
      if (settingKeys) removedSettings.set(id, settingKeys);
    }
    this.#live = runtime;
    runtime.onCatalogChange(this.#publish);
    const additions = [...this.#target().values()].map(packageEntry);
    try {
      await runtime.change({ add: [...this.#builtins, ...additions], removedSettings });
    } catch (error) {
      if (!additions.length) throw error;
      await runtime.change({ add: this.#builtins, removedSettings });
      if (additions.length === 1) report(error);
      else for (const entry of additions) await runtime.change({ add: [entry] }).catch(report);
    }
    this.#publish();
  }

  #status() {
    const active = this.#store.list().filter((row) => !this.#linked.has(row.id));
    const pending = this.#store.pending().filter((row) => !this.#linked.has(row.id));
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
        ...(current && revoked(this.#sources.registry.trust, current) && { revoked: true }),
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
    await this.#ensureReady();
    const dist = await this.#validate(Buffer.from(archive));
    return describePackage(dist);
  }

  async #validate(archive: Buffer) {
    const dist = await readPackage(archive, this.#check);
    if (!compatible(dist.manifest))
      throw new PackageFailure('incompatible', 'incompatible host API: expected ' + dist.manifest.engines.host + ', installed ' + HOST_API);
    this.#reserved(dist.manifest.id);
    this.#sources.registry.check(dist);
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
    return sources.map((s) => ({
      ...s,
      packages: s.packages.map((p) => ({ ...p, blocked: updateIssue(this.#sources.registry.trust, p, current.get(p.id)) })),
    }));
  }

  sources(query: SourceRequest) {
    return this.#queue.run(async () => {
      await this.#ensureReady();
      return this.#manage(query);
    });
  }

  plan(spec: PackageSpec, also?: PackagePick[]) {
    return this.#queue.run(async () => {
      await this.#ensureReady();
      return (await this.#resolve(spec, undefined, also)).plan;
    });
  }

  async #candidates(source?: string) {
    return (await this.#sources.scan(source)).flatMap((s) => s.candidates);
  }

  async #resolve(spec: PackageSpec, candidates?: Candidate[], also: PackagePick[] = []) {
    const target = graph(this.#builtins, this.#target());
    const reserved = new Set([...this.#store.list(), ...this.#store.pending()].map((p) => p.id));
    // The first pick arrives as version constraints. Resolve every explicit
    // ZIP by digest before considering alternative dependency versions.
    let primary: Candidate | undefined;
    if (also.length) {
      candidates ??= await this.#candidates();
      primary = candidates.find((p) => p.id === spec.id && p.digest === spec.digest);
      if (!primary) throw new PackageFailure('changed');
      spec = primary;
    }
    const selected: Candidate[] = [];
    for (const pick of also) {
      const item = candidates?.find((p) => p.source === pick.source && p.digest === pick.digest);
      if (!item || item.id === spec.id || reserved.has(item.id) || selected.some((p) => p.id === item.id))
        throw new PackageFailure('changed');
      selected.push(item);
    }
    const resolve = (choices: Candidate[]) => resolveDependencies(spec, target, choices, reserved, selected);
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
    const disabled = new Set((primary ? [primary, ...add] : add).filter((p) => p.defaultOff).map((p) => p.id));
    for (const item of [spec, ...add]) {
      for (const id of Object.keys(item.dependencies ?? {})) {
        if (rows.some((p) => p.id === id && !p.desired)) disabled.add(id);
      }
    }
    return { add, plan: describePlan(spec, add, [...disabled]) };
  }

  async #install(request: Install, archive?: Uint8Array, review?: PackageChange) {
    let candidates: Candidate[] | undefined;
    let input: Release;
    const also = 'id' in request ? request.also : undefined;
    if ('id' in request) {
      if (request.source !== 'registry' && also?.some((p) => p.source === 'registry')) await this.#candidates('registry');
      candidates = await this.#candidates(request.source);
      const matches = candidates
        .filter(
          (p) =>
            p.id === request.id && (!request.version || p.version === request.version) && (!request.digest || p.digest === request.digest),
        )
        .sort(byPreference);
      const current = this.#versions().get(request.id);
      const match = matches.find((p) => !updateIssue(this.#sources.registry.trust, p, current)) ?? matches[0];
      if (!match) throw new PackageFailure(request.digest ? 'changed' : 'missing', 'plugin not found in configured sources: ' + request.id);
      input = await match.open();
    } else {
      if (!archive?.byteLength) throw Error('missing plugin ZIP');
      const bytes = Buffer.from(archive);
      input = { dist: await this.#validate(bytes), bytes };
    }
    const spec = describePackage(input.dist);
    const check = this.#checkChange(spec.id, request.action, input, review);
    const { plan, add } = await this.#resolve(spec, 'id' in request && request.source ? undefined : candidates, also);
    requireApproval(input, plan, request);
    const releases: Release[] = [];
    for (const candidate of add) releases.push(await candidate.open());
    releases.push(input);
    check();
    for (const { dist } of releases) this.#sources.registry.check(dist);
    for (const release of releases) await prepareService(release.dist, sdk);
    return this.#change([spec.id], releases, check);
  }

  run(request: PackageAction, archive?: Uint8Array, review?: PackageChange) {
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
        const ids = [request.id, ...(review?.action === 'uninstall' ? (review.also ?? []) : []).map((item) => item.id)];
        const removing = new Set(ids);
        if (removing.size !== ids.length) throw new PackageFailure('changed');
        for (const id of removing) this.#reserved(id);
        const check = this.#checkChange(request.id, request.action, undefined, review);
        for (const catalog of [this.#current, this.#target()]) {
          const index = graph(this.#builtins, catalog);
          for (const id of removing) index.delete(id);
          const problem = dependencyProblem(index, removing);
          if (problem) throw dependencyFailure(problem);
        }
        await this.#change(ids, [], check);
      } else if (request.action === 'install' || request.action === 'update') {
        await this.#install(request, archive, review);
      } else if (request.action === 'sources' || request.action === 'addSource' || request.action === 'removeSource') {
        sources = await this.#manage(request);
      }
      return { ...this.#status(), ...(sources && { sources }), ...(this.#warnings.length && { warnings: this.#warnings }) };
    });
  }

  #checkChange(id: string, action: 'install' | 'update' | 'uninstall', input?: Release, review?: PackageChange) {
    const active = new Map(this.#store.list().map((p) => [p.id, p]));
    const queued = new Map(this.#store.pending().map((p) => [p.id, p]));
    const checkReview = () => {
      if (!review) return;
      const live = this.#live?.document();
      if (
        !live ||
        live.hubId !== review.hubId ||
        live.bootId !== review.bootId ||
        live.catalogRevision !== review.catalogRevision ||
        action !== review.action ||
        id !== review.id ||
        (input?.dist.digest ?? null) !== review.digest
      )
        throw new PackageFailure('changed');
      for (const item of [review, ...(review.action === 'uninstall' ? (review.also ?? []) : [])]) {
        const pending = queued.get(item.id);
        if (
          (active.get(item.id)?.digest ?? null) !== item.previous ||
          (pending?.digest ?? (pending ? 'remove' : null)) !== item.pending ||
          (action === 'uninstall' && ((!active.has(item.id) && !pending) || item.pending === 'remove'))
        )
          throw new PackageFailure('changed');
      }
    };
    checkReview();
    const stored = active.get(id),
      pending = queued.get(id);
    if (action === 'install' && (stored || pending)) throw new PackageFailure('exists', 'plugin already installed: ' + id);
    if (action !== 'install' && !stored && !pending) throw new PackageFailure('missing', 'plugin not installed: ' + id);
    const prior = pending?.version && pending.digest ? { ...pending, version: pending.version } : stored;
    const issue = input && updateIssue(this.#sources.registry.trust, { ...describePackage(input.dist), source: input.source }, prior);
    if (issue === 'signer_changed') throw new PackageFailure(issue, 'plugin signing key differs from the installed version: ' + id);
    if (issue === 'version') throw new PackageFailure(issue, 'plugin update requires a newer version than ' + prior?.version);
    return checkReview;
  }

  async #change(ids: string[], releases: Release[], check: () => void) {
    const runtime = this.#live;
    const writes: PackageWrite[] = releases.length ? releases.map(writeRelease) : ids.map((id) => this.#removal(id));
    const changes = new Map<string, Distribution | null>();
    if (!releases.length) for (const id of ids) changes.set(id, null);
    for (const { dist } of releases) {
      dist.shipped = this.#sources.shipped(dist.manifest.id, dist.digest);
      changes.set(dist.manifest.id, dist);
    }
    const remove = ids.filter((id) => runtime?.distribution(id));
    if (!runtime || (!remove.length && !releases.length)) {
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
        { remove, add: releases.map(({ dist }) => packageEntry(dist)) },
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
    const removal = { dist: null, batch: ids };
    for (const [key, dist] of changes) this.#pending.set(key, dist ? { dist } : removal);
    this.#publish();
  }
}
export type PackageStatus = Awaited<ReturnType<PluginPackages['run']>>;
