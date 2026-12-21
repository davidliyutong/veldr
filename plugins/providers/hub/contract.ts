import { contribution, service } from '../../../backend/plugin-api/plugin.ts';
import { Fail, type FailBody } from '../../../backend/plugin-api/errors.ts';
import { manifest } from '../manifest.gen.ts';
import type {
  AgentIsolation,
  Capability,
  Entry,
  EntryStatus,
  FimRequest,
  FimResult,
  ModelInfo,
  ModelList,
  PurposeDecl,
  TextRequest,
  TextResult,
} from '../shared/types.ts';

import type { ProviderInfo } from '../shared/contract.ts';
export type { ProviderInfo } from '../shared/contract.ts';

export class ProviderFail extends Fail {
  readonly provider: ProviderInfo;

  /** A failure with code and status of the entry and model provider names;
   * detail is what the endpoint (or the network) said. */
  constructor(code: string, status: number, provider: ProviderInfo = {}, o: { message?: string; detail?: string } = {}) {
    super(code, status, o.message ?? code, { detail: o.detail });
    this.provider = provider;
  }

  override body(): FailBody & { provider: ProviderInfo } {
    return { ...super.body(), provider: this.provider };
  }
}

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

export interface Registry {
  entries(): readonly Entry[];
  get(id: string): Entry | undefined;
  status(entry: Entry): EntryStatus;
  isolation(entry: Entry): AgentIsolation | undefined;
  hasFallback(id: string): boolean;
  purposeValue(id: string, which?: Which): string;
  resolve(purpose: string, which?: Which): Promise<Resolution>;
  generate(id: string, req: TextRequest): Promise<TextResult>;
  fim(id: string, req: FimRequest): Promise<FimResult>;
  notifyChanged(providerId?: string): void;
}

export const registry = service<Registry>()(manifest, 'registry');
export const purposes = contribution<PurposeDecl>()(manifest, 'purposes');
export const agentModels = contribution<Extension>()(manifest, 'agentModels');
export const localModels = contribution<Extension>()(manifest, 'localModels');
