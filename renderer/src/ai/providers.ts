// @state models | Hub provider and optional machine | provider changes invalidate requests | fetch again | discard derived entries only | Provider discovery and agent model lists
// @state-input provider-models | Provider changes invalidate the model list fetched through the hub
// @state-input window-access | A session change aborts discovery and resets the list
// @state-input machine-list | Machine replacement or a readiness change retires only that machine's models
// The AI provider registry in the UI (docs/features/44-ai-providers.md):
// the entries, the purposes and the models each entry offers, read from
// /api/p/providers and read again when the hub says they changed
// ({t: "changed"} on the providers feature's messages). Every feature that
// chooses a model reads them here; the settings tab's AI page edits them.

import { listReader, readOwner } from '../lib/listReader';
import { create } from 'zustand';
import { t, type MessageNamespace } from '../i18n';
import {
  answer,
  apiErrorText,
  ApiError,
  errorText,
  failureCode,
  failureDetail,
  hubMessage,
  jsonInit,
  knownCodeText,
  request,
  withDetail,
  type AnswerBody,
} from '../lib/api';
import type { providers as Contract } from '../core/builtinContracts';
import { beginModelsLoad, beginModelsRefresh, failModels, receiveModels, shouldFetchModels, type ModelsState } from './modelsState';

export {
  beginModelsLoad,
  beginModelsRefresh,
  discoveredModels,
  failModels,
  isModelsUnavailable,
  modelsFetchedAt,
  receiveModels,
  settledModels,
  shouldFetchModels,
  type ModelsError,
  type ModelsLoading,
  type ModelsReady,
  type ModelsRefreshing,
  type ModelsState,
  type ModelsUnavailable,
  type SettledModelsState,
} from './modelsState';

const BASE = '/api/p/providers';

/** A failure of the registry's routes, or of a provider: which entry and
 * model, and how its endpoint answered (provider); what it said is the
 * detail. */
export class ProviderError extends ApiError {
  constructor(
    code: string,
    message: string,
    readonly provider?: Contract.ProviderInfo,
    detail?: string,
    status = 0,
  ) {
    super(code, message, status, detail);
  }
}

/** The provider info of a failed answer, if it has one. */
export const providerInfoOf = (j: AnswerBody): Contract.ProviderInfo | undefined =>
  j.provider && typeof j.provider === 'object' ? (j.provider as Contract.ProviderInfo) : undefined;

const fail = (r: Response, j: AnswerBody) =>
  new ProviderError(failureCode(r, j), j.message ?? r.statusText, providerInfoOf(j), failureDetail(j), r.status);

export async function providerRequest<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const generation = sessionGeneration;
  const result = await answer<T>(await request(BASE + path, { ...jsonInit(method, body), signal }), fail);
  if (generation !== sessionGeneration) throw new DOMException('Session changed', 'AbortError');
  return result;
}

export const providersApi = {
  list: (signal?: AbortSignal) => providerRequest<Contract.ProvidersResponse>('GET', '', undefined, signal),
  models: (id: string, machine?: string, signal?: AbortSignal) =>
    providerRequest<Contract.ProviderModelsResponse>(
      'GET',
      `/${encodeURIComponent(id)}/models${machine ? `?machine=${encodeURIComponent(machine)}` : ''}`,
      undefined,
      signal,
    ),
};

/** A provider's failure as the user reads it: its code's text (under
 * namespaces, then the common ones), which entry and model (names says an
 * entry's name), then what the endpoint said: its HTTP status, and its
 * message (the detail) or its own code. A failure of no provider reads as
 * apiErrorText says it. */
export function providerFailureText(e: ApiError, names: (id: string) => string, ...namespaces: MessageNamespace[]): string {
  const info = e instanceof ProviderError ? e.provider : undefined;
  if (!info) return apiErrorText(e, ...namespaces);
  const known = knownCodeText(e.code, ...namespaces);
  const head = known ?? t('failure.unexpected', { code: e.code });
  const who = [info.id ? names(info.id) : '', info.model].filter(Boolean).join(' · ');
  const detail = e.detail?.trim() || undefined;
  const said = [info.status ? `HTTP ${info.status}` : '', detail ?? info.code ?? ''].filter(Boolean).join(': ');
  return withDetail(who ? `${head} (${who})` : head, said || (known === undefined ? hubMessage(e) : undefined));
}

/** A failure of the registry or a provider as the user reads it
 * (providerFailureText); names says an entry's name (default: its id). */
export function providerErrorText(e: unknown, o: { names?: (id: string) => string } = {}): string {
  if (!(e instanceof ApiError)) return errorText(e);
  return providerFailureText(e, o.names ?? ((id) => id), 'aiProviders.error');
}

interface ProvidersState {
  loaded: boolean;
  rev: number;
  providers: Contract.ProviderView[];
  purposes: Contract.PurposeView[];
  addable: Contract.Addable[];
  problems: readonly string[];
  error?: string;
  /** Each entry's models, by its id (and machine for agents: id\nmachine). */
  models: Record<string, ModelsState>;
  load(force?: boolean): Promise<void>;
  /** The entry's models as last read; asks the hub once per entry. */
  ensureModels(id: string, machine?: string): void;
  refreshModels(id: string, machine: string | undefined, read: RefreshModels): Promise<void>;
  /** Replaces one entry (an answer of the routes) without reading all. */
  put(view: Contract.ProviderView, previous?: Contract.ProviderView): void;
  removed(previous: Contract.ProviderView): void;
}

let sessionGeneration = 0;
let resume = false;

