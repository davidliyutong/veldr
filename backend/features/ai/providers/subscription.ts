// Node-clean contract for Hub-host one-shot subscription runners (implemented
// in backend/hosts/bun/ for macOS/Linux; undefined on Windows).
import { ONE_SHOT_ISOLATIONS, oneShots } from '#shared/agents/kinds.ts';
import type { AgentIsolation, ModelInfo } from '#features/providers/types.ts';
import type { GenerateRequest, GenerateResult } from './types.ts';

/** The agents the AI assistant runs one-shot: the kinds whose chat spec has
 * a oneShot (shared/agents/kinds.ts), in the order the UIs offer them. */
export const SUBSCRIPTION_KINDS: readonly string[] = Object.freeze(oneShots().map(([id]) => id));
export type SubscriptionKind = string;

export type SubscriptionProviderId = `sub_${SubscriptionKind}`;

/** Three-tier isolation model for Hub-host subscription CLIs (each kind's
 * oneShot.isolation):
 *  - `strict`: native CLI/SDK flags disable tools, MCP, hooks, and persistence (`claude`, `codex`).
 *  - `ephemeral_home`: 0700 Ephemeral-Home Credential Sandbox + empty MCP/hooks configs + ACP refusal (`kimi`, `grok`).
 *  - `opt_in`: shared-home / macOS Keychain auth (`agy`), disabled until `ai.allowOptInSubscriptions` is enabled and never spawned during `probe()`. */
export const SUBSCRIPTION_ISOLATION_TIERS = ONE_SHOT_ISOLATIONS;
export type SubscriptionIsolation = AgentIsolation;

/** Each subscription kind's isolation tier, as its kind declares it. */
export const DEFAULT_SUBSCRIPTION_ISOLATION: Readonly<Record<SubscriptionKind, SubscriptionIsolation>> = Object.freeze(
  Object.fromEntries(oneShots().map(([id, o]) => [id, o.isolation])),
);

export type SubscriptionReason =
  'unsupported_os' | 'isolation_unverified' | 'opt_in_required' | 'version_unsupported' | 'cli_missing' | 'sdk_missing' | 'auth_required';

export interface SubscriptionStatus {
  kind: SubscriptionKind;
  supportedPlatform: boolean;
  isolation: SubscriptionIsolation;
  verified: boolean;
  available: boolean;
  reason?: SubscriptionReason;
  version?: string;
  /** Minimum CLI version required by the isolation gate when version_unsupported. */
  minVersion?: string;
  /** Structured short technical detail for failures (no prose), e.g. `detected=2.0.9 required>=2.1.0`. */
  detail?: string;
}

export interface SubscriptionRunner {
  probe(signal: AbortSignal): Promise<SubscriptionStatus[]>;
  /** Whether kind is currently allowed for AI Assistant one-shot text runs
   * (verified strict/ephemeral_home, or opted-in opt_in). */
  verified(kind: string): boolean;
  /** The isolation tier of kind, if known. */
  isolation?(kind: string): SubscriptionIsolation | undefined;
  /** Why kind is currently blocked by the isolation/opt-in gate, or undefined if allowed. */
  gateReason?(kind: string): 'opt_in_required' | 'isolation_unverified' | undefined;
  /** Binds the live `ai.allowOptInSubscriptions` reader from `aiFeature.setup()`. */
  setAllowOptIn?(fn: () => boolean): void;
  /** Tears down any warm pooled ACP worker for kind (or all kinds when omitted). */
  evictWarm?(kind?: SubscriptionKind): Promise<void>;
  /** The models kind offers, asked of its CLI with the one-shot's
   * isolation; throws a Fail when it cannot. */
  listModels?(kind: string, signal: AbortSignal): Promise<ModelInfo[]>;
  run(req: GenerateRequest & { kind: SubscriptionKind }): Promise<GenerateResult>;
  close(): Promise<void>;
}

export function subscriptionKindOf(provider: string): SubscriptionKind | undefined {
  if (!provider.startsWith('sub_')) return undefined;
  const k = provider.slice(4);
  return SUBSCRIPTION_KINDS.includes(k) ? k : undefined;
}
