// MCP JSON-RPC 2.0 server surface for Agent Collaboration (PLAN.md §9.3, §10).
// Exposes all 25 P8 collaboration tools plus P9 CDP browser automation tools
// (`browser_act`, `browser_takeover_status`) with JSON Schemas and enforces
// verified workspace session context before invoking CollabService.
import type { Tool } from '@modelcontextprotocol/server';
import { Fail } from '#kernel/fail.ts';
import type { Client } from '#kernel/http/env.ts';
import { NAME, SLUG } from '#shared/lib/brand.ts';
import { VERSION } from '#shared/proto/agentproto/index.ts';
import type { CollabService } from './service.ts';
import { BROWSER_CDP_ACTIONS, FIRST_WAVE_AGENT_KINDS } from './types.ts';

export const COLLAB_MCP_SERVER_NAME = `${SLUG}-collab`;
export const MCP_PROTOCOL_VERSION = '2025-03-26';

const STR = { type: 'string' } as const;
const BOOL = { type: 'boolean' } as const;
const NUM = { type: 'number' } as const;
const INT = { type: 'integer' } as const;

export const COLLAB_TOOLS: readonly Tool[] = [
  // Identity & discovery
  {
    name: 'whoami',
    description: 'Return verified workspace identity (hubId, nodeId, workspaceId), session id, permissions, and toggles.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'guide',
    description: 'Return collaboration rules, permission boundaries, mailbox/wake limits, and safe usage guide.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'list_node',
    description: 'List nodes registered on this hub and their connection states.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'read_node',
    description: 'Read details, workspaces, active agents, and managed config status for a node.',
    inputSchema: { type: 'object', properties: { nodeId: STR } },
  },
  {
    name: 'list_terminal',
    description: 'List visible (non-hidden) terminals on a node/workspace with ownership and protection flags.',
    inputSchema: { type: 'object', properties: { nodeId: STR, workspaceId: STR, approvalId: STR } },
  },
  {
    name: 'read_terminal',
    description: 'Read the visible screen of a terminal (always uses lines: 0 so alternate-screen programs are never scrolled).',
    inputSchema: {
      type: 'object',
      properties: { nodeId: STR, workspaceId: STR, terminalId: STR, approvalId: STR },
      required: ['terminalId'],
    },
  },
  {
    name: 'list_agent',
    description: 'List active managed coding agent sessions and their workspace/wake status.',
    inputSchema: { type: 'object', properties: { nodeId: STR, workspaceId: STR, approvalId: STR } },
  },
  // Terminal operations
  {
    name: 'send_text',
    description: 'Send literal text to a terminal.',
    inputSchema: {
      type: 'object',
      properties: { nodeId: STR, workspaceId: STR, terminalId: STR, text: STR, approvalId: STR },
      required: ['terminalId', 'text'],
    },
  },
  {
    name: 'send_keys',
    description: 'Send key sequences (e.g. Enter, Ctrl+C, Tab, Up) to a terminal.',
    inputSchema: {
      type: 'object',
      properties: {
        nodeId: STR,
        workspaceId: STR,
        terminalId: STR,
        keys: { type: 'array', items: STR },
        approvalId: STR,
      },
      required: ['terminalId', 'keys'],
    },
  },
  {
    name: 'wait_for',
    description: 'Wait until terminal screen output matches a substring or regex (default 30s, max 120s; reads screen with lines: 0).',
    inputSchema: {
      type: 'object',
      properties: {
        nodeId: STR,
        workspaceId: STR,
        terminalId: STR,
        pattern: STR,
        regex: BOOL,
        timeoutSec: NUM,
        approvalId: STR,
      },
      required: ['terminalId', 'pattern'],
    },
  },
  {
    name: 'run_in_pane',
    description:
      'Run a command in a new agent-owned terminal bound to the target workspace. Setting focus: true requires user confirmation.',
    inputSchema: {
      type: 'object',
      properties: {
        nodeId: STR,
        workspaceId: STR,
        command: STR,
        cwd: STR,
        label: STR,
        focus: BOOL,
        approvalId: STR,
      },
    },
  },
  {
    name: 'close_terminal',
    description: 'Close a terminal. Closing a user-owned or protected terminal requires user confirmation.',
    inputSchema: {
      type: 'object',
      properties: { nodeId: STR, workspaceId: STR, terminalId: STR, approvalId: STR },
      required: ['terminalId'],
    },
  },
  // Agent collaboration
  {
    name: 'message_agent',
    description: 'Deliver a message (max 16 KiB) to another agent mailbox with permission intersection and wake rule enforcement.',
    inputSchema: {
      type: 'object',
      properties: {
        toSessionId: STR,
        subject: STR,
        body: STR,
        deliveryId: STR,
        replyTo: STR,
        chainId: STR,
        approvalId: STR,
      },
      required: ['toSessionId', 'body'],
    },
  },
  {
    name: 'inbox',
    description: 'Read messages in this agent session mailbox (retained 7 days, max 500 messages).',
    inputSchema: {
      type: 'object',
      properties: { unreadOnly: BOOL, limit: INT, markRead: BOOL },
    },
  },
  {
    name: 'reply',
    description: 'Reply to a received mailbox message within the same collaboration chain.',
    inputSchema: {
      type: 'object',
      properties: { messageId: STR, body: STR, deliveryId: STR, approvalId: STR },
      required: ['messageId', 'body'],
    },
  },
  {
    name: 'wait_for_reply',
    description: 'Wait for a reply to a sent message or chain (default 30s, max 120s).',
    inputSchema: {
      type: 'object',
      properties: { messageId: STR, chainId: STR, timeoutSec: NUM },
    },
  },
  {
    name: 'start_agent',
    description: `Start a managed coding agent (${FIRST_WAVE_AGENT_KINDS.join(', ')}) bound to a target workspace without privilege escalation.`,
    inputSchema: {
      type: 'object',
      properties: {
        agentKind: { type: 'string', enum: [...FIRST_WAVE_AGENT_KINDS] },
        nodeId: STR,
        workspaceId: STR,
        cwd: STR,
        prompt: STR,
        focus: BOOL,
        approvalId: STR,
      },
      required: ['agentKind'],
    },
  },
  {
    name: 'handoff',
    description: 'Hand off task context to another agent session without transferring approvals or credentials.',
    inputSchema: {
      type: 'object',
      properties: {
        targetSessionId: STR,
        targetAgentKind: { type: 'string', enum: [...FIRST_WAVE_AGENT_KINDS] },
        nodeId: STR,
        workspaceId: STR,
        cwd: STR,
        subject: STR,
        summary: STR,
        deliveryId: STR,
        focus: BOOL,
        approvalId: STR,
      },
      required: ['summary'],
    },
  },
  // Files, preview & web
  {
    name: 'open_file',
    description: 'Open a file in the workspace UI. Setting focus: true requires user confirmation.',
    inputSchema: {
      type: 'object',
      properties: { nodeId: STR, workspaceId: STR, path: STR, line: INT, focus: BOOL, approvalId: STR },
      required: ['path'],
    },
  },
  {
    name: 'open_preview',
    description: 'Open a file preview pane in the workspace UI. Setting focus: true requires user confirmation.',
    inputSchema: {
      type: 'object',
      properties: { nodeId: STR, workspaceId: STR, path: STR, focus: BOOL, approvalId: STR },
      required: ['path'],
    },
  },
  {
    name: 'open_browser',
    description: 'Open an http(s) URL in a browser pane bound to the workspace. Setting focus: true requires user confirmation.',
    inputSchema: {
      type: 'object',
      properties: { nodeId: STR, workspaceId: STR, url: STR, focus: BOOL, approvalId: STR },
      required: ['url'],
    },
  },
  {
    name: 'list_browser',
    description: 'List browser panes via the desktop extractor bridge (unavailable when desktop offline, unsupported in WebUI).',
    inputSchema: { type: 'object', properties: { nodeId: STR, workspaceId: STR, approvalId: STR } },
  },
  {
    name: 'read_browser',
    description: 'Read sanitized visible content of a desktop browser view (excludes form values, hidden content, and auth data).',
    inputSchema: {
      type: 'object',
      properties: { nodeId: STR, workspaceId: STR, viewId: STR, approvalId: STR },
      required: ['viewId'],
    },
  },
  // Browser automation via Desktop CDP 1.3 (§10)
  {
    name: 'browser_act',
    description:
      'Execute a single user-approved CDP 1.3 automation action on a desktop BrowserHost view (navigate, snapshot, click, type, press_key, scroll, wait_for_selector, screenshot). Every action requires single-use user approval bound strictly to (agentSession, viewId, action). User can take over immediately at any time.',
    inputSchema: {
      type: 'object',
      properties: {
        nodeId: STR,
        workspaceId: STR,
        viewId: STR,
        action: { type: 'string', enum: [...BROWSER_CDP_ACTIONS] },
        params: { type: 'object' },
        url: STR,
        selector: STR,
        ref: STR,
        text: STR,
        clear: BOOL,
        key: STR,
        modifiers: { type: 'array', items: STR },
        x: NUM,
        y: NUM,
        button: { type: 'string', enum: ['left', 'right', 'middle'] },
        clickCount: INT,
        deltaX: NUM,
        deltaY: NUM,
        visible: BOOL,
        timeoutMs: INT,
        format: { type: 'string', enum: ['png', 'jpeg'] },
        quality: INT,
        fullPage: BOOL,
        approvalId: STR,
      },
      required: ['viewId', 'action'],
    },
  },
  {
    name: 'browser_takeover_status',
    description: 'Check whether the user has taken over a desktop browser view (locking out agent automation until re-authorized).',
    inputSchema: {
      type: 'object',
      properties: { nodeId: STR, workspaceId: STR, viewId: STR, approvalId: STR },
      required: ['viewId'],
    },
  },
  // User communications
  {
    name: 'notify_user',
    description: 'Send a non-blocking notification to the user UI.',
    inputSchema: {
      type: 'object',
      properties: {
        title: STR,
        body: STR,
        level: { type: 'string', enum: ['info', 'warn', 'error'] },
      },
      required: ['body'],
    },
  },
  {
    name: 'ask_user',
    description: 'Prompt the user with a question and optional choices, waiting for their response.',
    inputSchema: {
      type: 'object',
      properties: {
        question: STR,
        options: { type: 'array', items: STR },
        timeoutSec: NUM,
      },
      required: ['question'],
    },
  },
];

