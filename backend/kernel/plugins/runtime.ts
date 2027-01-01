import { network } from '#shared/host/network.ts';
import type { ExtensionHostProvider } from './extensions/contract.ts';
import { ExtensionHost } from './extensions/host.ts';
import type { HttpOptions } from '../http/app.ts';
import { ConfigFail } from '../config/fail.ts';
import { enableSetting } from '../config/toggles.ts';
import { pluginHttp, refusal } from './http.ts';
import { PageBindings, type PluginPages } from './pages.ts';
import { stageCapabilities, type Capabilities, type AgentHandler } from './context.ts';
import { ownStream, withMachine } from './connections.ts';
import type { Kernel } from './host.ts';
import {
  catalogOf,
  distributionOf,
  planChange,
  prepareCatalog,
  retirementOrder,
  type Catalog,
  type CatalogChange,
  type Resolved,
} from './catalog.ts';
export type { CatalogEntry, CatalogChange } from './catalog.ts';
import type { ForwardProvider, ForwardDialer } from '../hublink/forward.ts';
import type { StreamHandler } from '../machines/machine.ts';
import { closeStream } from '../machines/transport/session.ts';
import { writeLine, type Reply } from '#shared/proto/agentproto/index.ts';
import { stageHttp, type HttpBindings, type Handlers } from './bindings.ts';
import type { Machines } from '../machines/manager.ts';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { SerialQueue } from '#shared/lib/wait.ts';
import { restartRequest, type PluginState, type PluginsDocument, type RestartRequest } from '../../../packages/hub-contract/src/plugins.ts';
import {
  createServiceRegistry,
  type PublicationBatch,
  type Publications,
  type ServiceToken,
  type ServiceBinding,
  type ContributionPoint,
} from '../../../packages/services/src/index.ts';
import { Activation, type Retirement } from './activation.ts';
import { needsReload } from './manifest.ts';

export interface ReleaseTarget<A> {
  release(request: A, deadline: AbortSignal): Promise<void>;
}

export interface Context extends Publications, Capabilities {
  readonly pages: PluginPages;
  broadcast(data: unknown, machine?: string): void;
  readonly http: HttpBindings;
  readonly signal: AbortSignal;
  readonly activation: Activation['id'];
  dispose: Activation['stage'];
  /** Work initiated by a timer or another callback after commit. */
  run: Activation['run'];
  start(task: (signal: AbortSignal) => Promise<void>): void;
  required<T>(token: ServiceToken<T>): T;
  optional<T>(token: ServiceToken<T>): ServiceRef<T>;
  releaser<A>(token: ServiceToken<ReleaseTarget<A>>): (request: A) => Promise<void>;
  contribute<T>(point: ContributionPoint<T>, value: T): void;
  contributions<T>(point: ContributionPoint<T>): Collection<T>;
  catalog<T>(point: ContributionPoint<T>): CatalogView<T>;
}

type Observer = () => void | Promise<void>;
export interface ServiceRef<T> {
  /** For synchronous use only. Async work must go through call. */
  current(): T | undefined;
  /** For a delayed notification or result that must not follow a replacement. */
  capture(): ServiceRef<T> | undefined;
  call<R>(invoke: (service: T, signal: AbortSignal) => R | Promise<R>): Promise<R | undefined>;
  subscribe(changed: Observer): void;
}
export type Collection<T> = CatalogView<ServiceRef<T>>;
export interface CatalogView<T> {
  current(): readonly T[];
  subscribe(changed: Observer): void;
}

// Each contributor owns a separate binding, independent of the point owner's activation.
function contributionToken<T>(point: ContributionPoint<T>, pluginId: string): ServiceToken<T> {
  if (!point.id.startsWith(point.pluginId + '.')) throw Error('invalid contribution point');
  return { pluginId, id: pluginId + ':contributes:' + point.id };
}

interface Options {
  hubId: string;
  extensionHost?: ExtensionHostProvider;
  kernel: Kernel;
  deadline(stage: 'activate' | 'retire', plugin?: string): AbortSignal;
  changed(document: PluginsDocument): void;
  report(plugin: string, error: unknown): void;
}

type PreparedActivation =
  | {
      readonly ok: true;
      readonly entry: Resolved;
      readonly activation: Activation;
      readonly declarations: Resolved['info'];
      readonly hub: Resolved['manifest']['hub'];
      readonly pending: Map<string, (tx: Publications) => void>;
      readonly subscriptions: Array<() => () => void>;
      readonly contributions: Map<string, (tx: Publications) => void>;
      readonly tasks: Array<(signal: AbortSignal) => Promise<void>>;
      readonly handlers: Handlers;
      readonly staged: ReturnType<typeof stageCapabilities>;
      readonly pages: PageBindings;
      readonly report: (error: unknown) => void;
    }
  | {
      readonly ok: false;
      readonly entry: Resolved;
      readonly activation: Activation;
      readonly error: unknown;
      readonly code: 'activate_failed' | 'activate_timeout';
    };

