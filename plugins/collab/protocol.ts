// Wire protocol between hub and node for Agent Collaboration managed config
// distribution and session-only injection (plugins/collab/machine/index.ts),
// plus pure managed-config bundle layout, naming validation and MCP JSON
// parsing shared with the chat harness compiler (layers.ts allows chat to
// import collab/protocol.ts without any layering exception).
import { z } from '../../backend/shared/vendor/zod.ts';
import { SLUG } from '../../backend/shared/lib/brand.ts';
import { defineProtocol } from '../../backend/shared/proto/protocol.ts';

/** Subdirectory under a node's instance data directory (<base>) where managed
 * config bundles are staged, versioned, activated (`current`), and rendered
 * (`rendered/<version>/<kind>`). */
export const MANAGED_CONFIG_DIR = 'collab-config';

/** Allowed top-level category directories in a managed config bundle. */
export const MANAGED_CONFIG_CATEGORIES = ['skills', 'agents', 'rules', 'mcp'] as const;
export type ManagedConfigCategory = (typeof MANAGED_CONFIG_CATEGORIES)[number];

/** Allowed managed config release version identifiers (git tag / directory name). */
export const MANAGED_CONFIG_VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** Host-injected built-in MCP server names and reserved prefix. Managed
 * `mcp/*.json` files must never declare a server with a built-in name or the
 * reserved `<slug>-` prefix, so user/managed configs cannot spoof or shadow
 * host-injected servers (e.g. in Auto-mode permission matching). */
export const COLLAB_MCP_SERVER_NAME = `${SLUG}-collab`;
export const VAULT_MCP_SERVER_NAME = `${SLUG}-vault`;
export const RESERVED_MCP_PREFIX = `${SLUG}-`;
export const BUILTIN_MCP_SERVER_NAMES: readonly string[] = [COLLAB_MCP_SERVER_NAME, VAULT_MCP_SERVER_NAME];

/** Fixed tool surface of the built-in collaboration MCP server (collab/mcp.ts).
 * Exported here so chat adapters can verify exact (serverName, toolName) pairs
 * without importing collab internals. */
export const COLLAB_TOOL_NAME_LIST = [
  'whoami',
  'guide',
  'list_node',
  'read_node',
  'list_terminal',
  'read_terminal',
  'list_agent',
  'send_text',
  'send_keys',
  'wait_for',
  'run_in_pane',
  'close_terminal',
  'message_agent',
  'reply',
  'check_messages',
  'outbox',
  'withdraw_message',
  'start_agent',
  'stop_agent',
  'delete_agent',
  'handoff',
  'open_file',
  'open_preview',
  'open_browser',
  'list_browser',
  'read_browser',
  'browser_act',
  'browser_takeover_status',
  'notify_user',
  'ask_user',
] as const;

export const COLLAB_TOOL_NAMES: ReadonlySet<string> = new Set<string>(COLLAB_TOOL_NAME_LIST);

const MCP_SERVER_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export type McpNameProblem = 'bad_mcp_name' | 'reserved_mcp_name';

/** Validates an MCP server name from managed `mcp/*.json`. Rejects empty /
 * malformed identifiers as well as any name matching a built-in server or
 * starting with the reserved `<slug>-` prefix (case-insensitive). */
export function validateMcpServerName(name: string): { ok: true } | { ok: false; reason: McpNameProblem } {
  if (!name || name.trim() !== name || !MCP_SERVER_NAME_RE.test(name)) {
    return { ok: false, reason: 'bad_mcp_name' };
  }
  const lower = name.toLowerCase();
  if (BUILTIN_MCP_SERVER_NAMES.some((b) => b.toLowerCase() === lower) || lower.startsWith(RESERVED_MCP_PREFIX.toLowerCase())) {
    return { ok: false, reason: 'reserved_mcp_name' };
  }
  return { ok: true };
}

/** Normalized MCP server definition parsed from a managed `mcp/*.json` file. */
export interface ManagedMcpServerDef {
  name: string;
  transport: 'stdio' | 'http' | 'sse';
  command?: string;
  args: string[];
  env: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  toolTimeoutSec?: number;
  startupTimeoutSec?: number;
}