export const COLLAB_TOOL_NAMES: ReadonlySet<string> = new Set(COLLAB_TOOLS.map((t) => t.name));

export interface JsonRpcRequest {
  jsonrpc?: unknown;
  id?: string | number | null;
  method?: unknown;
  params?: unknown;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Handles one MCP JSON-RPC 2.0 request against CollabService. Returns null
 * for notifications (no `id`). ctx.principal is the caller as its
 * authenticated transport names it (the hub's HTTP route or a node's agent
 * connection, hub.ts): a tool call acts as the session only when the session
 * is bound to it. */
export async function handleMcpJsonRpc(
  service: CollabService,
  raw: unknown,
  ctx: { sessionId?: string; principal: string; verifiedNodeId?: string; client: Client; signal?: AbortSignal },
): Promise<JsonRpcResponse | null> {
  if (!isObject(raw) || raw.jsonrpc !== '2.0' || typeof raw.method !== 'string') {
    return {
      jsonrpc: '2.0',
      id: isObject(raw) && (typeof raw.id === 'string' || typeof raw.id === 'number') ? raw.id : null,
      error: { code: -32600, message: 'Invalid Request' },
    };
  }
  const hasId = 'id' in raw && raw.id !== undefined;
  const id = typeof raw.id === 'string' || typeof raw.id === 'number' ? raw.id : null;
  const method = raw.method;
  const params = isObject(raw.params) ? raw.params : {};

  if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
    return hasId ? { jsonrpc: '2.0', id, result: {} } : null;
  }