const registry = listReader(
  (signal) => providersApi.list(signal),
  (r) => {
    const current = new Map(r.providers.map((p) => [p.id, p]));
    for (const p of useProviders.getState().providers) reconcileModels(p, current.get(p.id));
    useProviders.setState({
      loaded: true,
      rev: r.rev,
      providers: r.providers,
      purposes: r.purposes,
      addable: r.addable,
      problems: r.problems ?? [],
      error: undefined,
    });
  },
  (e) => useProviders.setState({ loaded: true, error: providerErrorText(e) }),
);

export const modelKey = (id: string, machine?: string) => (machine ? `${id}\n${machine}` : id);

type RefreshModels = (signal: AbortSignal) => Promise<Contract.ProviderModelsResponse>;
type ModelRequest = { id: string; machine?: string; key: string; refresh?: RefreshModels };

function publishModels(key: string, entry: ModelsState) {
  useProviders.setState((s) => ({ models: { ...s.models, [key]: entry } }));
}

const modelReads = readOwner(
  ({ id, machine, key, refresh }: ModelRequest, signal) => {
    publishModels(key, refresh ? beginModelsRefresh(useProviders.getState().models[key]) : beginModelsLoad());
    signal.throwIfAborted();
    return refresh ? refresh(signal) : providersApi.models(id, machine, signal);
  },
  // Store discovery only. The picker projects the current configured IDs,
  // even if those changed while this response was in flight.
  (response, { key }) => publishModels(key, receiveModels(response)),
  (error, { key }) => publishModels(key, failModels(useProviders.getState().models[key], providerErrorText(error))),
);

// A change broadcast can arrive before the command reply. Never restore
// a deleted entry or overwrite a newer one with that late receipt.
function acceptReceipt(id: string, previous?: Contract.ProviderView, saved?: Contract.ProviderView) {
  const current = useProviders.getState().providers.find((row) => row.id === id);
  if (current?.editRevision === saved?.editRevision) return false;
  if (current?.editRevision !== previous?.editRevision) {
    void useProviders.getState().load(true);
    return false;
  }
  // A read started before the acknowledgement may still contain the old
  // value. Replace it without dropping updates to unrelated providers.
  if (registry.reset()) void useProviders.getState().load(true);
  return true;
}

export const useProviders = create<ProvidersState>((set, get) => ({
  loaded: false,
  rev: 0,
  providers: [],
  purposes: [],
  addable: [],
  problems: [],
  models: {},
  async load(force = false) {
    await registry.load(force).catch(() => {});
  },
  ensureModels(id, machine) {
    const k = modelKey(id, machine);
    if (!shouldFetchModels(get().models[k])) return;
    void modelReads.load(k, { id, machine, key: k }, 'join').catch(() => {});
  },
  async refreshModels(id, machine, refresh) {
    const key = modelKey(id, machine);
    await modelReads.load(key, { id, machine, key, refresh }, 'replace').catch(() => {});
  },
  removed(previous) {
    if (!acceptReceipt(previous.id, previous)) return;
    invalidateProviderModels(previous.id);
    set((s) => ({ providers: s.providers.filter((p) => p.id !== previous.id) }));
  },
  put(view, previous) {
    if (!acceptReceipt(view.id, previous, view)) return;
    const current = get().providers.find((p) => p.id === view.id);
    if (current) reconcileModels(current, view);
    set((s) => ({
      providers: s.providers.some((p) => p.id === view.id) ? s.providers.map((p) => (p.id === view.id ? view : p)) : [...s.providers, view],
    }));
  },
}));

// Hints can stay equal across credential rotations. The opaque source
// revision changes independently of provider labels and checkboxes.
function reconcileModels(previous: Contract.ProviderView, next?: Contract.ProviderView) {
  if (previous.type !== next?.type || previous.modelRevision !== next.modelRevision) invalidateProviderModels(previous.id);
}

function invalidateModels(matches: (id: string, machine?: string) => boolean) {
  modelReads.reset(({ id, machine }) => matches(id, machine));
  useProviders.setState((s) => {
    const entries = Object.entries(s.models);
    const keep = entries.filter(([key]) => {
      const [id, machine] = key.split('\n');
      return !matches(id, machine);
    });
    return keep.length === entries.length ? s : { models: Object.fromEntries(keep) };
  });
}

export function invalidateProviderModels(id: string) {
  invalidateModels((provider) => provider === id);
}

export function invalidateMachineModels(retired: ReadonlySet<string>) {
  invalidateModels((_, machine) => machine !== undefined && retired.has(machine));
}

export function providersMessage(data: unknown) {
  const d = data as { t?: string; rev?: number; providerId?: string } | undefined;
  if (d?.t !== 'changed') return;
  if (typeof d.providerId === 'string' && d.providerId) invalidateProviderModels(d.providerId);
  else if (typeof d.rev === 'number' && d.rev === useProviders.getState().rev) return;
  void useProviders.getState().load(true);
}

export function clearProviderReads() {
  sessionGeneration++;
  resume = registry.reset() || useProviders.getState().loaded || resume;
  modelReads.reset();
  useProviders.setState({ loaded: false, rev: 0, providers: [], purposes: [], addable: [], problems: [], models: {}, error: undefined });
}

export function resumeProviders() {
  if (resume) {
    resume = false;
    void useProviders.getState().load();
  }
}

/** The entry's name for people: the user's, else its kind's. */
export function providerName(
  p: Pick<Contract.ProviderView, 'name' | 'type' | 'kind' | 'id'>,
  agentTitle?: (kind: string) => string | undefined,
): string {
  if (p.name) return p.name;
  if (p.type === 'agent' && p.kind) return agentTitle?.(p.kind) ?? p.kind;
  if (p.type === 'local') return t('aiProviders.type.local');
  return p.id;
}
