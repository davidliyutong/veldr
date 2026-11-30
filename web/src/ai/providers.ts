// The AI provider registry in the UI (docs/features/44-ai-providers.md):
// the entries, the purposes and the models each entry offers, read from
// /api/p/providers and read again when the hub says they changed
// ({t: "changed"} on the providers feature's messages). Every feature that
// chooses a model reads them here; the settings tab's AI page edits them.

import { create } from 'zustand';
import { hasMessage, t } from '../i18n';
import { answer, failureCode, jsonInit, PluginError } from '../lib/pluginApi';
import type {
  ModelList,
  ProviderErrorDetail,
  ProvidersResponse,
  ProviderView,
  PurposeView,
  Addable,
  FimStyle,
  ProviderType,
  AgentKind,
} from './types';

const BASE = '/api/p/providers';

/** A failure of the registry's routes, or of a provider (with what the
 * endpoint said). */
export class ProviderError extends PluginError {
  constructor(
    code: string,
    message: string,
    readonly detail?: ProviderErrorDetail,
  ) {
    super(code, message);
  }
}

const fail = (r: Response, j: { error?: string; message?: string; detail?: unknown }) =>
  new ProviderError(
    failureCode(r, j),
    j.message ?? r.statusText,
    j.detail && typeof j.detail === 'object' ? (j.detail as ProviderErrorDetail) : undefined,
  );

async function call<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  return answer<T>(await fetch(BASE + path, { ...jsonInit(method, body), signal }), fail);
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

/** A provider failure as the user reads it: the code's text, then what
 * the endpoint said (its status and message), and which entry and model. */
export function providerErrorText(e: unknown, o: { names?: (id: string) => string } = {}): string {
  if (!(e instanceof PluginError)) return e instanceof Error ? e.message : String(e);
  const k = `aiProviders.error.${e.code}`;
  const head = hasMessage(k) ? t(k) : e.message || e.code;
  const d = e instanceof ProviderError ? e.detail : undefined;
  if (!d) return head;
  const who = [d.provider ? (o.names?.(d.provider) ?? d.provider) : '', d.model].filter(Boolean).join(' · ');
  const said = [d.status ? `HTTP ${d.status}` : '', d.message ?? d.upstreamCode ?? ''].filter(Boolean).join(': ');
  return [head, who && `(${who})`, said && `— ${said}`].filter(Boolean).join(' ');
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
  load(): Promise<void>;
  /** The entry's models as last read; asks the hub once per entry. */
  ensureModels(id: string, machine?: string): void;
  refreshModels(id: string, machine?: string): Promise<void>;
  /** Replaces one entry (an answer of the routes) without reading all. */
  put(view: ProviderView): void;
}

let loading: Promise<void> | undefined;

const modelKey = (id: string, machine?: string) => (machine ? `${id}\n${machine}` : id);

export const useProviders = create<ProvidersState>((set, get) => ({
  loaded: false,
  rev: 0,
  providers: [],
  purposes: [],
  addable: [],
  problems: [],
  models: {},
  load() {
    loading ??= (async () => {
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
        loading = undefined;
      }
    })();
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

/** What the providers feature's messages say: read the list again, and
 * forget the models read of the entries removed or pointed elsewhere (a
 * switch or a model shown changes no list). */
export function providersMessage(data: unknown): void {
  const d = data as { t?: string; rev?: number } | undefined;
  if (d?.t !== 'changed') return;
  if (typeof d.rev === 'number' && d.rev === useProviders.getState().rev) return;
  const before = new Map(useProviders.getState().providers.map((p) => [p.id, sourceOf(p)]));
  void useProviders
    .getState()
    .load()
    .then(() => {
      const after = new Map(useProviders.getState().providers.map((p) => [p.id, sourceOf(p)]));
      const stale = new Set([...before].filter(([id, src]) => after.get(id) !== src).map(([id]) => id));
      if (stale.size === 0) return;
      useProviders.setState((s) => ({
        models: Object.fromEntries(Object.entries(s.models).filter(([k]) => !stale.has(k.split('\n')[0]!))),
      }));
    });
}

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
