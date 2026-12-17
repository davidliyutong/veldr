// @state provider-sources | Hub provider identity and endpoint | credential or registry revision | load configured sources and verify the current revision | remove obsolete source generations only | Provider registry and credentials
// @state-input host-file-versions | An endpoint or credential file change can invalidate the provider revision
// The AI provider registry (docs/features/44-ai-providers.md): the entries
// of ai-providers.json, their keys, the models each offers and which of
// them are shown, and the purposes the features assign to them. API
// entries are served here (clients.ts); agents and the local engine are
// served by the features that run them, which extend the registry with
// what those entries can do and the models they offer (extend): the chat
// plugin with each agent's chats and the models its chat host lists, the
// AI assistant with one-shot text from verified agents and the local
// engine's models.
import { projectModels, shows, type Addable, type ProviderModelsResponse } from '../shared/contract.ts';
import { createHash, randomUUID } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { waitForResult } from '../../../backend/shared/lib/wait.ts';
import {
  BundleRollbackError,
  commitBundle,
  recoverBundle,
  withTargetLocks,
  type BundleEntry,
} from '../../../backend/shared/host/bundle.ts';
import type { FileLockOptions } from '../../../backend/shared/host/filelock.ts';
import { Fail } from '../../../backend/kernel/fail.ts';
import type { Settings } from '../../../backend/kernel/config/settings/index.ts';
import type { Logger } from '../../../backend/shared/lib/log.ts';
import { createOutboundFetch } from '../../../backend/shared/lib/outbound.ts';
import { fim as fimCall, generate as generateCall, listModels, MODELS_TIMEOUT_MS, type Call } from './clients.ts';
import { ProviderFail } from './errors.ts';
import { Credentials, providerChanged, ProvidersFile, type CredentialChange } from './files.ts';
import type { ModelCache } from './modelcache.ts';
import { fallbackKey, LAST, parsePurpose, purposeKey } from '../shared/purpose.ts';
import {
  AGENT_KINDS,
  DEFAULT_BASE_URLS,
  ID_RE,
  isApiEntry,
  LOCAL_ID,
  MAX_MODELS,
  MAX_NAME,
  MODEL_ID_RE,
  type AgentIsolation,
  type AgentKind,
  type ApiEntry,
  type ApiType,
  type Capability,
  type Entry,
  type EntryStatus,
  type FetchLike,
  type FimRequest,
  type FimResult,
  type FimStyle,
  type ModelInfo,
  type ModelList,
  type ProviderType,
  type ProviderView,
  type PurposeDecl,
  type PurposeView,
  type TextRequest,
  type TextResult,
} from '../shared/types.ts';
import { checkBaseUrl } from './url.ts';

/** What a feature adds to the agent or local entries. */
export interface Extension {
  /** What the entry can do through this feature. */
  caps?(entry: Entry): Capability[];
  /** Why the entry cannot be used now through this feature (undefined: it can). */
  status?(entry: Entry): EntryStatus | undefined;
  /** Isolation tier of an agent entry when one-shot subscriptions know it. */
  isolation?(entry: Entry): AgentIsolation | undefined;
  /** Why the entry lacks a capability through this feature (an error
   * code), when it has a reason to say. */
  missing?(entry: Entry, cap: Capability): string | undefined;
  /** The models it offers; refresh asks the source again (a chat host, a
   * CLI), else what was read last. Undefined when this feature cannot tell
   * (it is off): the next extension is asked. A source that keeps no list
   * of its own keeps it in the registry's (cache: the entry's row). */
  models?(entry: Entry, o: { machine?: string; refresh: boolean; signal: AbortSignal; cache: EntryModels }): Promise<ModelList | undefined>;
}

/** An entry's row of the model cache. */
export interface EntryModels {
  get(): Promise<ModelList | undefined>;
  /** Take ownership before calling the CLI, so replies cannot reverse two refreshes. */
  refresh(read: () => Promise<ModelInfo[]>): Promise<ModelList>;
}

/** A purpose's own choice, or its backup's. */
export type Which = 'own' | 'fallback';

/** What a purpose resolves to. */
export type Resolution =
  | { ok: true; decl: PurposeDecl; entry: Entry; model: string; caps: Capability[] }
  | { ok: false; decl?: PurposeDecl; code: string; status: number; detail: { provider?: string; model?: string } };

