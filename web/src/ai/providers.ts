// The AI provider registry in the UI (docs/features/44-ai-providers.md):
// the entries, the purposes and the models each entry offers, read from
// /api/p/providers and read again when the hub says they changed
// ({t: "changed"} on the providers feature's messages). Every feature that
// chooses a model reads them here; the settings tab's AI page edits them.

import { create } from 'zustand';
import { t, type MessageNamespace } from '../i18n';
import { onReconnect } from '../lib/reconnect';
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
import type {
  ModelList,
  ProviderInfo,
  ProvidersResponse,
  ProviderView,
  PurposeView,
  Addable,
  FimStyle,
  ProviderType,
  AgentKind,
} from './types';

const BASE = '/api/p/providers';

/** A failure of the registry's routes, or of a provider: which entry and
 * model, and how its endpoint answered (provider); what it said is the
 * detail. */
export class ProviderError extends ApiError {
  constructor(
    code: string,
    message: string,
    readonly provider?: ProviderInfo,
    detail?: string,
    status = 0,
  ) {
    super(code, message, status, detail);
  }
}

/** The provider info of a failed answer, if it has one. */
export const providerInfoOf = (j: AnswerBody): ProviderInfo | undefined =>
  j.provider && typeof j.provider === 'object' ? (j.provider as ProviderInfo) : undefined;

const fail = (r: Response, j: AnswerBody) =>
  new ProviderError(failureCode(r, j), j.message ?? r.statusText, providerInfoOf(j), failureDetail(j), r.status);

async function call<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  return answer<T>(await request(BASE + path, { ...jsonInit(method, body), signal }), fail);
}

