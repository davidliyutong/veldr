// The AI provider registry as the hub's routes show it
// (backend/features/providers/types.ts; docs/features/44-ai-providers.md).

export type ProviderType = 'openai' | 'anthropic' | 'gemini' | 'openai-compatible' | 'agent' | 'local';
export type ApiType = 'openai' | 'anthropic' | 'gemini' | 'openai-compatible';
/** A coding agent's kind (conversation/kinds.ts, the registry's agents
 * with a chat); an agent entry's id is its kind. */
export type AgentKind = string;
export type FimStyle = 'completions-suffix' | 'mistral-fim';
export type Capability = 'text' | 'fim' | 'speech' | `chat:${AgentKind}`;

export const API_TYPES: readonly ApiType[] = ['openai', 'anthropic', 'gemini', 'openai-compatible'];
export const FIM_STYLES: readonly FimStyle[] = ['completions-suffix', 'mistral-fim'];
export const isApiType = (t: string): t is ApiType => (API_TYPES as readonly string[]).includes(t);

export const DEFAULT_BASE_URLS: Record<'openai' | 'anthropic' | 'gemini', string> = {
  openai: 'https://api.openai.com/v1',
  anthropic: 'https://api.anthropic.com/v1',
  gemini: 'https://generativelanguage.googleapis.com/v1beta',
};

export interface EntryStatus {
  available: boolean;
  reason?: string;
}

export interface ProviderView {
  id: string;
  type: ProviderType;
  name: string;
  enabled: boolean;
  baseUrl?: string;
  fim?: FimStyle;
  kind?: AgentKind;
  visibleModels: string[];
  manualModels: string[];
  caps: Capability[];
  status: EntryStatus;
  key?: { set: boolean; hint?: string };
}

export interface PurposeView {
  id: string;
  plugin: string;
  needs: Capability;
  key: string;
  value: string;
  allowDefault: boolean;
  allowLast: boolean;
  /** Its backup's setting and value, when it takes one ('' is none): what
   * its feature runs on when its own choice cannot be used or fails. */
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
  problems?: string[];
}

export interface ModelInfo {
  id: string;
  name?: string;
  description?: string;
  caps?: Capability[];
  installed?: boolean;
  recommended?: 'gpu' | 'cpu';
}

export interface ModelList {
  models: ModelInfo[];
  fetchedAt?: string;
}

/** Which entry and model a provider's failure is of, and how its endpoint
 * answered: the answer's provider (backend/features/providers/errors.ts
 * ProviderInfo); what the endpoint said is the failure's detail. */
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
