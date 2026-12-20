import type { ChatSpec } from '../agents/kinds.ts';
import type { NpmTarballPin } from '../artifacts/manifest.ts';
type ModelInfo = { id: string; name?: string; description?: string };
/** Resolved npm tarball pin used by Claude subscription one-shot runs. */
export type ClaudeSdkPin = Required<Pick<NpmTarballPin, 'name' | 'version' | 'file' | 'integrity' | 'entry' | 'entrySha256' | 'files'>>;

export interface TextResult {
  text: string;
  model: string;
  inputTokens?: number;
  outputTokens?: number;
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
  }): Promise<TextResult>;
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
    }): Promise<TextResult>;
  };
  acp: {
    listModels(req: {
      kind: string;
      argv: readonly string[];
      spec: ChatSpec;
      userEnv: Record<string, string>;
      client: { name: string; version: string };
      scratchRoot: string;
      signal: AbortSignal;
    }): Promise<ModelInfo[]>;
    run(req: {
      kind: string;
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
    }): Promise<TextResult>;
    evictWarm(kind?: string): Promise<void>;
    closeWarm(): Promise<void>;
  };
  /** Escalates SIGTERM -> wait -> SIGKILL on any remaining tracked child groups. */
  drainProcesses(termWaitMs?: number): Promise<void>;
}