export const providersApi = {
  list: (signal?: AbortSignal) => call<ProvidersResponse>('GET', '', undefined, signal),
  create: (body: { type: ProviderType; name?: string; baseUrl?: string; fim?: FimStyle; kind?: AgentKind; apiKey?: string }) =>
    call<ProviderView>('POST', '', body),
  update: (
    id: string,
    body: Partial<{
      name: string;
      enabled: boolean;
      baseUrl: string;
      fim: FimStyle | null;
      visibleModels: string[];
      manualModels: string[];
    }>,
  ) => call<ProviderView>('PATCH', `/${encodeURIComponent(id)}`, body),
  remove: (id: string) => call<{ ok: true }>('DELETE', `/${encodeURIComponent(id)}`),
  setKey: (id: string, apiKey: string) => call<ProviderView>('PUT', `/${encodeURIComponent(id)}/key`, { apiKey }),
  deleteKey: (id: string) => call<ProviderView>('DELETE', `/${encodeURIComponent(id)}/key`),
  models: (id: string, machine?: string, signal?: AbortSignal) =>
    call<ModelList>(
      'GET',
      `/${encodeURIComponent(id)}/models${machine ? `?machine=${encodeURIComponent(machine)}` : ''}`,
      undefined,
      signal,
    ),
  refreshModels: (id: string, machine?: string, signal?: AbortSignal) =>
    call<ModelList>('POST', `/${encodeURIComponent(id)}/models`, machine ? { machine } : {}, signal),
  test: (id: string) => call<{ ok: true; latencyMs: number; models: number }>('POST', `/${encodeURIComponent(id)}/test`, {}),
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

interface ModelsState extends Partial<ModelList> {
  loading?: boolean;
  refreshing?: boolean;
  error?: string;
}

interface ProvidersState {
  loaded: boolean;
  rev: number;
  providers: ProviderView[];
  purposes: PurposeView[];
  addable: Addable[];
  problems: string[];
  error?: string;
  /** Each entry's models, by its id (and machine for agents: id\nmachine). */
  models: Record<string, ModelsState>;
  load(force?: boolean): Promise<void>;
  /** The entry's models as last read; asks the hub once per entry. */
  ensureModels(id: string, machine?: string): void;
  refreshModels(id: string, machine?: string): Promise<void>;
  /** Replaces one entry (an answer of the routes) without reading all. */
  put(view: ProviderView): void;
}

let loading: Promise<void> | undefined;
let reloadNeeded = false;

const modelKey = (id: string, machine?: string) => (machine ? `${id}\n${machine}` : id);

export const useProviders = create<ProvidersState>((set, get) => ({
  loaded: false,
  rev: 0,
  providers: [],
  purposes: [],
  addable: [],
  problems: [],
  models: {},
  load(force = false) {
    if (loading) {
      if (!force) return loading;
      reloadNeeded = true;
      return loading.then(() => loading ?? Promise.resolve());
    }
    const run = async (): Promise<void> => {
      try {
        const r = await providersApi.list();
        set({
          loaded: true,
          rev: r.rev,
          providers: r.providers,
          purposes: r.purposes,
          addable: r.addable,
          problems: r.problems ?? [],
          error: undefined,
        });
      } catch (e) {
        set({ loaded: true, error: providerErrorText(e) });
      } finally {
        if (reloadNeeded) {
          reloadNeeded = false;
          loading = run();
        } else {
          loading = undefined;
        }
      }
    };
    loading = run();
    return loading;
  },
  ensureModels(id, machine) {
    const k = modelKey(id, machine);
    if (get().models[k]) return;
    set((s) => ({ models: { ...s.models, [k]: { loading: true } } }));
    void providersApi
      .models(id, machine)
      .then((list) => set((s) => ({ models: { ...s.models, [k]: { ...list } } })))
      .catch((e: unknown) => set((s) => ({ models: { ...s.models, [k]: { error: providerErrorText(e) } } })));
  },
  async refreshModels(id, machine) {
    const k = modelKey(id, machine);
    set((s) => ({ models: { ...s.models, [k]: { ...s.models[k], refreshing: true, error: undefined } } }));
    try {
      const list = await providersApi.refreshModels(id, machine);
      set((s) => ({ models: { ...s.models, [k]: { ...list } } }));
    } catch (e) {
      set((s) => ({ models: { ...s.models, [k]: { ...s.models[k], refreshing: false, error: providerErrorText(e) } } }));
    }
  },
  put(view) {
    set((s) => ({
      providers: s.providers.some((p) => p.id === view.id) ? s.providers.map((p) => (p.id === view.id ? view : p)) : [...s.providers, view],
    }));
  },
}));

/** The models of an entry as last read (and machine, for agents). */
export function modelsOf(id: string, machine?: string): ModelsState | undefined {
  return useProviders.getState().models[modelKey(id, machine)];
}

export function useModels(id: string | undefined, machine?: string): ModelsState | undefined {
  return useProviders((s) => (id ? s.models[modelKey(id, machine)] : undefined));
}

/** What the models an entry lists depend on: its endpoint and key (an
 * agent's or the local engine's on nothing the list holds). */
const sourceOf = (p: ProviderView) => JSON.stringify([p.type, p.baseUrl ?? '', p.fim ?? '', p.key?.set ?? false, p.key?.hint ?? '']);

/** Drops cached model lists for provider id so mounted pickers re-fetch from the hub. */
export function invalidateProviderModels(id: string): void {
  useProviders.setState((s) => {
    const entries = Object.entries(s.models);
    if (!entries.some(([k]) => k.split('\n')[0] === id)) return s;
    return {
      models: Object.fromEntries(entries.filter(([k]) => k.split('\n')[0] !== id)),
    };
  });
}

/** What the providers feature's messages say: read the list again, and
 * forget the models read of the entries removed or pointed elsewhere (a
 * switch or a model shown changes no list). */
export function providersMessage(data: unknown): void {
  const d = data as { t?: string; rev?: number; providerId?: string } | undefined;
  if (d?.t !== 'changed') return;
  const explicitlyStale = typeof d.providerId === 'string' && d.providerId ? d.providerId : undefined;
  if (!explicitlyStale && typeof d.rev === 'number' && d.rev === useProviders.getState().rev) return;
  const before = new Map(useProviders.getState().providers.map((p) => [p.id, sourceOf(p)]));
  void useProviders
    .getState()
    .load(true)
    .then(() => {
      const after = new Map(useProviders.getState().providers.map((p) => [p.id, sourceOf(p)]));
      const stale = new Set([...before].filter(([id, src]) => after.get(id) !== src).map(([id]) => id));
      if (explicitlyStale) stale.add(explicitlyStale);
      if (stale.size === 0) return;
      useProviders.setState((s) => ({
        models: Object.fromEntries(Object.entries(s.models).filter(([k]) => !stale.has(k.split('\n')[0]!))),
      }));
    });
}

onReconnect(() => {
  if (useProviders.getState().loaded) {
    const before = new Map(useProviders.getState().providers.map((p) => [p.id, sourceOf(p)]));
    void useProviders
      .getState()
      .load(true)
      .then(() => {
        const after = new Map(useProviders.getState().providers.map((p) => [p.id, sourceOf(p)]));
        const stale = new Set([...before].filter(([id, src]) => after.get(id) !== src).map(([id]) => id));
        stale.add('local');
        useProviders.setState((s) => ({
          models: Object.fromEntries(Object.entries(s.models).filter(([k]) => !stale.has(k.split('\n')[0]!))),
        }));
      });
  }
});

/** The entry's name for people: the user's, else its kind's. */
export function providerName(
  p: Pick<ProviderView, 'name' | 'type' | 'kind' | 'id'>,
  agentTitle?: (kind: string) => string | undefined,
): string {
  if (p.name) return p.name;
  if (p.type === 'agent' && p.kind) return agentTitle?.(p.kind) ?? p.kind;
  if (p.type === 'local') return t('aiProviders.type.local');
  return p.id;
}