export type ManagedMcpParseProblem = 'invalid_json' | 'not_object' | McpNameProblem;

export type ParseManagedMcpResult =
  { ok: true; servers: ManagedMcpServerDef[] } | { ok: false; reason: ManagedMcpParseProblem; serverName?: string };

function stringRecord(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === 'string') out[k] = v;
  }
  return out;
}

function posInt(raw: unknown): number | undefined {
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? Math.trunc(raw) : undefined;
}

/** Parses and validates a managed `mcp/*.json` file into normalized server
 * definitions. Enforces `validateMcpServerName` on every declared server. */
export function parseManagedMcpJson(content: string, fallbackName: string): ParseManagedMcpResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return { ok: false, reason: 'invalid_json' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, reason: 'not_object' };
  }
  const obj = parsed as Record<string, unknown>;
  const serversMap =
    (obj.mcpServers && typeof obj.mcpServers === 'object' && !Array.isArray(obj.mcpServers)
      ? (obj.mcpServers as Record<string, unknown>)
      : undefined) ??
    (obj.servers && typeof obj.servers === 'object' && !Array.isArray(obj.servers) ? (obj.servers as Record<string, unknown>) : undefined);

  const servers: ManagedMcpServerDef[] = [];
  const parseEntry = (name: string, def: unknown): ParseManagedMcpResult | null => {
    const check = validateMcpServerName(name);
    if (!check.ok) return { ok: false, reason: check.reason, serverName: name };
    if (!def || typeof def !== 'object' || Array.isArray(def)) return null;
    const d = def as Record<string, unknown>;
    const cmd = typeof d.command === 'string' ? d.command.trim() : '';
    const url = typeof d.url === 'string' ? d.url.trim() : '';
    const rawTransport =
      typeof d.type === 'string' ? d.type.toLowerCase() : typeof d.transport === 'string' ? d.transport.toLowerCase() : '';
    const args = Array.isArray(d.args) ? d.args.map((a) => String(a)) : [];
    const env = stringRecord(d.env);
    const headers = stringRecord(d.headers);
    const toolTimeoutSec = posInt(d.toolTimeoutSec ?? d.tool_timeout_sec);
    const startupTimeoutSec = posInt(d.startupTimeoutSec ?? d.startup_timeout_sec);

    if (cmd !== '' || rawTransport === 'stdio') {
      servers.push({
        name,
        transport: 'stdio',
        command: cmd,
        args,
        env,
        ...(toolTimeoutSec ? { toolTimeoutSec } : {}),
        ...(startupTimeoutSec ? { startupTimeoutSec } : {}),
      });
    } else if (url !== '' || rawTransport === 'http' || rawTransport === 'sse' || rawTransport === 'streamable-http') {
      servers.push({
        name,
        transport: rawTransport === 'sse' ? 'sse' : 'http',
        args: [],
        env,
        ...(url ? { url } : {}),
        ...(Object.keys(headers).length > 0 ? { headers } : {}),
        ...(toolTimeoutSec ? { toolTimeoutSec } : {}),
        ...(startupTimeoutSec ? { startupTimeoutSec } : {}),
      });
    }
    return null;
  };

  if (serversMap) {
    for (const [name, def] of Object.entries(serversMap)) {
      const err = parseEntry(name, def);
      if (err) return err;
    }
  } else if (
    typeof obj.command === 'string' ||
    typeof obj.url === 'string' ||
    obj.type === 'stdio' ||
    obj.type === 'http' ||
    obj.type === 'sse' ||
    obj.transport === 'stdio' ||
    obj.transport === 'http' ||
    obj.transport === 'sse'
  ) {
    const err = parseEntry(fallbackName, obj);
    if (err) return err;
  }

  return { ok: true, servers };
}

/** The mark a hub puts on its answer (the result's _meta) to a relayed
 * request that names an agent session without acting as it (tools/list):
 * whether the session is its own, so that a node of several hubs asks the
 * session's hub (machine/relay.ts relayToHubs), which learns from it that
 * the agent has its server. */