  if (method === 'ping') {
    return { jsonrpc: '2.0', id, result: {} };
  }

  if (method === 'initialize') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: COLLAB_MCP_SERVER_NAME, version: VERSION },
        instructions: `${NAME} workspace-scoped Agent Collaboration MCP server. Call whoami and guide first.`,
      },
    };
  }

  if (method === 'tools/list') {
    return {
      jsonrpc: '2.0',
      id,
      result: { tools: COLLAB_TOOLS },
    };
  }

  if (method === 'tools/call') {
    const toolName = typeof params.name === 'string' ? params.name : '';
    if (!toolName) {
      return { jsonrpc: '2.0', id, error: { code: -32602, message: 'tools/call requires params.name' } };
    }
    if (!COLLAB_TOOL_NAMES.has(toolName)) {
      return { jsonrpc: '2.0', id, error: { code: -32602, message: `unknown tool: ${toolName}` } };
    }
    const toolArgs = isObject(params.arguments) ? params.arguments : {};
    const metaSession = isObject(params._meta) && typeof params._meta.sessionId === 'string' ? params._meta.sessionId : undefined;
    const sessionId = ctx.sessionId || metaSession || '';

    try {
      const result = await service.callTool(sessionId, toolName, toolArgs, {
        client: ctx.client,
        principal: ctx.principal,
        verifiedNodeId: ctx.verifiedNodeId,
        signal: ctx.signal,
      });
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(result) }],
          structuredContent: result,
          isError: false,
        },
      };
    } catch (e) {
      const code = e instanceof Fail ? e.code : 'internal_error';
      const message = e instanceof Error ? e.message : String(e);
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify({ error: code, message }) }],
          isError: true,
        },
      };
    }
  }

  return {
    jsonrpc: '2.0',
    id,
    error: { code: -32601, message: `Method not found: ${method}` },
  };
}