/** A change of an entry, as the routes take it. */
export interface EntryPatch {
  name?: string;
  enabled?: boolean;
  baseUrl?: string;
  fim?: FimStyle | null;
  visibleModels?: string[];
  manualModels?: string[];
}

export interface NewEntry {
  type: ProviderType;
  name?: string;
  baseUrl?: string;
  fim?: FimStyle;
  kind?: AgentKind;
  apiKey?: string;
}

export interface RegistryOptions {
  /** ai-providers.json and ai-credentials.json; '' keeps them in memory. */
  providersFile: string;
  credentialsFile: string;
  cache: ModelCache;
  fetch?: FetchLike;
  logger: Logger;
  purposes: readonly PurposeDecl[];
  now?: () => number;
  /** Advisory lock options for file and paired-bundle commits (tests). */
  lock?: FileLockOptions;
}

const bad = (why: string) => new Fail('bad_request', 400, why);

/** Whether the entry needs a key to be used: the official APIs do; a
 * compatible endpoint (a local server) may not. */
const needsKey = (e: Entry) => e.type === 'openai' || e.type === 'anthropic' || e.type === 'gemini';

/** The official default baseUrl allowed for legacy unbound credential records. */
const legacyBaseUrl = (e: ApiEntry): string | undefined =>
  e.type === 'openai' || e.type === 'anthropic' || e.type === 'gemini' ? DEFAULT_BASE_URLS[e.type] : undefined;

function cleanModels(list: unknown, what: string): string[] {
  if (!Array.isArray(list)) throw bad(`${what} must be a list`);
  const out: string[] = [];
  for (const m of list) {
    if (typeof m !== 'string' || !MODEL_ID_RE.test(m)) throw bad(`${what}: invalid model id`);
    if (!out.includes(m)) out.push(m);
  }
  if (out.length > MAX_MODELS) throw bad(`${what}: at most ${MAX_MODELS}`);
  return out;
}

function cleanName(name: unknown): string {
  if (typeof name !== 'string') throw bad('name must be text');
  const n = name.trim();
  if (n.length > MAX_NAME) throw bad(`name: at most ${MAX_NAME} characters`);
  return n;
}

export class Registry {
  readonly file: ProvidersFile;
  readonly credentials: Credentials;
  readonly purposes: readonly PurposeDecl[];
  readonly #cache: ModelCache;
  readonly #fetch: FetchLike;
  readonly #log: Logger;
  readonly #now: () => number;
  readonly #ext: { agent: Extension[]; local: Extension[] } = { agent: [], local: [] };
  readonly #listeners = new Set<(providerId?: string) => void>();
  #dynamicRev = 0;
  // Each cache row has one publication order. Machine chat hosts do not
  // participate unless the extension explicitly uses the shared cache.
  readonly #discoveries = new WeakMap<Entry, symbol>();
  readonly #reads = new Set<{ entry: Entry; valid: () => boolean; stop: () => void }>();
  readonly #modelSources = new Map<string, { scope: string; revision: string }>();
  // A file update replaces only the changed entry. Credential changes
  // also retire its edit token, without exposing a digest of the key.
  readonly #edits = new WeakMap<Entry, { source?: string; revision: string }>();
  readonly #bundleDir: string | undefined;
  readonly #lockOpts: FileLockOptions | undefined;
  #bundleConflict = false;
  #closed = false;

  #retireStale(entry?: Entry) {
    for (const read of [...this.#reads]) {
      if ((!entry || read.entry === entry) && !read.valid()) read.stop();
    }
  }

