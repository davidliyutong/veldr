// Unified AgentHarnessCompiler: compiles hub-authoritative managed config
// bundles (mcp/*.json, rules/, agents/, skills/) + CoreHarnessConfig +
// built-in MCP servers into per-agent protocol/CLI payloads with zero writes
// to user $HOME agent configs or project worktrees.
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import { join } from 'node:path';
import type * as chat from '../../../../backend/shared/proto/chatproto/index.ts';
import { validateMcpServerName, type ManagedMcpServerDef } from '../../../collab/protocol.ts';
import {
  buildCompiledInstructions,
  ensureRenderedSkillsDir,
  loadManagedBundle,
  parseInMemoryBundle,
  type LoadedManagedBundle,
} from './bundle.ts';
import { resolveClaudeModel, resolveCodexContextLimits } from './models.ts';
import { compileCodexCliFlags, tomlKey } from './toml.ts';
import type { CompiledHarnessPlan, CoreHarnessConfig, HarnessCompileInput, HarnessMcpServer } from './types.ts';

export {
  codexModelMaxWindow,
  CODEX_MODEL_MAX_WINDOWS,
  resolveClaudeModel,
  resolveCodexContextLimits,
  runtimeCodexModelMaxWindow,
} from './models.ts';
export { compileCodexCliFlags, tomlKey, toTomlLiteral } from './toml.ts';
export {
  coreHarnessConfigFromSettings,
  patchAppliedReport,
  type CompiledHarnessPlan,
  type CoreHarnessConfig,
  type HarnessCompileInput,
  type HarnessMcpServer,
  type HarnessSurface,
  type ManagedHarnessState,
} from './types.ts';

/** Merges built-in MCP servers (highest precedence) with managed MCP servers,
 * rejecting any managed server whose name collides with a built-in server,
 * duplicates an earlier managed server, or violates reserved naming rules. */
function mergeMcpServers(
  builtin: readonly HarnessMcpServer[],
  managed: readonly ManagedMcpServerDef[],
): { stdio: HarnessMcpServer[]; http: ManagedMcpServerDef[] } {
  const stdio: HarnessMcpServer[] = builtin.map((s) => ({
    name: s.name,
    command: s.command,
    args: [...s.args],
    env: { ...s.env },
    ...(s.toolTimeoutSec ? { toolTimeoutSec: s.toolTimeoutSec } : {}),
    ...(s.startupTimeoutSec ? { startupTimeoutSec: s.startupTimeoutSec } : {}),
  }));
  const http: ManagedMcpServerDef[] = [];
  const taken = new Set(builtin.map((s) => s.name.toLowerCase()));

  for (const m of managed) {
    if (!validateMcpServerName(m.name).ok) continue;
    const key = m.name.toLowerCase();
    if (taken.has(key)) continue;
    taken.add(key);
    if (m.transport === 'stdio' && m.command) {
      stdio.push({
        name: m.name,
        command: m.command,
        args: [...m.args],
        env: { ...m.env },
        ...(m.toolTimeoutSec ? { toolTimeoutSec: m.toolTimeoutSec } : {}),
        ...(m.startupTimeoutSec ? { startupTimeoutSec: m.startupTimeoutSec } : {}),
      });
    } else if ((m.transport === 'http' || m.transport === 'sse') && m.url) {
      http.push({ ...m, args: [], env: { ...m.env }, ...(m.headers ? { headers: { ...m.headers } } : {}) });
    }
  }
  return { stdio, http };
}