export const KNOWN_SESSION = 'knownSession';

const configFileSchema = z.object({
  path: z.string().min(1).max(512),
  content: z.string().max(256 * 1024),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});

export const collabProtocol = defineProtocol('collab', {
  activateConfig: {
    params: z.object({
      version: z.string().regex(MANAGED_CONFIG_VERSION_RE),
      commitSha: z.string().regex(/^[0-9a-f]{7,64}$/),
      bundleDigest: z.string().regex(/^[0-9a-f]{64}$/),
      files: z.array(configFileSchema).max(256),
    }),
    result: z.object({
      activeVersion: z.string(),
      activePath: z.string(),
      retainedVersions: z.array(z.string()),
    }),
    timeoutMs: 30_000,
  },
  configStatus: {
    params: z.object({}),
    result: z.object({
      activeVersion: z.string().nullable(),
      activePath: z.string().nullable(),
      retainedVersions: z.array(z.string()),
    }),
    timeoutMs: 10_000,
  },
  /** Stops injecting the active version (a node of an earlier build has no
   * such action: the hub says the node is outdated). */
  deactivateConfig: {
    params: z.object({}),
    result: z.object({
      activeVersion: z.string().nullable(),
      activePath: z.string().nullable(),
      retainedVersions: z.array(z.string()),
    }),
    timeoutMs: 10_000,
  },
  sessionConfigEnv: {
    params: z.object({
      workspaceId: z.string().min(1).max(128),
      agentKind: z.string().min(1).max(32),
      sessionId: z.string().max(128).optional(),
      enabled: z.boolean(),
    }),
    result: z.object({
      env: z.record(z.string(), z.string()),
      configDir: z.string().nullable(),
      version: z.string().nullable(),
    }),
    timeoutMs: 10_000,
  },
});

/** Public HTTP/protocol error codes emitted by the agent collaboration feature. */
export const ERROR_CODES = [
  'already_resolved',
  'already_superseded',
  'approval_already_used',
  'approval_expired',
  'approval_mismatch',
  'approval_not_found',
  'approval_not_granted',
  'bad_regex',
  'bad_request',
  'cannot_end_self',
  'chat_unavailable',
  'checksum_mismatch',
  'collab_mcp_disabled',
  'config_bundle_too_large',
  'config_file_exists',
  'config_file_too_large',
  'config_not_found',
  'config_repo_unavailable',
  'config_too_many_files',
  'credentials_forbidden',
  'duplicate_config_path',
  'executable_mcp_confirmation_required',
  'failed',
  'forbidden',
  'git_missing',
  'invalid_config_encoding',
  'invalid_config_path',
  'invalid_key',
  'invalid_mcp_json',
  'invalid_node',
  'invalid_opening',
  'invalid_params',
  'invalid_path',
  'invalid_session',
  'invalid_session_id',
  'invalid_terminal',
  'invalid_timeout',
  'invalid_url',
  'invalid_version',
  'invalid_view',
  'invalid_workspace',
  'machine_offline',
  'message_not_found',
  'message_too_large',
  'node_identity_refused',
  'node_push_unavailable',
  'non_transferable_data',
  'not_found',
  'not_stopped',
  'not_withdrawable',
  'notification_too_large',
  'outdated',
  'question_cancelled',
  'question_too_large',
  'recipient_not_found',
  'release_in_use',
  'reserved_mcp_name',
  'session_exists',
  'session_node_mismatch',
  'session_not_found',
  'session_principal_mismatch',
  'supersession_cycle',
  'terminal_node_mismatch',
  'terminals_unavailable',
  'text_too_large',
  'timeout',
  'too_many_approvals',
  'too_many_questions',
  'unauthenticated',
  'unavailable',
  'unknown_tool',
  'unsupported',
  'unsupported_agent_kind',
  'upgrade_required',
  'user_takeover',
  'workspace_busy',
  'workspace_disabled',
  'workspace_hub_mismatch',
  'workspace_unreachable',
] as const;
