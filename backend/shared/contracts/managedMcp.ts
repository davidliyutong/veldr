// Shared by chat adapters and configuration publishers. Reserve host tool
// names even when their provider is absent to prevent impersonation.
import { SLUG } from './brand.ts';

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
