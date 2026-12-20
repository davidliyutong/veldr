// Node-clean contract and host execution ports for Hub-host one-shot
// subscription runners (policy in ./subscription-runner.ts; wired in
// backend/hosts/bun/ for macOS/Linux; undefined on Windows).
import { oneShots } from '../../../../backend/shared/contracts/agents.ts';
import type { SubscriptionGatePin } from '../../../../backend/plugin-api/artifacts.ts';
import type { AgentIsolation, ModelInfo } from '../../../providers/shared/types.ts';
import type { GenerateRequest, GenerateResult } from './types.ts';

import type { ClaudeSdkPin } from '../../../../backend/shared/contracts/oneshot.ts';
export type { ClaudeSdkPin, SubscriptionProcess, SubscriptionExecutionRuntime } from '../../../../backend/shared/contracts/oneshot.ts';

/** The agents the AI assistant runs one-shot: the kinds whose chat spec has
 * a oneShot (shared/agents/kinds.ts), in the order the UIs offer them. */
export const SUBSCRIPTION_KINDS: readonly string[] = Object.freeze(oneShots().map(([id]) => id));
export type SubscriptionKind = string;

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
  /** Binds dynamic subscription isolation gate pins (depsFeature.effectiveSubscriptionGate). */
  setGate?(fn: () => Readonly<Record<string, SubscriptionGatePin>>): void;
  /** Binds dynamic Claude Agent SDK pin & optional artifact cache dirs (depsFeature.effectiveClaudeSdk). */
  setClaudeSdkPin?(resolve: () => ClaudeSdkPin, extraSeedDirs?: () => readonly string[]): void;
  /** Tears down any warm pooled ACP worker for kind (or all kinds when omitted). */
  evictWarm?(kind?: SubscriptionKind): Promise<void>;
  /** The models kind offers, asked of its CLI with the one-shot's
   * isolation; throws a Fail when it cannot. */
  listModels?(kind: string, signal: AbortSignal): Promise<ModelInfo[]>;
  run(req: GenerateRequest & { kind: SubscriptionKind }): Promise<GenerateResult>;
  close(): Promise<void>;
}