function writeEphemeralJson0600(runDir: string, prefix: string, payload: unknown): string | undefined {
  try {
    fs.mkdirSync(runDir, { recursive: true, mode: 0o700 });
    const file = join(runDir, `${prefix}-${randomBytes(6).toString('hex')}.json`);
    fs.writeFileSync(file, JSON.stringify(payload, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    if (process.platform !== 'win32') {
      try {
        fs.chmodSync(file, 0o600);
      } catch {
        // ignore
      }
    }
    return file;
  } catch {
    return undefined;
  }
}

function wrapAcpPreamble(instructions: string): string {
  return `<managed-workspace-context>\n${instructions}\n</managed-workspace-context>`;
}

function managedDetailNote(input: Pick<HarnessCompileInput, 'managed'>, bundle: LoadedManagedBundle): string | undefined {
  if (input.managed?.enabled === true && !bundle.active) {
    return bundle.reason ?? 'version_mismatch';
  }
  return undefined;
}

/** Compiles managed config + core harness settings + built-in MCP servers into
 * a per-agent session plan without writing user $HOME or project files. */
export function compileHarnessPlan(input: HarnessCompileInput): CompiledHarnessPlan {
  // One-shot AI assistant runs stay strictly isolated: never load managed bundles or built-in collab MCP.
  const isOneshot = input.surface === 'oneshot';
  const bundle: LoadedManagedBundle = isOneshot
    ? { active: false, reason: 'disabled', mcpServers: [], rejectedMcp: [], rules: [], agents: [], skills: [] }
    : loadManagedBundle(input.managed, input.managedBundleRoot);

  const { stdio: mcpServers, http: httpMcpServers } = isOneshot
    ? { stdio: [] as HarnessMcpServer[], http: [] as ManagedMcpServerDef[] }
    : mergeMcpServers(input.builtinMcpServers ?? [], bundle.active ? bundle.mcpServers : []);

  const coreConfig = input.coreConfig ?? {};
  const compiledInstructions = isOneshot ? undefined : buildCompiledInstructions(coreConfig, bundle);
  const managedNote = isOneshot ? undefined : managedDetailNote(input, bundle);
  const managedVersion = bundle.active ? bundle.version : undefined;

  const kind = input.kind;

  // ---- Claude Code ----
  if (kind === 'claude') {
    const modelRes = resolveClaudeModel(input.model, coreConfig.contextWindowTokens);
    const renderedDir =
      bundle.active && input.managedBundleRoot && bundle.version && bundle.skills.length > 0
        ? ensureRenderedSkillsDir(input.managedBundleRoot, bundle.version, 'claude', bundle.skills)
        : undefined;
    const env: Record<string, string> = {};
    const wantRatio = coreConfig.autoCompactRatio;
    if (typeof wantRatio === 'number' && wantRatio > 0) {
      env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE = String(Math.round(wantRatio * 100));
    }

    const cliFlags: string[] = [];
    const ephemeralFiles: string[] = [];
    if (input.surface === 'terminal') {
      if ((mcpServers.length > 0 || httpMcpServers.length > 0) && input.runDir) {
        const mcpObj: Record<string, unknown> = {};
        for (const s of mcpServers) {
          mcpObj[s.name] = { type: 'stdio', command: s.command, args: [...s.args], env: { ...s.env } };
        }
        for (const h of httpMcpServers) {
          mcpObj[h.name] = { type: h.transport, url: h.url, ...(h.headers ? { headers: { ...h.headers } } : {}) };
        }
        const f = writeEphemeralJson0600(input.runDir, 'claude-mcp', { mcpServers: mcpObj });
        if (f) {
          ephemeralFiles.push(f);
          cliFlags.push('--mcp-config', f);
        }
      }
      if (compiledInstructions) cliFlags.push('--append-system-prompt', compiledInstructions);
      if (renderedDir) cliFlags.push('--add-dir', renderedDir);
      if (modelRes.effectiveModel && modelRes.applied1m) cliFlags.push('--model', modelRes.effectiveModel);
    }

    const appliedReport: chat.HarnessAppliedItem[] = [
      { feature: 'mcp', status: 'native', detail: managedNote ?? 'sdk_mcp_servers' },
      { feature: 'rules', status: 'native', detail: managedNote ?? 'append_system_prompt' },
      { feature: 'skills', status: 'native', detail: managedNote ?? (renderedDir ? 'rendered_add_dir' : 'append_system_prompt') },
      { feature: 'agents', status: 'native', detail: managedNote ?? 'append_system_prompt' },
      { feature: 'context_window', status: modelRes.status, detail: modelRes.detail },
      {
        feature: 'auto_compact',
        status: 'native',
        detail: env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE ? `pct:${env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE}` : 'default',
      },
    ];

    return {
      mcpServers,
      httpMcpServers,
      ...(compiledInstructions ? { compiledInstructions } : {}),
      ...(managedVersion ? { managedVersion } : {}),
      claude: {
        ...(modelRes.effectiveModel ? { effectiveModel: modelRes.effectiveModel } : {}),
        ...(compiledInstructions ? { appendSystemPrompt: compiledInstructions } : {}),
        ...(renderedDir ? { pluginOrAddDirs: [renderedDir] } : {}),
        ...(Object.keys(env).length > 0 ? { env } : {}),
        ...(cliFlags.length > 0 ? { cliFlags } : {}),
      },
      ...(input.surface === 'terminal' ? { terminal: { cliFlags, env, ...(ephemeralFiles.length > 0 ? { ephemeralFiles } : {}) } } : {}),
      appliedReport,
    };
  }

  // ---- Codex ----
  if (kind === 'codex') {
    const threadConfig: Record<string, unknown> = {};
    for (const s of mcpServers) {
      threadConfig[`mcp_servers.${tomlKey(s.name)}`] = {
        command: s.command,
        args: [...s.args],
        ...(Object.keys(s.env).length > 0 ? { env: { ...s.env } } : {}),
        ...(s.toolTimeoutSec ? { tool_timeout_sec: s.toolTimeoutSec } : {}),
        ...(s.startupTimeoutSec ? { startup_timeout_sec: s.startupTimeoutSec } : {}),
      };
    }
    for (const h of httpMcpServers) {
      threadConfig[`mcp_servers.${tomlKey(h.name)}`] = {
        url: h.url,
        ...(h.headers && Object.keys(h.headers).length > 0 ? { http_headers: { ...h.headers } } : {}),
        ...(h.toolTimeoutSec ? { tool_timeout_sec: h.toolTimeoutSec } : {}),
        ...(h.startupTimeoutSec ? { startup_timeout_sec: h.startupTimeoutSec } : {}),
      };
    }
    if (compiledInstructions) {
      threadConfig.developer_instructions = compiledInstructions;
    }

    const limits = resolveCodexContextLimits(input.model, coreConfig, input.modelMaxWindow);
    if (limits.modelContextWindow !== undefined) {
      threadConfig.model_context_window = limits.modelContextWindow;
    }
    if (limits.modelAutoCompactTokenLimit !== undefined) {
      threadConfig.model_auto_compact_token_limit = limits.modelAutoCompactTokenLimit;
    }

    const cliConfigFlags = compileCodexCliFlags(threadConfig);
    const appliedReport: chat.HarnessAppliedItem[] = [
      { feature: 'mcp', status: 'native', detail: managedNote ?? 'thread_config_mcp_servers' },
      { feature: 'rules', status: 'native', detail: managedNote ?? 'developer_instructions' },
      { feature: 'skills', status: 'native', detail: managedNote ?? 'developer_instructions' },
      { feature: 'agents', status: 'native', detail: managedNote ?? 'developer_instructions' },
      { feature: 'context_window', status: limits.contextStatus, detail: limits.contextDetail },
      { feature: 'auto_compact', status: limits.compactStatus, detail: limits.compactDetail },
    ];

    return {
      mcpServers,
      httpMcpServers,
      ...(compiledInstructions ? { compiledInstructions } : {}),
      ...(managedVersion ? { managedVersion } : {}),
      codex: { threadConfig, cliConfigFlags },
      ...(input.surface === 'terminal' ? { terminal: { cliFlags: cliConfigFlags, env: {} } } : {}),
      appliedReport,
    };
  }

  // ---- ACP agents (Antigravity, Kimi Code, Grok) ----
  if (kind === 'agy' || kind === 'kimi' || kind === 'grok') {
    const firstTurnPreamble = compiledInstructions ? wrapAcpPreamble(compiledInstructions) : undefined;
    const wantWindow = typeof coreConfig.contextWindowTokens === 'number' && coreConfig.contextWindowTokens > 0;
    const wantRatio = typeof coreConfig.autoCompactRatio === 'number' && coreConfig.autoCompactRatio > 0;

    const appliedReport: chat.HarnessAppliedItem[] = [
      {
        feature: 'mcp',
        status: 'native',
        detail: managedNote ?? (httpMcpServers.length > 0 ? 'acp_stdio_only' : 'acp_mcp_servers'),
      },
      { feature: 'rules', status: 'preamble_injected', detail: managedNote ?? 'first_turn_preamble' },
      { feature: 'skills', status: 'preamble_injected', detail: managedNote ?? 'first_turn_preamble' },
      { feature: 'agents', status: 'preamble_injected', detail: managedNote ?? 'first_turn_preamble' },
      { feature: 'context_window', status: wantWindow ? 'unsupported' : 'native', detail: wantWindow ? 'acp_no_config_option' : 'default' },
      { feature: 'auto_compact', status: wantRatio ? 'unsupported' : 'native', detail: wantRatio ? 'acp_no_config_option' : 'default' },
    ];

    return {
      mcpServers,
      httpMcpServers,
      ...(compiledInstructions ? { compiledInstructions } : {}),
      ...(managedVersion ? { managedVersion } : {}),
      acp: {
        ...(firstTurnPreamble ? { firstTurnPreamble } : {}),
      },
      appliedReport,
    };
  }

  // ---- OpenCode (terminal) ----
  if (kind === 'opencode') {
    const env: Record<string, string> = {};
    const ephemeralFiles: string[] = [];
    if (input.surface === 'terminal' && input.runDir && (mcpServers.length > 0 || httpMcpServers.length > 0 || compiledInstructions)) {
      const mcpObj: Record<string, unknown> = {};
      for (const s of mcpServers) {
        mcpObj[s.name] = { type: 'local', command: [s.command, ...s.args], environment: { ...s.env } };
      }
      for (const h of httpMcpServers) {
        mcpObj[h.name] = { type: 'remote', url: h.url, ...(h.headers ? { headers: { ...h.headers } } : {}) };
      }
      const cfg: Record<string, unknown> = {};
      if (Object.keys(mcpObj).length > 0) cfg.mcp = mcpObj;
      if (bundle.active && bundle.rules.length > 0) {
        cfg.instructions = bundle.rules.map((r) => r.absPath ?? r.path);
      }
      const f = writeEphemeralJson0600(input.runDir, 'opencode-config', cfg);
      if (f) {
        ephemeralFiles.push(f);
        env.OPENCODE_CONFIG = f;
      }
    }

    const appliedReport: chat.HarnessAppliedItem[] = [
      { feature: 'mcp', status: 'native', detail: managedNote ?? 'ephemeral_opencode_config' },
      { feature: 'rules', status: 'native', detail: managedNote ?? 'ephemeral_opencode_config' },
      { feature: 'skills', status: 'unsupported', detail: 'terminal_no_session_flag' },
      { feature: 'agents', status: 'unsupported', detail: 'terminal_no_session_flag' },
      { feature: 'context_window', status: 'unsupported', detail: 'cli_unsupported' },
      { feature: 'auto_compact', status: 'unsupported', detail: 'cli_unsupported' },
    ];

    return {
      mcpServers,
      httpMcpServers,
      ...(compiledInstructions ? { compiledInstructions } : {}),
      ...(managedVersion ? { managedVersion } : {}),
      terminal: { cliFlags: [], env, ...(ephemeralFiles.length > 0 ? { ephemeralFiles } : {}) },
      appliedReport,
    };
  }

  if (kind === 'pi' && input.surface === 'chat') {
    // Only the host's collaboration server may enter the bundled extension.
    // Managed MCP definitions stay in the unsupported section of the report.
    const builtins = input.builtinMcpServers ?? [];
    return {
      mcpServers: [...builtins],
      httpMcpServers: [],
      appliedReport: [
        { feature: 'mcp', status: builtins.length ? 'native' : 'unsupported', detail: 'pi_builtin_only' },
        ...(['rules', 'skills', 'agents', 'context_window', 'auto_compact'] as const).map((feature) => ({
          feature,
          status: 'unsupported' as const,
          detail: 'no_session_scoped_flag',
        })),
      ],
    };
  }

  // ---- Gemini CLI and other terminal-only agents (no non-$HOME session config flags) ----
  const appliedReport: chat.HarnessAppliedItem[] = [
    { feature: 'mcp', status: 'unsupported', detail: 'no_session_scoped_flag' },
    { feature: 'rules', status: 'unsupported', detail: 'no_session_scoped_flag' },
    { feature: 'skills', status: 'unsupported', detail: 'no_session_scoped_flag' },
    { feature: 'agents', status: 'unsupported', detail: 'no_session_scoped_flag' },
    { feature: 'context_window', status: 'unsupported', detail: 'cli_unsupported' },
    { feature: 'auto_compact', status: 'unsupported', detail: 'cli_unsupported' },
  ];

  return {
    mcpServers,
    httpMcpServers,
    ...(compiledInstructions ? { compiledInstructions } : {}),
    ...(managedVersion ? { managedVersion } : {}),
    terminal: { cliFlags: [], env: {} },
    appliedReport,
  };
}

/** Pure in-memory compatibility preview for every agent kind (used by hub
 * CollabPanel Managed Config UI to display per-agent appliedReport status). */
export function compileHarnessPreview(
  kinds: readonly string[],
  files: readonly { path: string; content: string }[],
  coreConfig: CoreHarnessConfig,
  models?: Readonly<Record<string, string | undefined>>,
): Record<string, readonly chat.HarnessAppliedItem[]> {
  const bundle = parseInMemoryBundle(files);
  const out: Record<string, readonly chat.HarnessAppliedItem[]> = {};
  for (const kind of kinds) {
    const model = models?.[kind];
    if (kind === 'claude') {
      const m = resolveClaudeModel(model, coreConfig.contextWindowTokens);
      out[kind] = [
        { feature: 'mcp', status: 'native', detail: 'sdk_mcp_servers' },
        { feature: 'rules', status: 'native', detail: 'append_system_prompt' },
        { feature: 'skills', status: 'native', detail: bundle.skills.length > 0 ? 'rendered_add_dir' : 'append_system_prompt' },
        { feature: 'agents', status: 'native', detail: 'append_system_prompt' },
        { feature: 'context_window', status: m.status, detail: m.detail },
        {
          feature: 'auto_compact',
          status: 'native',
          detail: coreConfig.autoCompactRatio ? `pct:${Math.round(coreConfig.autoCompactRatio * 100)}` : 'default',
        },
      ];
    } else if (kind === 'codex') {
      const lim = resolveCodexContextLimits(model, coreConfig);
      out[kind] = [
        { feature: 'mcp', status: 'native', detail: 'thread_config_mcp_servers' },
        { feature: 'rules', status: 'native', detail: 'developer_instructions' },
        { feature: 'skills', status: 'native', detail: 'developer_instructions' },
        { feature: 'agents', status: 'native', detail: 'developer_instructions' },
        { feature: 'context_window', status: lim.contextStatus, detail: lim.contextDetail },
        { feature: 'auto_compact', status: lim.compactStatus, detail: lim.compactDetail },
      ];
    } else if (kind === 'agy' || kind === 'kimi' || kind === 'grok') {
      const wantWin = typeof coreConfig.contextWindowTokens === 'number' && coreConfig.contextWindowTokens > 0;
      const wantRatio = typeof coreConfig.autoCompactRatio === 'number' && coreConfig.autoCompactRatio > 0;
      out[kind] = [
        {
          feature: 'mcp',
          status: 'native',
          detail: bundle.mcpServers.some((s) => s.transport !== 'stdio') ? 'acp_stdio_only' : 'acp_mcp_servers',
        },
        { feature: 'rules', status: 'preamble_injected', detail: 'first_turn_preamble' },
        { feature: 'skills', status: 'preamble_injected', detail: 'first_turn_preamble' },
        { feature: 'agents', status: 'preamble_injected', detail: 'first_turn_preamble' },
        { feature: 'context_window', status: wantWin ? 'unsupported' : 'native', detail: wantWin ? 'acp_no_config_option' : 'default' },
        { feature: 'auto_compact', status: wantRatio ? 'unsupported' : 'native', detail: wantRatio ? 'acp_no_config_option' : 'default' },
      ];
    } else if (kind === 'opencode') {
      out[kind] = [
        { feature: 'mcp', status: 'native', detail: 'ephemeral_opencode_config' },
        { feature: 'rules', status: 'native', detail: 'ephemeral_opencode_config' },
        { feature: 'skills', status: 'unsupported', detail: 'terminal_no_session_flag' },
        { feature: 'agents', status: 'unsupported', detail: 'terminal_no_session_flag' },
        { feature: 'context_window', status: 'unsupported', detail: 'cli_unsupported' },
        { feature: 'auto_compact', status: 'unsupported', detail: 'cli_unsupported' },
      ];
    } else {
      out[kind] = [
        { feature: 'mcp', status: 'unsupported', detail: 'no_session_scoped_flag' },
        { feature: 'rules', status: 'unsupported', detail: 'no_session_scoped_flag' },
        { feature: 'skills', status: 'unsupported', detail: 'no_session_scoped_flag' },
        { feature: 'agents', status: 'unsupported', detail: 'no_session_scoped_flag' },
        { feature: 'context_window', status: 'unsupported', detail: 'cli_unsupported' },
        { feature: 'auto_compact', status: 'unsupported', detail: 'cli_unsupported' },
      ];
    }
  }
  return out;
}
