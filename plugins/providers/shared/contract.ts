/** The kinds of entry, in the order the Add menu lists them. */
export const PROVIDER_TYPES = ['openai', 'anthropic', 'gemini', 'openai-compatible', 'agent', 'local'] as const;
export type ProviderType = (typeof PROVIDER_TYPES)[number];

/** The entries that are HTTP endpoints with a base URL and a key. */
export const API_TYPES = ['openai', 'anthropic', 'gemini', 'openai-compatible'] as const;
export type ApiType = (typeof API_TYPES)[number];
export const isApiType = (t: string): t is ApiType => (API_TYPES as readonly string[]).includes(t);

export type AgentKind = string;

/** How an OpenAI-compatible endpoint completes code between a prefix and a
 * suffix: OpenAI's legacy /completions with suffix (Ollama, llama.cpp's
 * server, vLLM, DeepSeek's beta), or Mistral's /fim/completions (Codestral). */
export const FIM_STYLES = ['completions-suffix', 'mistral-fim'] as const;
export type FimStyle = (typeof FIM_STYLES)[number];

/** What an entry (or one of its models) can do for a purpose. */
export type Capability = 'text' | 'fim' | 'speech' | `chat:${AgentKind}`;

export const DEFAULT_BASE_URLS: Record<'openai' | 'anthropic' | 'gemini', string> = {
  openai: 'https://api.openai.com/v1',
  anthropic: 'https://api.anthropic.com/v1',
  gemini: 'https://generativelanguage.googleapis.com/v1beta',
};

/** A model's id as endpoints name them (OpenRouter's have slashes). */
export const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$/;

/** A model an entry offers. */
export interface ModelInfo {
  id: string;
  name?: string;
  description?: string;
  /** What this model can do when it differs from its entry (the local
   * engine's models each do one thing). */
  caps?: Capability[];
  /** The local engine's: whether its file is installed. */
  installed?: boolean;
  /** The local engine's: recommended where it runs on a GPU, or on the CPU. */
  recommended?: 'gpu' | 'cpu';
}

/** An entry's models as last read. */
export interface ModelList {
  models: ModelInfo[];
  /** Discovery could not reach the host. Configured IDs remain usable. */
  unavailable?: true;
  /** When they were read (ISO), absent when never. */
  fetchedAt?: string;
}

export interface ProviderModelsResponse extends ModelList {
  /** Prefix supplied by discovery before the entry's configured IDs. */
  discoveredCount: number;
}

/** Whether an entry can be used now, and why not. */
export interface EntryStatus {
  available: boolean;
  /** An error code (errors.ts) when it cannot. */
  reason?: string;
}

/** An entry as the routes show it: never its key, only whether it has one
 * and, to admins, a hint of it. */
export interface ProviderView<Isolation extends string = string> {
  /** Opaque precondition for edits to this entry or its credential. */
  editRevision: string;
  /** Opaque for one hub process. Only equality matters. */
  modelRevision?: string;
  id: string;
  type: ProviderType;
  name: string;
  enabled: boolean;
  baseUrl?: string;
  fim?: FimStyle;
  kind?: AgentKind;
  isolation?: Isolation;
  visibleModels: string[];
  manualModels: string[];
  caps: Capability[];
  status: EntryStatus;
  key?: { set: boolean; hint?: string };
}

export function providerEditPath(entry: Pick<ProviderView, 'id' | 'editRevision'>, suffix: '' | '/models' | '/key' | '/test' = ''): string {
  return '/' + encodeURIComponent(entry.id) + suffix + '?expectedRevision=' + encodeURIComponent(entry.editRevision);
}

/** A purpose as the routes show it. */
export interface PurposeView {
  id: string;
  plugin: string;
  needs: Capability;
  key: string;
  value: string;
  allowDefault: boolean;
  allowLast: boolean;
  /** Its backup's setting and value, when it takes one ('' is none). */
  fallback?: { key: string; value: string };
}

export interface Addable {
  type: ProviderType;
  kind?: AgentKind;
  exists?: boolean;
}

export interface ProvidersResponse {
  rev: number;
  providers: ProviderView[];
  purposes: PurposeView[];
  addable: Addable[];
  problems?: readonly string[];
}

/** Which entry and model failed, and how the endpoint answered. */
export interface ProviderInfo {
  /** The registry entry's id. */
  id?: string;
  model?: string;
  /** The endpoint's HTTP status. */
  status?: number;
  /** The endpoint's own error code or type. */
  code?: string;
}

/** The model a chat starts with when it is the one chosen last. */
export const LAST = '@last';

/** A purpose's value split at its first slash. */
export function parsePurpose(value: string | undefined): { provider: string; model: string } | undefined {
  const v = (value ?? '').trim();
  const i = v.indexOf('/');
  if (i <= 0) return undefined;
  return { provider: v.slice(0, i), model: v.slice(i + 1) };
}

export const purposeValue = (provider: string, model: string): string => `${provider}/${model}`;
export const purposeKey = (id: string): string => `purpose.${id}`;

/** Whether the entry shows model (an empty list shows every one). */
export const shows = (p: Pick<ProviderView, 'visibleModels'>, model: string): boolean =>
  p.visibleModels.length === 0 || p.visibleModels.includes(model);

// The prefix is exactly what discovery returned, with all upstream metadata.
// Manually entered IDs and the visible allowlist can add rows, never replace
// a discovered row.
export function projectModels<T extends { id: string }>(
  entry: { manualModels: readonly string[]; visibleModels: readonly string[] },
  discovered: readonly T[],
): (T | { id: string })[] {
  const models: (T | { id: string })[] = [...discovered];
  const seen = new Set(models.map((m) => m.id));
  for (const id of [...entry.manualModels, ...entry.visibleModels]) {
    if (seen.has(id)) continue;
    seen.add(id);
    models.push({ id });
  }
  return models;
}
