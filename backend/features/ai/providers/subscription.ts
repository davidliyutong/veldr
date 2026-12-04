// Node-clean contract for Hub-host one-shot subscription runners (implemented
// in backend/hosts/bun/ for macOS/Linux in Batch 2; undefined on Windows).
import type { ModelInfo } from '#features/providers/types.ts';
import type { GenerateRequest, GenerateResult } from './types.ts';

export const SUBSCRIPTION_KINDS = ['claude', 'codex', 'agy', 'kimi', 'grok'] as const;
export type SubscriptionKind = (typeof SUBSCRIPTION_KINDS)[number];

export type SubscriptionProviderId = `sub_${SubscriptionKind}`;

export interface SubscriptionStatus {
  kind: SubscriptionKind;
  supportedPlatform: boolean;
  verified: boolean;
  available: boolean;
  reason?: 'unsupported_os' | 'isolation_unverified' | 'version_unsupported' | 'cli_missing' | 'sdk_missing' | 'auth_required';
  version?: string;
  /** Minimum CLI version required by the isolation gate when version_unsupported. */
  minVersion?: string;
  /** Structured short technical detail for failures (no prose), e.g. `detected=2.0.9 required>=2.1.0`. */
  detail?: string;
}

export interface SubscriptionRunner {
  probe(signal: AbortSignal): Promise<SubscriptionStatus[]>;
  /** Whether kind passed the isolation acceptance (its one-shot runs are offered). */
  verified(kind: string): boolean;
  /** The models kind offers, asked of its CLI with the one-shot's
   * isolation (only kinds that passed it); throws a Fail when it cannot. */
  listModels?(kind: string, signal: AbortSignal): Promise<ModelInfo[]>;
  run(req: GenerateRequest & { kind: SubscriptionKind }): Promise<GenerateResult>;
  close(): Promise<void>;
}

export function subscriptionKindOf(provider: string): SubscriptionKind | undefined {
  if (!provider.startsWith('sub_')) return undefined;
  const k = provider.slice(4) as SubscriptionKind;
  return (SUBSCRIPTION_KINDS as readonly string[]).includes(k) ? k : undefined;
}