type Slot =
  | Exclude<PluginState, { kind: 'active' }>
  | {
      kind: 'active';
      activation: Activation;
      handlers: Handlers;
      pages: PageBindings;
      agents: ReadonlyMap<string, AgentHandler>;
      forward?: ForwardDialer;
      batch: PublicationBatch;
      detach: () => void;
    };
function project(slot: Slot): PluginState {
  return slot.kind === 'active' ? { kind: 'active', activation: slot.activation.id } : slot;
}
type Restart = NonNullable<PluginsDocument['restart']>;
type Decision = { restart: string } | { error: 'plugins_changed' | 'restart_pending' };

export class PluginRuntime {
  readonly #options: Options;
  #catalog = catalogOf(new Map());
  #pending?: Catalog;
  #catalogRevision = 0;
  #changes = 0;
  readonly #observers = new Set<() => void>();
  readonly #registry = createServiceRegistry();
  readonly #extensions = new ExtensionHost();
  #recoveries: number[] = [];

  get extensionPid() {
    return this.#extensions.pid;
  }
  readonly #queue = new SerialQueue();
  readonly #blocked = new Set<string>();
  readonly #calls = new Set<readonly [Activation, Activation]>();
  readonly #states = new Map<string, Slot>();
  readonly #bootId = randomUUID();
  #desired: Record<string, boolean> = {};
  #applied: Record<string, boolean> = {};
  #restart?: Restart;
  #generation = 1;
  #revision = 0;
  #seq = 0;
  #closed = false;
  readonly #end = new AbortController();
  #stopSettings?: () => void;
  #http?: ReturnType<typeof pluginHttp>;

  constructor(options: Options) {
    this.#options = options;
    if (options.extensionHost) void this.#queue.run(() => this.#startHost());
    const { settings } = options.kernel;
    const guard = settings.beforeWrite((key, value) => {
      const id = this.#catalog.switches.get(key);
      if (!id || value !== false || !this.#desired[id]) return;
      const users = this.#requiredBy(id);
      if (users.length) throw new ConfigFail('plugin_required', 409, 'plugin required by ' + users.join(', '), users.join(', '));
    });
    const stop = settings.onChange((changes) => {
      for (const { key } of changes) {
        const id = this.#catalog.switches.get(key);
        if (id) void this.set(id, settings.bool(key));
      }
    });
    this.#stopSettings = () => {
      guard();
      stop();
    };
  }

  #requiredBy(id: string) {
    const users = new Set<string>();
    for (const view of this.#pending ? [this.#catalog, this.#pending] : [this.#catalog]) {
      for (const user of view.dependents.get(id) ?? []) if (this.#desired[user]) users.add(user);
    }
    return [...users];
  }

  onCatalogChange(fn: () => void) {
    this.#observers.add(fn);
    return () => this.#observers.delete(fn);
  }

