// Node-clean contract and host execution ports for Hub-host one-shot
// subscription runners (policy in ./subscription-runner.ts; wired in
// backend/hosts/bun/ for macOS/Linux; undefined on Windows).
import { ONE_SHOT_ISOLATIONS, oneShots, type ChatSpec } from '../../../../backend/shared/agents/kinds.ts';
import type { NpmTarballPin, SubscriptionGatePin } from '../../../../backend/shared/artifacts/manifest.ts';
import type { AgentIsolation, ModelInfo } from '../../../providers/shared/types.ts';
import type { GenerateRequest, GenerateResult } from './types.ts';

/** Resolved npm tarball pin used by Claude subscription one-shot runs. */
export type ClaudeSdkPin = Required<Pick<NpmTarballPin, 'name' | 'version' | 'file' | 'integrity' | 'entry' | 'entrySha256' | 'files'>>;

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

export function subscriptionKindOf(provider: string): SubscriptionKind | undefined {
  if (!provider.startsWith('sub_')) return undefined;
  const k = provider.slice(4);
  return SUBSCRIPTION_KINDS.includes(k) ? k : undefined;
}

/** Minimal process handle needed by the AI subscription runner for quiet
 * `--version` probing (structurally satisfied by chat's AgentProcess). */
export interface SubscriptionProcess {
  readonly stdout: ReadableStream<Uint8Array>;
  readonly exited: Promise<void>;
  readonly gone: boolean;
  closeInput(): void;
  signal(sig: NodeJS.Signals): void;
  stop(timing: { grace: number; term: number; drain?: number }): Promise<void>;
  status(): string;
  stderr(): string;
}

interface TextCli {
  listModels(req: {
    argv: readonly string[];
    spec: ChatSpec;
    userEnv: Record<string, string>;
    scratchRoot: string;
    signal: AbortSignal;
  }): Promise<ModelInfo[]>;
  run(req: {
    argv: readonly string[];
    spec: ChatSpec;
    userEnv: Record<string, string>;
    system: string;
    user: string;
    model?: string;
    maxOutputTokens?: number;
    jsonSchema?: Record<string, unknown>;
    scratchRoot: string;
    signal: AbortSignal;
  }): Promise<GenerateResult>;
}

/** Low-level host execution primitives wired by the host composition root so
 * features/ai owns the 3-tier isolation gate, version probing/caching, macOS
 * Lazy Keychain invariant, and lifecycle without importing features/chat. */
export interface SubscriptionExecutionRuntime {
  /** Login-shell environment discovery (cached by shell startup file stamps). */
  getUserEnv(signal: AbortSignal): Promise<Record<string, string>>;
  /** Resolves a CLI command name against env.PATH (or verifies an absolute path). */
  resolveBin(cmd: string, env: Record<string, string>): Promise<string | undefined>;
  /** Spawns a detached process group (used for quiet `--version` probes). */
  spawn(argv: string[], opts: { cwd: string; env: Record<string, string> }): Promise<SubscriptionProcess>;
  /** Whether Claude's dynamically loaded Agent SDK is installed or provisionable
   * (used by probe() to report `sdk_missing` without spawning claude). */
  claudeSdkCanProvision(): Promise<boolean>;
  /** Binds a dynamic Claude Agent SDK pin & optional extra seed/artifact cache dirs. */
  setClaudeSdkPin?(resolve: () => ClaudeSdkPin, extraSeedDirs?: () => readonly string[]): void;
  /** Isolated one-shot model listing and text execution per adapter family.
   * For Claude, implementations ensure the pinned Agent SDK before running. */
  claude: TextCli;
  pi: TextCli;
  codex: {
    listModels(req: {
      argv: readonly string[];
      spec: ChatSpec;
      userEnv: Record<string, string>;
      client: { name: string; version: string };
      scratchRoot: string;
      signal: AbortSignal;
    }): Promise<ModelInfo[]>;
    run(req: {
      argv: readonly string[];
      spec: ChatSpec;
      userEnv: Record<string, string>;
      client: { name: string; version: string };
      system: string;
      user: string;
      model?: string;
      exactLowEffort?: boolean;
      jsonSchema?: Record<string, unknown>;
      scratchRoot: string;
      signal: AbortSignal;
    }): Promise<GenerateResult>;
  };
  acp: {
    listModels(req: {
      kind: SubscriptionKind;
      argv: readonly string[];
      spec: ChatSpec;
      userEnv: Record<string, string>;
      client: { name: string; version: string };
      scratchRoot: string;
      signal: AbortSignal;
    }): Promise<ModelInfo[]>;
    run(req: {
      kind: SubscriptionKind;
      argv: readonly string[];
      spec: ChatSpec;
      userEnv: Record<string, string>;
      client: { name: string; version: string };
      system: string;
      user: string;
      model?: string;
      maxOutputTokens?: number;
      jsonSchema?: Record<string, unknown>;
      scratchRoot: string;
      signal: AbortSignal;
    }): Promise<GenerateResult>;
    evictWarm(kind?: SubscriptionKind): Promise<void>;
    closeWarm(): Promise<void>;
  };
  /** Escalates SIGTERM -> wait -> SIGKILL on any remaining tracked child groups. */
  drainProcesses(termWaitMs?: number): Promise<void>;
}
