// Core types for AgentHarnessCompiler: decoupled global core harness config,
// compilation inputs, per-agent compiled payloads, and transparent per-feature
// applied reports.
import type * as chat from '../../../../backend/shared/contracts/chatproto.ts';
import type { ManagedMcpServerDef } from '../../../../backend/shared/contracts/managedMcp.ts';

/** Stdio MCP server passed to or emitted by AgentHarnessCompiler.
 * Structurally identical to adapter.McpServer without importing machine/ Bun
 * dependencies so protocol/hub/desktop/mobile typechecks stay Node-clean. */
export interface HarnessMcpServer {
  name: string;
  command: string;
  args: string[];
  env: Record<string, string>;
  toolTimeoutSec?: number;
  startupTimeoutSec?: number;
}

/** Harness-agnostic global core configuration pushed from hub to machine via
 * HostSettings (Op.Configure). */
export interface CoreHarnessConfig {
  /** Desired context window cap in tokens (0 / undefined = model native default).
   * Clamped per target model to min(desired, knownModelMaxWindow); omitted when
   * target model's max window is unknown. */
  readonly contextWindowTokens?: number;
  /** Auto-compaction trigger threshold as a ratio of effective window (e.g. 0.8). */
  readonly autoCompactRatio?: number;
  /** Optional global system instructions layered above workspace managed rules. */
  readonly globalInstructions?: string;
}

/** Hub-authoritative managed configuration state for one start or wake. */
export interface ManagedHarnessState {
  readonly enabled: boolean;
  readonly version: string;
}

/** Surface consuming the compiled harness plan. */
export type HarnessSurface = 'chat' | 'terminal' | 'oneshot';

/** Input to compileHarnessPlan(). */
export interface HarnessCompileInput {
  readonly kind: string;
  readonly surface: HarnessSurface;
  readonly cwd: string;
  readonly sessionId?: string;
  readonly workspaceId?: string;
  readonly mode?: chat.Mode;
  readonly model?: string;
  /** Optional runtime-reported maximum context window for `model` (e.g. from
   * Codex model/list metadata); overrides static limits table when positive. */
  readonly modelMaxWindow?: number;
  readonly coreConfig: CoreHarnessConfig;
  /** Hub-authoritative managed config toggle & version for this start/wake.
   * Absent (older hub) or enabled === false means ZERO managed content loaded. */
  readonly managed?: ManagedHarnessState | null;
  /** Node-local managed bundle root (<base>/collab-config/). Compiler loads
   * ONLY `versions/<managed.version>` when `current` matches it. */
  readonly managedBundleRoot?: string | null;
  /** Optional private 0700 run directory for ephemeral 0600 terminal configs
   * (e.g. Claude `--mcp-config`, OpenCode `OPENCODE_CONFIG`). */
  readonly runDir?: string | null;
  /** Host-injected built-in MCP servers (e.g. <slug>-collab, <slug>-vault).
   * Always take precedence over managed mcp/*.json servers. */
  readonly builtinMcpServers?: readonly HarnessMcpServer[];
}

/** Compiled session-scoped harness plan (zero writes to user $HOME or cwd). */
export interface CompiledHarnessPlan {
  /** Merged, deduplicated stdio MCP servers (built-in first, never shadowed). */
  readonly mcpServers: readonly HarnessMcpServer[];
  /** Non-stdio (HTTP/SSE) managed MCP servers for adapters that support them. */
  readonly httpMcpServers: readonly ManagedMcpServerDef[];
  /** Compiled instructions (globalInstructions + rules/*.md + agents/*.md + skills index). */
  readonly compiledInstructions?: string;
  /** Managed config version actually loaded and applied; undefined when disabled
   * or skipped (e.g. version mismatch). */
  readonly managedVersion?: string;
  readonly claude?: {
    readonly effectiveModel?: string;
    readonly appendSystemPrompt?: string;
    readonly pluginOrAddDirs?: readonly string[];
    readonly env?: Readonly<Record<string, string>>;
    readonly cliFlags?: readonly string[];
  };
  readonly codex?: {
    /** Passed directly to Codex app-server thread/start & thread/resume `config`. */
    readonly threadConfig: Record<string, unknown>;
    /** Terminal/CLI mode `-c key=tomlLiteral` flags matching threadConfig. */
    readonly cliConfigFlags: readonly string[];
  };
  readonly acp?: {
    readonly sessionMeta?: Record<string, unknown>;
    /** Deterministic first-turn managed-context block for ACP agents without
     * native systemPrompt RPC; injected on wire once (tracked in journal). */
    readonly firstTurnPreamble?: string;
    readonly env?: Readonly<Record<string, string>>;
  };
  readonly terminal?: {
    readonly cliFlags: readonly string[];
    readonly env: Readonly<Record<string, string>>;
    readonly ephemeralFiles?: readonly string[];
  };
  /** Transparent per-feature effective report for UI & diagnostics. */
  readonly appliedReport: readonly chat.HarnessAppliedItem[];
}

/** Extracts CoreHarnessConfig from clamped chatproto HostSettings. */
export function coreHarnessConfigFromSettings(s: chat.ClampedHostSettings | chat.HostSettings): CoreHarnessConfig {
  return {
    ...(typeof s.contextWindowTokens === 'number' && s.contextWindowTokens > 0
      ? { contextWindowTokens: Math.trunc(s.contextWindowTokens) }
      : {}),
    ...(typeof s.autoCompactRatio === 'number' && s.autoCompactRatio > 0 ? { autoCompactRatio: s.autoCompactRatio } : {}),
    ...(typeof s.globalInstructions === 'string' && s.globalInstructions.trim() ? { globalInstructions: s.globalInstructions.trim() } : {}),
  };
}

/** Returns a new appliedReport array with `feature` updated (or appended if absent). */
export function patchAppliedReport(
  report: readonly chat.HarnessAppliedItem[] | undefined,
  feature: chat.HarnessAppliedItem['feature'],
  status: chat.HarnessAppliedStatus,
  detail?: string,
): chat.HarnessAppliedItem[] {
  const next: chat.HarnessAppliedItem[] = report ? report.map((item) => ({ ...item })) : [];
  const entry: chat.HarnessAppliedItem = { feature, status, ...(detail !== undefined ? { detail } : {}) };
  const idx = next.findIndex((item) => item.feature === feature);
  if (idx >= 0) next[idx] = entry;
  else next.push(entry);
  return next;
}