  #modelSource(e: ApiEntry) {
    const scope = createHash('sha256')
      .update(JSON.stringify([e.type, e.baseUrl, e.fim, this.credentials.modelScope(e.id)]))
      .digest('hex');
    let row = this.#modelSources.get(e.id);
    if (row?.scope !== scope) {
      row = { scope, revision: randomUUID() };
      this.#modelSources.set(e.id, row);
    }
    return row;
  }

  #settings?: Settings;

  constructor(o: RegistryOptions) {
    if (Boolean(o.providersFile) !== Boolean(o.credentialsFile)) {
      throw new Error('ai providers: providersFile and credentialsFile must both be set or both empty');
    }
    if (o.providersFile && resolve(dirname(o.providersFile)) !== resolve(dirname(o.credentialsFile))) {
      throw new Error('ai providers: providersFile and credentialsFile must be in the same directory');
    }
    this.#bundleDir = o.providersFile ? dirname(o.providersFile) : undefined;
    this.#lockOpts = o.lock;
    this.file = new ProvidersFile(o.providersFile, o.logger);
    this.credentials = new Credentials(o.credentialsFile, o.logger, this.file);
    this.purposes = o.purposes;
    this.#cache = o.cache;
    this.#fetch = o.fetch ?? createOutboundFetch({ policy: { kind: 'credentialed' } });
    this.#log = o.logger;
    this.#now = o.now ?? Date.now;
    this.#loadFiles(true);
  }

  #withPairLock<T>(fn: () => T): T {
    if (!this.#bundleDir) return fn();
    return withTargetLocks([this.file.path, this.credentials.path], fn, this.#lockOpts);
  }

  #pruneOrphanCredentials(): boolean {
    if (!this.#bundleDir || this.#bundleConflict || !this.file.exists || this.file.problems.length > 0 || !this.credentials.isWritable()) {
      return false;
    }
    const keepIds = new Set(
      this.entries()
        .filter(isApiEntry)
        .map((e) => e.id),
    );
    if (!this.credentials.keys().some((id) => !keepIds.has(id))) return false;
    try {
      const removed = this.#withPairLock(() => this.credentials.prune(keepIds, { lock: false }));
      if (removed.length > 0) {
        this.#log(`ai providers: pruned orphaned credentials for ${removed.join(', ')}`);
        return true;
      }
    } catch (e) {
      this.#log(`ai providers: skipped orphan credential cleanup: ${(e as Error).message}`);
    }
    return false;
  }

  #loadFiles(initial: boolean): { fileChanged: boolean; credsChanged: boolean } {
    let recovered = false;
    let conflictChanged = false;
    if (this.#bundleDir) {
      const rec = recoverBundle(this.#bundleDir, 'providers', this.#lockOpts);
      const nextConflict = rec.status === 'conflict';
      conflictChanged = nextConflict !== this.#bundleConflict;
      this.#bundleConflict = nextConflict;
      if (rec.status === 'committed') {
        recovered = true;
        this.#log('ai providers: recovered interrupted commit journal');
      } else if (rec.status === 'aborted') {
        this.#log(`ai providers: ${rec.reason}`);
      } else if (rec.status === 'conflict') {
        if (initial || conflictChanged) this.#log(`ai providers: ${rec.reason}`);
      }
    }
    const fileChanged = initial || recovered || this.file.changedOnDisk() ? this.file.load() : false;
    let credsChanged = this.credentials.reload() || conflictChanged;
    if (initial && this.#pruneOrphanCredentials()) credsChanged = true;
    return { fileChanged, credsChanged };
  }

  /** The hub's settings, which hold the purposes (set by the feature's setup). */
  attach(settings: Settings): void {
    this.#settings = settings;
  }

  /** Adds what a feature serves of agent or local entries. */
  extend(type: 'agent' | 'local', ext: Extension): void {
    this.#ext[type].push(ext);
  }

  /** Calls fn after every change of the entries (an edit or the file's). */
  onChange(fn: (providerId?: string) => void): () => void {
    this.#listeners.add(fn);
    return () => this.#listeners.delete(fn);
  }

  #changed(providerId?: string): void {
    this.#retireStale();
    for (const fn of this.#listeners) {
      try {
        fn(providerId);
      } catch (e) {
        this.#log(`ai providers: ${(e as Error).message}`);
      }
    }
  }

  /** Current revision across file edits and dynamic extension state changes. */
  get rev(): number {
    return this.file.rev + this.#dynamicRev;
  }

  /** Notifies listeners (e.g. routes broadcast) after dynamic extension state
   * changes such as toggling `ai.allowOptInSubscriptions` or refreshing models. */
  notifyChanged(providerId?: string): void {
    this.#dynamicRev++;
    this.#changed(providerId);
  }

  /** Reads ai-providers.json and ai-credentials.json again when edited on disk. */
  reload(): boolean {
    const { fileChanged, credsChanged } = this.#loadFiles(false);
    if (!fileChanged && !credsChanged) return false;
    for (const id of this.#modelSources.keys()) {
      const active = this.get(id);
      if (!active || !isApiEntry(active)) this.#modelSources.delete(id);
      else this.#modelSource(active);
    }
    if (credsChanged && !fileChanged) this.#dynamicRev++;
    this.#changed();
    return true;
  }

  entries(): readonly Entry[] {
    return this.file.entries();
  }

  get(id: string): Entry | undefined {
    return this.file.get(id);
  }

  agent(kind: string): Entry | undefined {
    const e = this.get(kind);
    return e?.type === 'agent' ? e : undefined;
  }

  // ---- what entries can do ----

  caps(e: Entry): Capability[] {
    const out = new Set<Capability>();
    if (isApiEntry(e)) {
      out.add('text');
      if (e.type === 'openai-compatible' && e.fim) out.add('fim');
    } else {
      for (const x of this.#ext[e.type]) for (const c of x.caps?.(e) ?? []) out.add(c);
    }
    return [...out];
  }

  isolation(e: Entry): AgentIsolation | undefined {
    if (e.type !== 'agent') return undefined;
    for (const x of this.#ext.agent) {
      const tier = x.isolation?.(e);
      if (tier) return tier;
    }
    return undefined;
  }

  status(e: Entry): EntryStatus {
    if (!e.enabled) return { available: false, reason: 'provider_disabled' };
    if (isApiEntry(e)) {
      const cred = this.credentials.resolve(e.id, e.baseUrl, legacyBaseUrl(e));
      if (cred.status === 'mismatch' || cred.status === 'unreadable') return { available: false, reason: 'auth_required' };
      if (needsKey(e) && cred.status !== 'ok') return { available: false, reason: 'auth_required' };
      return { available: true };
    }
    for (const x of this.#ext[e.type]) {
      const s = x.status?.(e);
      if (s && !s.available) return s;
    }
    return { available: true };
  }

  editRevision(e: Entry): string {
    const source = isApiEntry(e) ? this.#modelSource(e).revision : undefined;
    let token = this.#edits.get(e);
    if (!token || token.source !== source) {
      token = { source, revision: randomUUID() };
      this.#edits.set(e, token);
    }
    return token.revision;
  }

  view(e: Entry): ProviderView {
    const v: ProviderView = {
      editRevision: this.editRevision(e),
      id: e.id,
      type: e.type,
      name: e.name,
      enabled: e.enabled,
      visibleModels: [...e.visibleModels],
      manualModels: [...e.manualModels],
      caps: this.caps(e),
      status: this.status(e),
    };
    if (isApiEntry(e)) {
      v.modelRevision = this.#modelSource(e).revision;
      v.baseUrl = e.baseUrl;
      if (e.fim) v.fim = e.fim;
      const legacy = legacyBaseUrl(e);
      const set = this.credentials.has(e.id, e.baseUrl, legacy);
      v.key = { set, ...(set ? { hint: this.credentials.hint(e.id, e.baseUrl, legacy) } : {}) };
    }
    if (e.type === 'agent') {
      v.kind = e.kind;
      const tier = this.isolation(e);
      if (tier) v.isolation = tier;
    }
    return v;
  }

  purposeViews(): PurposeView[] {
    return this.purposes.map((d) => ({
      id: d.id,
      plugin: d.plugin,
      needs: d.needs,
      key: purposeKey(d.id),
      value: this.purposeValue(d.id),
      allowDefault: !!d.allowDefault,
      allowLast: !!d.allowLast,
      ...(d.fallback ? { fallback: { key: fallbackKey(d.id), value: this.purposeValue(d.id, 'fallback') } } : {}),
    }));
  }

  /** A purpose's value, or its backup's ('' when it takes none). */
  purposeValue(id: string, which: Which = 'own'): string {
    const d = this.purposes.find((p) => p.id === id);
    if (which === 'fallback' && !d?.fallback) return '';
    const fallback = which === 'fallback' ? '' : (d?.default ?? '');
    if (!d || !this.#settings) return fallback;
    try {
      return this.#settings.string((which === 'fallback' ? fallbackKey(id) : purposeKey(id)) as never);
    } catch {
      return fallback;
    }
  }

  /** Whether a purpose has a backup to run on: its own choice is set (off
   * stays off) and the backup is another one. */
  hasFallback(id: string): boolean {
    const own = this.purposeValue(id).trim();
    const backup = this.purposeValue(id, 'fallback').trim();
    return own !== '' && backup !== '' && backup !== own;
  }

  // ---- models ----

  /** The models the entry offers as last read, with those added by hand
   * and those shown (a shown model stays choosable when the endpoint
   * stops listing it). */
  async models(e: Entry, o: { machine?: string; refresh?: boolean; signal?: AbortSignal } = {}): Promise<ProviderModelsResponse> {
    const list = await this.#listModels(e, !!o.refresh, o.signal, o.machine);
    const discovered = list?.models ?? [];
    return {
      models: projectModels(e, discovered),
      discoveredCount: discovered.length,
      ...(list?.unavailable ? { unavailable: true } : {}),
      ...(list?.fetchedAt ? { fetchedAt: list.fetchedAt } : {}),
    };
  }

  // A connection test and a refresh use the same writer. Invalidate an
  // older read before starting a new one, even if the transport ignores
  // cancellation. Cache-only reads never supersede a writer.
  async #listModels(e: Entry, refresh: boolean, caller?: AbortSignal, machine?: string): Promise<ModelList | undefined> {
    const stale = () => new Fail('model_unavailable', 409, 'model source changed');
    caller?.throwIfAborted();
    if (this.#closed) throw stale();
    this.reload();
    if (this.#closed || this.get(e.id) !== e) throw stale();
    const source = isApiEntry(e) ? this.#modelSource(e) : undefined;
    const scope = source?.scope ?? e.type;
    const controller = new AbortController();
    const signals = [controller.signal];
    if (caller) signals.push(caller);
    if (source || !caller) signals.push(AbortSignal.timeout(MODELS_TIMEOUT_MS * (source ? 1 : 3)));
    const signal = AbortSignal.any(signals);
    let claim: { token: symbol | undefined } | undefined;
    const valid = () =>
      !this.#closed &&
      this.get(e.id) === e &&
      (!source || this.#modelSources.get(e.id) === source) &&
      (!claim || this.#discoveries.get(e) === claim.token);
    const read = { entry: e, valid, stop: () => controller.abort(stale()) };
    const check = () => {
      signal.throwIfAborted();
      this.reload();
      if (!this.#reads.has(read) || !valid()) throw stale();
    };
    const cache: EntryModels = {
      get: async () => {
        check();
        claim = { token: this.#discoveries.get(e) };
        const cached = await waitForResult(this.#cache.get(e.id, scope), signal);
        check();
        return cached;
      },
      refresh: async (load) => {
        check();
        const token = Symbol();
        claim = { token };
        this.#discoveries.set(e, token);
        this.#retireStale(e);
        // Aborting a predecessor can synchronously start another refresh.
        check();
        const models = await waitForResult(load(), signal);
        check();
        const at = this.#now();
        await waitForResult(this.#cache.put(e.id, models, at, scope), signal);
        check();
        return { models, fetchedAt: new Date(at).toISOString() };
      },
    };
    this.#reads.add(read);
    try {
      if (isApiEntry(e)) {
        const list = await (refresh ? cache.refresh(() => listModels(this.#call(e), signal)) : cache.get());
        check();
        return list;
      }
      for (const x of this.#ext[e.type]) {
        if (!x.models) continue;
        const list = await waitForResult(x.models(e, { machine, refresh, signal, cache }), signal);
        check();
        if (list) return list;
      }
      return undefined;
    } catch (error) {
      if (controller.signal.aborted) throw controller.signal.reason;
      throw error;
    } finally {
      this.#reads.delete(read);
    }
  }

  /** Whether the entry shows model (an empty list shows every one). */
  shows(e: Entry, model: string): boolean {
    return shows(e, model);
  }

  // ---- purposes ----

  /** The entry and model a purpose (or its backup) uses now, or why none. */
  async resolve(purposeId: string, which: Which = 'own'): Promise<Resolution> {
    const decl = this.purposes.find((p) => p.id === purposeId);
    if (!decl) return { ok: false, code: 'not_configured', status: 400, detail: {} };
    const p = parsePurpose(this.purposeValue(purposeId, which));
    if (!p) return { ok: false, decl, code: 'not_configured', status: 400, detail: {} };
    const detail = { provider: p.provider, ...(p.model ? { model: p.model } : {}) };
    const entry = this.get(p.provider);
    if (!entry) return { ok: false, decl, code: 'provider_missing', status: 400, detail };
    const st = this.status(entry);
    if (!st.available) return { ok: false, decl, code: st.reason ?? 'provider_unavailable', status: 503, detail };
    let caps = this.caps(entry);
    // Only an agent has a default model of its own, and a model chosen last.
    if (p.model === '' && (!decl.allowDefault || entry.type !== 'agent'))
      return { ok: false, decl, code: 'not_configured', status: 400, detail };
    if (p.model === LAST && (!decl.allowLast || entry.type !== 'agent'))
      return { ok: false, decl, code: 'not_configured', status: 400, detail };
    if (p.model && p.model !== LAST) {
      if (!this.shows(entry, p.model)) return { ok: false, decl, code: 'model_unavailable', status: 400, detail };
      if (entry.type === 'local') {
        // The local engine's models each do one thing.
        const m = (await this.models(entry)).models.find((x) => x.id === p.model);
        if (!m) return { ok: false, decl, code: 'model_unavailable', status: 400, detail };
        if (m.caps) caps = m.caps;
      }
    }
    if (!caps.includes(decl.needs)) {
      const why =
        entry.type === 'agent' || entry.type === 'local'
          ? this.#ext[entry.type].map((x) => x.missing?.(entry, decl.needs)).find(Boolean)
          : undefined;
      return { ok: false, decl, code: why ?? 'model_unavailable', status: why ? 503 : 400, detail };
    }
    return { ok: true, decl, entry, model: p.model, caps };
  }

  /** Resets the purposes and backups that use entry id to their defaults. */
  #releasePurposes(id: string): void {
    if (!this.#settings) return;
    for (const d of this.purposes) {
      for (const which of d.fallback ? (['own', 'fallback'] as const) : (['own'] as const)) {
        if (parsePurpose(this.purposeValue(d.id, which))?.provider !== id) continue;
        const key = which === 'fallback' ? fallbackKey(d.id) : purposeKey(d.id);
        try {
          this.#settings.reset(key, '');
        } catch (e) {
          this.#log(`ai providers: reset ${key}: ${(e as Error).message}`);
        }
      }
    }
  }

  // ---- calls to API entries ----

  #resolveKey(e: ApiEntry): string {
    const cred = this.credentials.resolve(e.id, e.baseUrl, legacyBaseUrl(e));
    if (cred.status === 'mismatch') {
      this.#log(`ai providers: refusing credential for ${e.id}: endpoint does not match bound baseUrl`);
      throw new ProviderFail('auth_required', 503, { id: e.id }, { message: 'credential bound to another endpoint' });
    }
    if (cred.status === 'unreadable' || (needsKey(e) && cred.status !== 'ok')) throw new ProviderFail('auth_required', 503, { id: e.id });
    return cred.status === 'ok' ? cred.apiKey : '';
  }

  #call(e: ApiEntry): Call {
    return { entry: e, key: this.#resolveKey(e), fetch: this.#fetch };
  }

  #apiEntry(id: string): ApiEntry {
    const e = this.get(id);
    if (!e || !isApiEntry(e)) throw new ProviderFail('provider_missing', 400, { id });
    if (!e.enabled) throw new ProviderFail('provider_disabled', 503, { id });
    this.#resolveKey(e);
    return e;
  }

  async generate(id: string, req: TextRequest): Promise<TextResult> {
    return generateCall(this.#call(this.#apiEntry(id)), req);
  }

  async fim(id: string, req: FimRequest): Promise<FimResult> {
    return fimCall(this.#call(this.#apiEntry(id)), req);
  }

  /** Whether the entry answers: its list of models, and how long it took. */
  async test(id: string, signal: AbortSignal): Promise<{ ok: true; latencyMs: number; models: number }> {
    const e = this.#apiEntry(id);
    const t0 = this.#now();
    const list = await this.#listModels(e, true, signal);
    this.notifyChanged(e.id);
    return { ok: true, latencyMs: Math.max(0, this.#now() - t0), models: list!.models.length };
  }

  // ---- edits ----

  #assertWritable(): void {
    if (this.#bundleConflict) throw providerChanged();
  }

  #newId(type: ProviderType, name: string): string {
    const slug = name
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 24);
    const stem = slug && ID_RE.test(slug) ? slug : type;
    const taken = (id: string) =>
      !!this.get(id) || this.credentials.hasRecord(id) || (AGENT_KINDS as readonly string[]).includes(id) || id === LOCAL_ID;
    if (!taken(stem)) return stem;
    for (let i = 2; ; i++) if (!taken(`${stem}-${i}`)) return `${stem}-${i}`;
  }

  #commitPaired(nextEntries: Entry[], id: string, change: CredentialChange): void {
    const prov = this.file.prepareSave(nextEntries);
    const cred = this.credentials.prepareChange(id, change);
    if (!cred.changed) {
      this.#withPairLock(() => this.file.save(nextEntries, () => this.credentials.assertWritable(), { lock: false }));
      return;
    }
    if (this.#bundleDir) {
      const providersEntry: BundleEntry = prov.expected.exists
        ? { path: this.file.path, data: prov.text, expected: prov.expected, private: false, rollbackData: prov.rollbackData! }
        : { path: this.file.path, data: prov.text, expected: prov.expected, private: false };
      const credsEntry: BundleEntry = cred.expected.exists
        ? { path: this.credentials.path, data: cred.text, expected: cred.expected, private: true, rollbackData: cred.rollbackData! }
        : { path: this.credentials.path, data: cred.text, expected: cred.expected, private: true };
      try {
        const [provSig, credSig] = commitBundle({
          dir: this.#bundleDir,
          bundleId: 'providers',
          entries: [providersEntry, credsEntry],
          changed: providerChanged,
          lock: this.#lockOpts,
          onRollback: (index, sig) => {
            if (index === 0) this.file.adoptSig(sig);
            else if (index === 1) this.credentials.adoptSig(sig);
          },
        });
        this.file.commitPrepared(nextEntries, prov.text, provSig!);
        this.credentials.commitPrepared(id, cred.next, cred.record, credSig!);
      } catch (err) {
        if (err instanceof BundleRollbackError) {
          this.#log(`ai providers: ${err.message}`);
          this.#bundleConflict = true;
        }
        throw err;
      }
    } else {
      // Memory-only mode: constructor enforces both paths are empty when #bundleDir is undefined,
      // so neither write touches disk and no multi-file rollback is needed.
      this.file.save(nextEntries, () => this.credentials.assertWritable());
      if (change.kind === 'set') this.credentials.set(id, change.apiKey, change.baseUrl);
      else this.credentials.delete(id);
    }
  }

  create(n: NewEntry): Entry {
    this.#assertWritable();
    let e: Entry;
    switch (n.type) {
      case 'agent': {
        if (!n.kind || !(AGENT_KINDS as readonly string[]).includes(n.kind)) throw bad('kind must be a coding agent');
        if (this.get(n.kind)) throw new Fail('exists', 409, `${n.kind} is in the list`);
        e = { id: n.kind, type: 'agent', kind: n.kind, name: '', enabled: true, visibleModels: [], manualModels: [] };
        break;
      }
      case 'local': {
        if (this.get(LOCAL_ID)) throw new Fail('exists', 409, 'the local engine is in the list');
        e = { id: LOCAL_ID, type: 'local', name: '', enabled: true, visibleModels: [], manualModels: [] };
        break;
      }
      case 'openai':
      case 'anthropic':
      case 'gemini':
      case 'openai-compatible': {
        const type: ApiType = n.type;
        const raw = n.baseUrl?.trim() || (type === 'openai-compatible' ? '' : DEFAULT_BASE_URLS[type]);
        const u = checkBaseUrl(raw);
        if (!u.ok) throw bad(`baseUrl: ${u.why}`);
        const name =
          cleanName(n.name ?? '') ||
          (type === 'openai' ? 'OpenAI' : type === 'anthropic' ? 'Anthropic' : type === 'gemini' ? 'Google Gemini' : new URL(u.url).host);
        const id = this.#newId(type, name);
        e = { id, type, name, enabled: true, baseUrl: u.url, visibleModels: [], manualModels: [] };
        if (n.fim) {
          if (type !== 'openai-compatible') throw bad('code completion needs an OpenAI-compatible endpoint');
          e.fim = n.fim;
        }
        break;
      }
      default:
        throw bad('unknown provider type');
    }
    if (n.apiKey !== undefined) {
      if (!isApiEntry(e)) throw bad('only API providers have a key');
      this.#checkKey(n.apiKey);
    }
    const nextEntries = [...this.entries(), e];
    if (n.apiKey && isApiEntry(e)) {
      this.#commitPaired(nextEntries, e.id, { kind: 'set', apiKey: n.apiKey.trim(), baseUrl: e.baseUrl });
    } else if (isApiEntry(e)) {
      this.#withPairLock(() => this.file.save(nextEntries, () => this.credentials.assertWritable(), { lock: false }));
    } else {
      this.file.save(nextEntries, undefined, { lock: this.#lockOpts });
    }
    this.#changed();
    return e;
  }

  update(id: string, p: EntryPatch): Entry {
    this.#assertWritable();
    const cur = this.get(id);
    if (!cur) throw new Fail('not_found', 404, `no provider ${id}`);
    const next: Entry = { ...cur, visibleModels: [...cur.visibleModels], manualModels: [...cur.manualModels] } as Entry;
    if (p.enabled !== undefined) {
      if (typeof p.enabled !== 'boolean') throw bad('enabled must be true or false');
      next.enabled = p.enabled;
    }
    if (p.visibleModels !== undefined) next.visibleModels = cleanModels(p.visibleModels, 'visibleModels');
    if (p.manualModels !== undefined) next.manualModels = cleanModels(p.manualModels, 'manualModels');
    if (p.name !== undefined) {
      const n = cleanName(p.name);
      if (isApiEntry(next) && !n) throw bad('name is empty');
      next.name = n;
    }
    if (p.baseUrl !== undefined || p.fim !== undefined) {
      if (!isApiEntry(next)) throw bad('only API providers have an endpoint');
      if (p.baseUrl !== undefined) {
        const u = checkBaseUrl(String(p.baseUrl));
        if (!u.ok) throw bad(`baseUrl: ${u.why}`);
        next.baseUrl = u.url;
      }
      if (p.fim === null) delete next.fim;
      else if (p.fim !== undefined) {
        if (next.type !== 'openai-compatible') throw bad('code completion needs an OpenAI-compatible endpoint');
        next.fim = p.fim;
      }
    }
    this.file.save(
      this.entries().map((e) => (e.id === id ? next : e)),
      undefined,
      { lock: this.#lockOpts },
    );
    const retargeted = isApiEntry(cur) && isApiEntry(next) && (cur.baseUrl !== next.baseUrl || cur.fim !== next.fim);
    if (retargeted) this.#modelSources.delete(id);
    this.#changed(retargeted ? id : undefined);
    return next;
  }

  remove(id: string): void {
    this.#assertWritable();
    if (!this.get(id)) throw new Fail('not_found', 404, `no provider ${id}`);
    this.#commitPaired(
      this.entries().filter((e) => e.id !== id),
      id,
      { kind: 'delete' },
    );
    this.#modelSources.delete(id);
    void this.#cache.delete(id).catch(() => {});
    this.#releasePurposes(id);
    this.#changed();
  }

  #checkKey(key: unknown): void {
    if (typeof key !== 'string' || !key.trim()) throw bad('apiKey is empty');
    if (key.length > 4096 || /[\s\u0000-\u001f]/.test(key.trim())) throw bad('apiKey must be one line of at most 4096 characters');
  }

  setKey(id: string, key: string): void {
    this.#assertWritable();
    const e = this.get(id);
    if (!e) throw new Fail('not_found', 404, `no provider ${id}`);
    if (!isApiEntry(e)) throw bad('only API providers have a key');
    this.#checkKey(key);
    this.#withPairLock(() => this.credentials.set(id, key.trim(), e.baseUrl, { lock: false }));
    this.#modelSource(e);
    this.notifyChanged(id);
  }

  deleteKey(id: string): boolean {
    this.#assertWritable();
    if (!this.get(id)) throw new Fail('not_found', 404, `no provider ${id}`);
    const had = this.#withPairLock(() => this.credentials.delete(id, { lock: false }));
    if (had) {
      this.#modelSources.delete(id);
      this.notifyChanged(id);
    }
    return had;
  }

  /** The kinds of entry that can be added now. */
  addable(): Addable[] {
    return [
      { type: 'openai' },
      { type: 'anthropic' },
      { type: 'gemini' },
      { type: 'openai-compatible' },
      ...AGENT_KINDS.map((kind) => ({ type: 'agent' as const, kind, ...(this.get(kind) ? { exists: true } : {}) })),
      { type: 'local', ...(this.get(LOCAL_ID) ? { exists: true } : {}) },
    ];
  }

  async close(): Promise<void> {
    this.#closed = true;
    for (const read of [...this.#reads]) read.stop();
    await this.#cache.close?.();
  }
}

export type { ModelInfo };