  distribution(id: string) {
    return distributionOf(this.#catalog.byId.get(id));
  }

  // A switch changes intent before disposal. The outgoing activation
  // still needs its selected machine code to release acquired resources.
  machinePackages() {
    return this.#catalog.entries.flatMap((entry) => {
      const kind = this.#states.get(entry.manifest.id)?.kind;
      if (kind !== 'activating' && kind !== 'active' && kind !== 'retiring') return [];
      const dist = distributionOf(entry);
      return dist?.modules.machine ? [dist] : [];
    });
  }

  processes() {
    return this.#catalog.entries.flatMap(({ manifest: { id, hub } }) => {
      if (this.#states.get(id)?.kind !== 'active') return [];
      const dist = this.distribution(id);
      if (dist && !dist.modules.hub) return [];
      const host = hub.host === 'extension' ? ('extension' as const) : ('hub' as const);
      const pid = host === 'extension' ? this.extensionPid : process.pid;
      return pid ? [{ id, host, pid }] : [];
    });
  }

  get capabilities() {
    return this.#catalog.capabilities;
  }

  get uiCapabilities() {
    return this.#catalog.ui;
  }

  get forward(): ForwardProvider | undefined {
    const owner = this.#catalog.forward;
    if (!owner) return;
    const slot = this.#states.get(owner)!;
    if (slot.kind !== 'active') return { owner, error: refusal(slot) };
    return { owner, binding: slot.activation.id, run: (serve) => slot.activation.run((signal) => serve(slot.forward!, signal)) };
  }

  readonly serveAgent: StreamHandler = (machine, conn, header) => {
    const deny = async (reply: Reply) => {
      await writeLine(conn.stream, reply).catch(() => {});
      conn.reader.release();
      closeStream(conn.stream);
    };
    const id = this.#catalog.agents.get(header.op);
    if (!id) return void deny({ ok: false, error: 'unsupported op' });
    const slot = this.#states.get(id)!;
    if (slot.kind !== 'active') {
      const code = refusal(slot);
      return void deny({ ok: false, error: code, code });
    }
    void slot.activation
      .run(() =>
        withMachine(slot.activation, this.#options.kernel.machines, machine, async (scope) => {
          ownStream(scope, conn);
          slot.activation.assertActive();
          await slot.agents.get(header.op)!(machine, conn, header);
        }),
      )
      .catch((error) => {
        this.#options.report(id, error);
        closeStream(conn.stream);
      });
  };

  http(options: HttpOptions, machines?: Machines) {
    return (this.#http = pluginHttp(
      options,
      this,
      () => this.#catalog.entries,
      (id) => this.#states.get(id) ?? { kind: 'off' },
      machines,
    ));
  }

  document(): PluginsDocument {
    return {
      hubId: this.#options.hubId,
      bootId: this.#bootId,
      revision: this.#revision,
      catalogRevision: this.#catalogRevision,
      capabilities: this.capabilities,
      generation: this.#generation,
      restart: this.#restart,
      hubRestartRequired: this.#blocked.size > 0,
      plugins: this.#catalog.entries.map((entry) => {
        const { manifest: m } = entry;
        const pack = this.distribution(m.id);
        const requiredBy = this.#requiredBy(m.id);
        const next = this.#pending?.byId.get(m.id);
        const pending = !this.#pending || next === entry ? undefined : next ? 'replace' : 'remove';
        return {
          id: m.id,
          reload: needsReload(m),
          ...(requiredBy.length && { requiredBy }),
          ...(pack && { version: pack.manifest.version, digest: pack.digest }),
          desired: pending === 'remove' ? false : this.#desired[m.id]!,
          applied: this.#applied[m.id]!,
          state: project(this.#states.get(m.id)!),
          ...(pending && { pending }),
        };
      }),
    };
  }

  #publish() {
    // Closing a workspace drops one session. It must not tell the
    // machines or offline editors that the user disabled each plugin.
    if (this.#closed) return;
    this.#revision++;
    try {
      this.#options.changed(this.document());
    } catch (error) {
      this.#options.report('host', error);
    }
  }

  idle() {
    return this.#queue.idle();
  }

  /** Startup and subsequent deltas use the same queue as switches and restarts. */
  change(
    { add = [], remove = [], removedSettings, immediate = false }: CatalogChange,
    transaction?: { stage(): (failed: string) => never },
  ) {
    const delta = { add: [...add], remove: [...remove], removedSettings };
    this.#changes++;
    return this.#queue.run(async () => {
      try {
        if (this.#closed) throw Error('plugin_unavailable');
        const { effective, next, retire } = planChange(
          this.#catalog,
          this.#pending,
          delta,
          ({ manifest }) => !immediate && needsReload(manifest) && this.#states.get(manifest.id)?.kind === 'active',
        );
        if (effective === this.#catalog && next === this.#pending) return;
        // Both the intermediate and post-restart views must be usable.
        if (next) this.#prepare(next);
        const install = effective === this.#catalog ? undefined : this.#prepare(effective);
        // Persist an accepted package before withdrawing its predecessor. A
        // failed write leaves every live binding and pending restart intact.
        const prior = this.#catalog;
        const priorPending = this.#pending;
        const initialBatch = prior.entries.length === 0;
        const verify = new Set(
          transaction ? [...retire.filter((id) => this.#states.get(id)?.kind === 'active'), ...delta.add.map((e) => e.manifest.id)] : [],
        );
        const rollback = transaction?.stage();
        for (const id of retire) await this.#retire(id, effective.byId.has(id) ? 'restart' : 'off');
        this.#pending = next;
        if (install) this.#install(effective, install, undefined, initialBatch);
        else if (next) {
          this.#catalogRevision++;
          this.#publish();
        }
        if (install) await this.#reconcile(initialBatch);
        if (rollback && install) {
          const failed = [...verify].find((id) => this.#states.get(id)?.kind === 'failed');
          if (failed) {
            // Roll back the entire batch before another switch or restart can
            // run. Even a newly activated reload dependency is provisional.
            const restore = this.#prepare(prior);
            const added = delta.add.filter((e) => effective.byId.get(e.manifest.id) !== prior.byId.get(e.manifest.id));
            for (const id of retirementOrder(
              effective,
              added.map((e) => e.manifest.id),
            ))
              await this.#retire(id, 'restart');
            this.#pending = priorPending;
            this.#install(prior, restore);
            await this.#reconcile();
            rollback(failed);
          }
        }
      } finally {
        this.#changes--;
      }
    });
  }

  #prepare(catalog: Catalog) {
    return prepareCatalog(catalog, this.#options.kernel, (id) => this.#states.get(id)!, this.#http?.base, this.#options.extensionHost);
  }

  #install(catalog: Catalog, install: ReturnType<typeof prepareCatalog>, confirmed?: RestartRequest, batch = false) {
    const previous = this.#catalog;
    const notify = install();
    this.#catalog = catalog;
    this.#catalogRevision++;
    for (const id of previous.byId.keys()) {
      if (catalog.byId.has(id)) continue;
      this.#states.delete(id);
      delete this.#desired[id];
      delete this.#applied[id];
    }
    for (const entry of catalog.entries) {
      const { manifest, info } = entry;
      const id = manifest.id;
      const before = previous.byId.get(id);
      if (before === entry) continue;
      const key = enableSetting(info);
      const on = key ? this.#options.kernel.settings.bool(key) : true;
      this.#desired[id] = on;
      this.#applied[id] =
        confirmed && before && needsReload(manifest) && enableSetting(before.info) === key ? (confirmed.applied[id] ?? on) : on;
      this.#states.set(id, this.#blocked.has(id) ? { kind: 'blocked', by: 'hubRestart' } : { kind: 'off' });
    }
    if (!batch) {
      this.#http?.prepare()();
      this.#publish();
    }
    for (const signal of [notify, ...this.#observers]) {
      try {
        signal();
      } catch (error) {
        this.#options.report('host', error);
      }
    }
  }

  set(id: string, on: boolean) {
    const entry = this.#catalog.byId.get(id);
    if (this.#closed || !entry || entry.manifest.hub.toggle === false) throw Error('invalid plugin switch');
    if (this.#desired[id] === on) return this.idle();
    this.#desired[id] = on;
    const result = needsReload(entry.manifest)
      ? this.idle()
      : this.#queue.run(async () => {
          if (this.#catalog.byId.get(id) !== entry) return;
          this.#applied[id] = on;
          await this.#reconcile();
        });
    this.#publish();
    return result;
  }

  restart(request: RestartRequest): Decision {
    const changed = { error: 'plugins_changed' } as const;
    if (this.#closed || request.bootId !== this.#bootId || request.hubId !== this.#options.hubId) return changed;
    const active = this.#restart?.phase === 'finished' ? undefined : this.#restart;
    if (active && isDeepStrictEqual(active.request, request)) return { restart: active.id };
    if (this.#changes || !isDeepStrictEqual(request, restartRequest(this.document()))) return changed;
    if (active) return { error: 'restart_pending' };
    // The queue cannot change the pending catalog ahead of this operation.
    // Revalidate before accepting so a refused target never hangs in pending.
    const target = this.#pending;
    let install: ReturnType<typeof prepareCatalog> | undefined;
    try {
      if (target) install = this.#prepare(target);
    } catch (error) {
      this.#options.report('host', error);
      return changed;
    }
    const id = randomUUID();
    const confirmed = Object.freeze({ ...request, applied: Object.freeze({ ...request.applied }) });
    this.#restart = { id, phase: 'pending', request: confirmed };
    void this.#queue.run(async () => {
      if (this.#closed || this.#restart?.id !== id || this.#generation !== confirmed.generation) return;
      const next = { ...this.#applied, ...confirmed.applied };
      this.#restart = { id, phase: 'retiring', request: confirmed };
      this.#publish();
      await this.#stop('restart');
      this.#recoveries = [];
      if (this.#options.extensionHost) {
        await this.#extensions.stop();
        await this.#startHost();
      }
      this.#generation++;
      this.#applied = next;
      this.#restart = { id, phase: 'activating', request: confirmed };
      this.#pending = undefined;
      if (target && install) this.#install(target, install, confirmed);
      else this.#publish();
      await this.#reconcile();
      this.#restart = { id, phase: 'finished', request: confirmed };
      this.#publish();
    });
    this.#publish();
    return { restart: id };
  }

  #deadline(stage: 'activate' | 'retire', plugin?: string) {
    return AbortSignal.any([this.#options.deadline(stage, plugin), this.#end.signal]);
  }

  // A caller holds both owners until the actual work finishes, even if
  // the callback ignores cancellation. No result survives a withdrawal.
  async #call<T, R>(
    token: ServiceToken<T>,
    binding: ServiceBinding<T> | undefined,
    invoke: (service: T, signal: AbortSignal) => R | Promise<R>,
    caller?: { owner: Activation; signal: AbortSignal },
  ): Promise<R | undefined> {
    const provider = this.#states.get(token.pluginId);
    if (!binding || provider?.kind !== 'active') return;
    const link = caller && ([caller.owner, provider.activation] as const);
    if (link) this.#calls.add(link);
    try {
      const result = await provider.activation.run((signal) =>
        invoke(binding.impl, caller ? AbortSignal.any([caller.signal, signal]) : signal),
      );
      if (!caller?.signal.aborted && binding === this.#registry.binding(token)) return result;
    } finally {
      if (link) this.#calls.delete(link);
    }
  }

  /** A host observer is outside the plugin graph. Its synchronous binding
   * lasts until the next publication and can be withdrawn independently. */
  optional<T>(token: ServiceToken<T>) {
    const current = () => this.#registry.binding(token)?.impl;
    return {
      current,
      call: <R>(invoke: (service: T, signal: AbortSignal) => R | Promise<R>) => this.#call(token, this.#registry.binding(token), invoke),
      subscribe: (changed: (value: T | undefined) => void) => {
        const off = this.#registry.subscribe(token, changed);
        try {
          changed(current());
        } catch (error) {
          off();
          throw error;
        }
        return off;
      },
    };
  }

  get closed() {
    return this.#closed;
  }

  shutdown(deadline: AbortSignal) {
    if (this.#closed) return this.idle();
    this.#closed = true;
    this.#http?.close();
    this.#stopSettings?.();
    const end = () => this.#end.abort();
    if (deadline.aborted) end();
    else deadline.addEventListener('abort', end, { once: true });
    return this.#queue
      .run(async () => {
        try {
          await this.#stop('shutdown', deadline);
        } finally {
          await this.#extensions.stop();
        }
      })
      .finally(() => deadline.removeEventListener('abort', end));
  }

  async #stop(reason: Retirement, deadline?: AbortSignal) {
    for (const { manifest: m } of [...this.#catalog.entries].reverse()) {
      await this.#retire(m.id, reason, deadline);
      this.#states.set(m.id, this.#blocked.has(m.id) ? { kind: 'blocked', by: 'hubRestart' } : { kind: 'off' });
    }
  }

  // Required services may be held directly. Optional services and
  // contributions retain their actual counterparties, in either direction.
  #abandon(id: string) {
    const affected = new Set([id]);
    for (const key of affected) {
      this.#blocked.add(key);
      for (const dep of this.#catalog.byId.get(key)?.manifest.hub.requires ?? []) affected.add(dep);
      for (const [caller, provider] of this.#calls) {
        if (caller.id.plugin === key) affected.add(provider.id.plugin);
        if (provider.id.plugin === key) affected.add(caller.id.plugin);
      }
    }
  }

  async #drain(activation: Activation, reason: Retirement, deadline = this.#deadline('retire', activation.id.plugin)) {
    const { plugin, generation, seq } = activation.id;
    const identity = generation + '/' + seq;
    try {
      await activation.retire(
        reason,
        deadline,
        () => this.#blocked.has(plugin),
        (error) => {
          this.#options.report(plugin, 'late settlement of ' + identity + (error ? ': ' + String(error) : ''));
        },
      );
    } catch (error) {
      this.#abandon(plugin);
      this.#options.report(plugin, 'abandoned ' + identity + ': ' + String(error));
    }
  }

  async #retire(id: string, reason: Retirement, deadline?: AbortSignal) {
    const current = this.#states.get(id);
    if (current?.kind !== 'active') return;
    const publish = this.#closed ? undefined : this.#http?.prepare(id);
    const notify = current.batch.withdraw();
    publish?.();
    this.#states.set(id, { kind: 'retiring', activation: current.activation.id });
    current.activation.seal();
    current.detach();
    this.#publish();
    notify();
    if (network) {
      try {
        await network.catalog({ op: 'withdraw', binding: current.activation.id });
      } catch (error) {
        this.#options.report(id, error);
      }
    }
    await this.#drain(current.activation, reason, deadline);
    this.#states.set(id, this.#blocked.has(id) ? { kind: 'blocked', by: 'hubRestart' } : { kind: 'off' });
    this.#publish();
  }

  #retry() {
    const now = performance.now();
    this.#recoveries = this.#recoveries.filter((when) => now - when < 60_000);
    if (this.#recoveries.length >= 3) return false;
    this.#recoveries.push(now);
    return true;
  }

  async #startHost() {
    const { extensionHost, kernel, report } = this.#options;
    if (!extensionHost) return;
    while (!this.#closed) {
      try {
        await this.#extensions.start(extensionHost.spawn, kernel.logger, this.#lost);
        return;
      } catch (error) {
        report('host', error);
        if (!this.#retry()) return;
      }
    }
  }

  // Only the members of the failed child are affected. Wait for its exit
  // before retrying, and leave a crash loop stopped for an explicit retry.
  readonly #lost = (ids: Context['activation'][], exited?: Parameters<ExtensionHost['owns']>[0]) => {
    if (this.#closed) return;
    void this.#queue.run(async () => {
      const lost = ids.filter(({ plugin, seq }) => {
        const slot = this.#states.get(plugin);
        return slot?.kind === 'active' && slot.activation.id.seq === seq;
      });
      if (this.#closed || (exited ? !this.#extensions.owns(exited) : !lost.length)) return;
      const retry = this.#retry();
      const owners = new Set(lost.map((activation) => activation.plugin));
      for (const plugin of owners) this.#options.report(plugin, 'extension host lost');
      for (const id of retirementOrder(this.#catalog, owners)) await this.#retire(id, 'restart');
      if (exited) {
        await this.#extensions.stop();
        if (retry) await this.#startHost();
        else this.#options.report('host', 'extension host restart limit reached');
      }
      if (!retry) for (const id of owners) this.#fail(id);
      await this.#reconcile();
    });
  };

  #fail(id: string) {
    if (!this.#blocked.has(id)) this.#states.set(id, { kind: 'failed', code: 'activate_failed' });
  }

  async #suspend(owner: Activation) {
    if (!owner.active || this.#closed) return;
    const id = owner.id.plugin;
    for (const key of retirementOrder(this.#catalog, [id])) await this.#retire(key, 'restart');
    this.#fail(id);
    await this.#reconcile();
  }

  async #reconcile(batch = false) {
    if (this.#closed) return;
    const wanted = new Set<string>();
    for (const { manifest: m } of this.#catalog.entries)
      if (this.#applied[m.id] && (m.hub.requires ?? []).every((dep) => wanted.has(dep))) wanted.add(m.id);
    for (const { manifest: m } of [...this.#catalog.entries].reverse()) if (!wanted.has(m.id)) await this.#retire(m.id, 'off');
    for (const level of this.#catalog.levels) {
      if (this.#closed) return;
      const runnable: Array<{ entry: Resolved; activation: Activation }> = [];
      for (const entry of level) {
        const { id, hub } = entry.manifest;
        if (this.#states.get(id)?.kind === 'active') continue;
        const missing = hub.requires?.find((dep) => this.#states.get(dep)?.kind !== 'active');
        if (this.#blocked.has(id)) this.#states.set(id, { kind: 'blocked', by: 'hubRestart' });
        else if (!this.#applied[id]) this.#states.set(id, { kind: 'off' });
        else if (missing) {
          const state = this.#states.get(missing);
          this.#states.set(id, {
            kind: 'blocked',
            by: this.#blocked.has(missing) || (state?.kind === 'blocked' && state.by === 'hubRestart') ? 'hubRestart' : { plugin: missing },
          });
        } else if (this.#states.get(id)?.kind !== 'failed') {
          const activation = new Activation({ generation: this.#generation, plugin: id, seq: ++this.#seq });
          this.#states.set(id, { kind: 'activating', activation: activation.id });
          runnable.push({ entry, activation });
        }
      }
      if (!runnable.length) continue;
      if (!batch) this.#publish();
      const prepared = await Promise.all(runnable.map(({ entry, activation }) => this.#prepareActivation(entry, activation)));
      for (const item of prepared) await this.#commitActivation(item, batch);
    }
    if (this.#closed) return;
    if (batch) this.#http?.prepare()();
    this.#publish();
  }

  async #prepareActivation(entry: Resolved, activation: Activation): Promise<PreparedActivation> {
    const { id, hub } = entry.manifest;
    const { info: declarations } = entry;
    const { routes } = declarations;
    const pending = new Map<string, (tx: Publications) => void>();
    const subscriptions: Array<() => () => void> = [];
    const contributions = new Map<string, (tx: Publications) => void>();
    const tasks: Array<(signal: AbortSignal) => Promise<void>> = [];
    const deadline = this.#deadline('activate', id);
    let preparing = true;
    const check = () => {
      if (!preparing || activation.signal.aborted || deadline.aborted) throw Error('registration_closed');
    };
    const { handlers, http } = stageHttp(id, routes, check);
    const { kernel } = this.#options;
    const report = (error: unknown) => this.#options.report(id, error);
    const staged = stageCapabilities(kernel, this.#options.hubId, activation, check, report);
    let faults = 0;
    const pages = new PageBindings(
      activation,
      declarations,
      declarations.owner === 'ui' ? kernel.uiPages : kernel.pages,
      check,
      (error) => {
        report(error);
        if (++faults === 3) void this.#queue.run(() => this.#suspend(activation));
      },
    );
    const observe = (watch: (send: () => void) => () => void, changed: Observer) => {
      check();
      subscriptions.push(() => {
        const send = () => {
          if (activation.active) void activation.run(() => changed()).catch(report);
        };
        const off = watch(send);
        send();
        return off;
      });
    };
    const checkOptional = (token: ServiceToken<unknown>) => {
      check();
      const owner = this.#catalog.byId.get(token.pluginId);
      if (
        !hub.uses?.includes(token.pluginId) ||
        !token.id.startsWith(token.pluginId + '.') ||
        (owner && !owner.manifest.hub.provides?.some((name) => token.id === token.pluginId + '.' + name))
      )
        throw Error('undeclared dependency');
    };
    const ref = <T>(token: ServiceToken<T>, fixed?: ServiceBinding<T>): ServiceRef<T> => {
      const read = () => {
        const current = this.#registry.binding(token);
        return !fixed || fixed === current ? current : undefined;
      };
      return {
        subscribe: (fn) => observe((send) => this.#registry.subscribe(token, send), fn),
        capture: () => {
          activation.assertActive();
          const binding = read();
          return binding && ref(token, binding);
        },
        current: () => {
          activation.assertActive();
          return read()?.impl;
        },
        call: (invoke) => activation.run((signal) => this.#call(token, read(), invoke, { owner: activation, signal })),
      };
    };
    try {
      await activation.prepare(async () => {
        const context: Context = {
          ...staged.capabilities,
          http,
          pages: pages.view,
          broadcast: (data, machine = '') => pages.view.broadcast({ t: 'plugin', plugin: id, m: machine, data }),
          signal: activation.signal,
          activation: activation.id,
          dispose: (resource) => {
            check();
            activation.stage(resource);
          },
          run: activation.run.bind(activation),
          start: (task) => {
            check();
            tasks.push(task);
          },
          provide: (token, impl) => {
            check();
            if (token.pluginId !== id || pending.has(token.id) || !hub.provides?.some((name) => token.id === id + '.' + name))
              throw Error('invalid publication');
            pending.set(token.id, (tx) => tx.provide(token, impl));
          },
          required: (token) => {
            check();
            const binding = this.#registry.binding(token);
            if (!hub.requires?.includes(token.pluginId) || !binding || !token.id.startsWith(token.pluginId + '.'))
              throw Error('missing required service');
            return binding.impl;
          },
          optional: (token) => {
            checkOptional(token);
            return ref(token);
          },
          releaser: (token) => {
            checkOptional(token);
            return async (request) => {
              await activation.release((signal) =>
                this.#call(token, this.#registry.binding(token), (api, stop) => api.release(request, stop), { owner: activation, signal }),
              );
            };
          },
          catalog: <T>(point: ContributionPoint<T>) => {
            check();
            if (point.pluginId !== id) throw Error('invalid catalog owner');
            const current = () => [...(this.#catalog.values.get(point.id)?.values() ?? [])] as T[];
            return {
              current,
              subscribe: (fn) =>
                observe((send) => {
                  let last = current();
                  return this.onCatalogChange(() => {
                    const next = current();
                    if (last.length === next.length && next.every((item, i) => item === last[i])) return;
                    last = next;
                    send();
                  });
                }, fn),
            };
          },
          contribute: (point, value) => {
            check();
            const token = contributionToken(point, id);
            if (!(hub.uses?.includes(point.pluginId) || hub.requires?.includes(point.pluginId)) || contributions.has(token.id))
              throw Error('invalid contribution');
            contributions.set(token.id, (tx) => tx.provide(token, value));
          },
          contributions: (point) => {
            check();
            if (point.pluginId !== id) throw Error('invalid contribution owner');
            const tokens = () => this.#catalog.entries.map((e) => contributionToken(point, e.manifest.id));
            return {
              subscribe: (fn) =>
                observe((send) => {
                  const attach = () => tokens().map((token) => this.#registry.subscribe(token, send));
                  let listeners = attach();
                  const off = this.onCatalogChange(() => {
                    for (const detach of listeners) detach();
                    listeners = attach();
                  });
                  return () => {
                    off();
                    for (const detach of listeners) detach();
                  };
                }, fn),
              current: () => {
                activation.assertActive();
                return tokens()
                  .filter((token) => this.#registry.has(token))
                  .map((token) => ref(token, this.#registry.binding(token)));
              },
            };
          },
        };
        const { implementation } = entry;
        if ('extension' in implementation) {
          const source = implementation.extension;
          if (typeof source === 'string' || source.modules.hub) await this.#extensions.activate(source, entry, context);
        } else {
          const plugin = await implementation.load();
          check();
          await plugin.activate(context);
        }
      }, deadline);
      deadline.throwIfAborted();
      preparing = false;
      return {
        ok: true as const,
        entry,
        activation,
        declarations,
        hub,
        pending,
        subscriptions,
        contributions,
        tasks,
        handlers,
        staged,
        pages,
        report,
      };
    } catch (error) {
      preparing = false;
      const code = deadline.aborted ? ('activate_timeout' as const) : ('activate_failed' as const);
      activation.seal();
      return { ok: false as const, entry, activation, error, code };
    }
  }

  async #commitActivation(item: PreparedActivation, batch: boolean) {
    const { id } = item.entry.manifest;
    if (!item.ok) {
      this.#options.report(id, item.error);
      await this.#drain(item.activation, 'restart');
      this.#states.set(id, this.#blocked.has(id) ? { kind: 'blocked', by: 'hubRestart' } : { kind: 'failed', code: item.code });
      if (!batch) this.#publish();
      return;
    }
    if (this.#closed) {
      item.activation.seal();
      await this.#drain(item.activation, 'shutdown');
      this.#states.set(id, this.#blocked.has(id) ? { kind: 'blocked', by: 'hubRestart' } : { kind: 'off' });
      return;
    }
    const { activation, declarations, hub, pending, subscriptions, contributions, tasks, handlers, staged, pages, report } = item;
    let publish: (() => void) | undefined;
    let registryBatch: PublicationBatch;
    let registered = false;
    try {
      pages.validate();
      if (staged.agents.size !== (declarations.agentOps?.length ?? 0) || declarations.agentOps?.some((op) => !staged.agents.has(op)))
        throw Error('invalid agent op bindings');
      if (!!staged.forward !== !!declarations.forward) throw Error('invalid forward binding');
      if (handlers.size !== declarations.routes.length) throw Error('unbound route');
      if (pending.size !== (hub.provides?.length ?? 0)) throw Error('incomplete publication');
      publish = batch ? undefined : this.#http?.prepare(id, { kind: 'active', activation, handlers });
      if (network) {
        await network.catalog({
          op: 'register',
          binding: activation.id,
          endpoints: [
            ...declarations.routes.map(({ method, path }) => ({ kind: 'route' as const, method, path })),
            ...(declarations.forward ? [{ kind: 'forward' as const }] : []),
          ],
        });
        registered = true;
        if (this.#closed) {
          activation.seal();
          try {
            await network.catalog({ op: 'withdraw', binding: activation.id });
          } catch (withdrawError) {
            this.#options.report(id, withdrawError);
          }
          await this.#drain(activation, 'shutdown');
          this.#states.set(id, this.#blocked.has(id) ? { kind: 'blocked', by: 'hubRestart' } : { kind: 'off' });
          return;
        }
      }
      registryBatch = this.#registry.publish((tx) => {
        for (const stage of pending.values()) stage(tx);
        for (const stage of contributions.values()) stage(tx);
      });
    } catch (error) {
      activation.seal();
      if (registered) {
        try {
          await network!.catalog({ op: 'withdraw', binding: activation.id });
        } catch (withdrawError) {
          this.#options.report(id, withdrawError);
        }
      }
      if (this.#closed) {
        await this.#drain(activation, 'shutdown');
        this.#states.set(id, this.#blocked.has(id) ? { kind: 'blocked', by: 'hubRestart' } : { kind: 'off' });
        return;
      }
      this.#options.report(id, error);
      await this.#drain(activation, 'restart');
      this.#states.set(id, this.#blocked.has(id) ? { kind: 'blocked', by: 'hubRestart' } : { kind: 'failed', code: 'commit_invalid' });
      if (!batch) this.#publish();
      return;
    }
    activation.commit();
    publish?.();
    const listeners: Array<() => void> = [];
    this.#states.set(id, {
      kind: 'active',
      activation,
      batch: registryBatch,
      handlers,
      pages,
      agents: staged.agents,
      forward: staged.forward,
      detach: () => {
        staged.detach();
        for (const off of listeners) off();
      },
    });
    // No callback can see the candidate until every entry is live.
    staged.attach();
    if (!batch) this.#publish();
    registryBatch.notify();
    for (const subscribe of subscriptions) listeners.push(subscribe());
    const detachPages = pages.attach();
    if (detachPages) listeners.push(detachPages);
    for (const task of tasks) void activation.run(task).catch(report);
  }
}
