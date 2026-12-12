// The AI provider registry's data model (docs/features/44-ai-providers.md):
// every way the product reaches a model, in one list the user edits, and
// the purposes the features assign to them. An entry is an API endpoint
// (OpenAI's Responses API, Anthropic's Messages API, or any endpoint that
// speaks OpenAI's Chat Completions), a coding agent signed in on the
// machines (its CLI), or the hub's local engine. Its key, when it has one,
// is kept apart (files.ts Credentials) and never leaves the hub.
import * as agentkinds from '#shared/agents/kinds.ts';
import type { Entity } from '#kernel/config/settings/index.ts';

/** The kinds of entry, in the order the Add menu lists them. */
export const PROVIDER_TYPES = ['openai', 'anthropic', 'gemini', 'openai-compatible', 'agent', 'local'] as const;
export type ProviderType = (typeof PROVIDER_TYPES)[number];

/** The entries that are HTTP endpoints with a base URL and a key. */
export const API_TYPES = ['openai', 'anthropic', 'gemini', 'openai-compatible'] as const;
export type ApiType = (typeof API_TYPES)[number];
export const isApiType = (t: string): t is ApiType => (API_TYPES as readonly string[]).includes(t);

/** The coding agents: the kinds with a chat (shared/agents/kinds.ts), in
 * the order the UIs offer them; an agent entry's id is its kind. */
export const AGENT_KINDS: readonly [string, ...string[]] = nonEmpty(agentkinds.chatIds());
export type AgentKind = string;
export const isAgentKind = (k: string): k is AgentKind => AGENT_KINDS.includes(k);

/** One-shot isolation tier of a coding-agent subscription (the kind's
 * chat spec's oneShot). */
export type AgentIsolation = agentkinds.OneShotIsolation;

/** A list that has a first member, as zod's enums take it. */
function nonEmpty(list: string[]): [string, ...string[]] {
  if (list.length === 0) throw new Error('no coding agent has a chat');
  return list as [string, ...string[]];
}

/** How an OpenAI-compatible endpoint completes code between a prefix and a
 * suffix: OpenAI's legacy /completions with suffix (Ollama, llama.cpp's
 * server, vLLM, DeepSeek's beta), or Mistral's /fim/completions (Codestral). */
export const FIM_STYLES = ['completions-suffix', 'mistral-fim'] as const;
export type FimStyle = (typeof FIM_STYLES)[number];

/** The local engine's id: there is one. */
export const LOCAL_ID = 'local';

/** An entry's id: in purposes' values (<id>/<model>), routes and the files. */
export const ID_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
/** A model's id as endpoints name them (OpenRouter's have slashes). */
export const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$/;
/** The most models an entry keeps visible or added by hand. */
export const MAX_MODELS = 512;
export const MAX_NAME = 64;

/** What an entry (or one of its models) can do for a purpose. */
export type Capability = 'text' | 'fim' | 'speech' | `chat:${AgentKind}`;

export const DEFAULT_BASE_URLS: Record<'openai' | 'anthropic' | 'gemini', string> = {
  openai: 'https://api.openai.com/v1',
  anthropic: 'https://api.anthropic.com/v1',
  gemini: 'https://generativelanguage.googleapis.com/v1beta',
};

interface EntryBase {
  id: string;
  type: ProviderType;
  /** The user's name for it; the UI names built-in entries itself when empty. */
  name: string;
  enabled: boolean;
  /** The models shown wherever a model is chosen; empty shows every model
   * the entry offers (the chat plugin's former chat.visibleModels). */
  visibleModels: string[];
  /** Models added by hand, for endpoints that do not list theirs. */
  manualModels: string[];
}

export interface ApiEntry extends EntryBase {
  type: ApiType;
  baseUrl: string;
  fim?: FimStyle;
}

export interface AgentEntry extends EntryBase {
  type: 'agent';
  kind: AgentKind;
}

export interface LocalEntry extends EntryBase {
  type: 'local';
}

export type Entry = ApiEntry | AgentEntry | LocalEntry;

export const isApiEntry = (e: Entry): e is ApiEntry => isApiType(e.type);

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
  /** When they were read (ISO), absent when never. */
  fetchedAt?: string;
}

/** Whether an entry can be used now, and why not. */
export interface EntryStatus {
  available: boolean;
  /** An error code (errors.ts) when it cannot. */
  reason?: string;
}

/** An entry as the routes show it: never its key, only whether it has one
 * and, to admins, a hint of it. */
export interface ProviderView {
  id: string;
  type: ProviderType;
  name: string;
  enabled: boolean;
  baseUrl?: string;
  fim?: FimStyle;
  kind?: AgentKind;
  isolation?: AgentIsolation;
  visibleModels: string[];
  manualModels: string[];
  caps: Capability[];
  status: EntryStatus;
  key?: { set: boolean; hint?: string };
}

/** A purpose a feature declares (purpose.ts): the setting purpose.<id>
 * holds the entry and model it uses. */
export interface PurposeDecl {
  /** Its id, e.g. ai.commit or chat.claude. */
  id: string;
  /** The feature (plugin) that uses it; off, the UI hides it. */
  plugin: string;
  /** What the chosen model must be able to do. */
  needs: Capability;
  /** Its place in the purposes' list. */
  order: number;
  /** An empty model (the agent's default) is a choice. */
  allowDefault?: boolean;
  /** @last (the model chosen last) is a choice. */
  allowLast?: boolean;
  /** It takes a backup (purpose.<id>.fallback, a value like its own):
   * what the feature runs on when its own choice cannot be used or fails. */
  fallback?: boolean;
  /** Its value until the user chooses ('' is off). */
  default?: string;
  /** The member of a family it is about (a chat's agent): its words are
   * the family's, with the member's name (settings/define.ts Entity). */
  entity?: Entity;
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

/** A request for text: one turn, a system prompt and the user's part. */
export interface TextRequest {
  model: string;
  system: string;
  user: string;
  maxOutputTokens: number;
  jsonSchema?: { name: string; schema: Record<string, unknown> };
  signal: AbortSignal;
}

export interface TextResult {
  text: string;
  model: string;
  inputTokens?: number;
  outputTokens?: number;
}

/** A request for the code between a prefix and a suffix. */
export interface FimRequest {
  model: string;
  prefix: string;
  suffix: string;
  maxTokens: number;
  stop: string[];
  signal: AbortSignal;
}

export interface FimResult {
  text: string;
  inputTokens?: number;
  outputTokens?: number;
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;
