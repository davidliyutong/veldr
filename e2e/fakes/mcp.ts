// Stdio MCP client & prompt directive parser shared by the e2e fake agents
// (acp.ts, codex.ts). Spawns injected MCP servers (such as `<slug> collab-mcp`),
// performs the JSON-RPC 2.0 initialize + tools/list handshake, executes real
// `tools/call` requests, and tears down every child process cleanly on exit.

import { spawn, type ChildProcess } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { Json, Obj, Signal } from './lib';

export interface McpServerSpec {
  name: string;
  command: string;
  args: string[];
  env: Record<string, string>;
}

export interface McpDirective {
  server: string;
  tool: string;
  args: Record<string, unknown>;
}

interface PendingCall {
  resolve: (v: { result?: Json; error?: Json }) => void;
}

/** One spawned stdio MCP server process. */
export class McpClient {
  private readonly child: ChildProcess;
  private readonly pending = new Map<number, PendingCall>();
  private nextId = 1;
  private closed = false;
  readonly ready: Promise<void>;

  constructor(readonly spec: McpServerSpec) {
    this.child = spawn(spec.command, spec.args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, ...spec.env },
    });
    const rl = createInterface({ input: this.child.stdout!, crlfDelay: Infinity });
    rl.on('line', (line) => {
      if (!line.trim()) return;
      let msg: unknown;
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return;
      const obj = msg as { id?: unknown; result?: Json; error?: Json };
      if (typeof obj.id !== 'number') return;
      const p = this.pending.get(obj.id);
      if (!p) return;
      this.pending.delete(obj.id);
      p.resolve({ result: obj.result, error: obj.error });
    });
    const failAll = () => {
      this.closed = true;
      for (const [, p] of this.pending) p.resolve({ error: { code: -32000, message: 'mcp server exited' } });
      this.pending.clear();
    };
    this.child.on('exit', failAll);
    this.child.on('error', failAll);
    this.ready = this.handshake().catch(() => {});
  }

  private write(payload: Record<string, unknown>): boolean {
    if (this.closed || !this.child.stdin || this.child.stdin.destroyed) return false;
    try {
      this.child.stdin.write(JSON.stringify(payload) + '\n');
      return true;
    } catch {
      return false;
    }
  }

  private rpc(method: string, params: Record<string, unknown>, stop?: Signal): Promise<{ result?: Json; error?: Json } | undefined> {
    if (this.closed) return Promise.resolve({ error: { code: -32000, message: 'mcp server closed' } });
    const id = this.nextId++;
    const p = new Promise<{ result?: Json; error?: Json }>((resolve) => {
      this.pending.set(id, { resolve });
    });
    if (!this.write({ jsonrpc: '2.0', id, method, params })) {
      this.pending.delete(id);
      return Promise.resolve({ error: { code: -32000, message: 'mcp write failed' } });
    }
    if (!stop) return p;
    return Promise.race([
      p,
      stop.wait.then(() => {
        this.pending.delete(id);
        return undefined;
      }),
    ]);
  }

  private async handshake(): Promise<void> {
    await this.rpc('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'e2e-fake-agent', version: '1.0.0' },
    });
    this.write({ jsonrpc: '2.0', method: 'notifications/initialized' });
    await this.rpc('tools/list', {});
  }

  async callTool(name: string, args: Record<string, unknown>, stop?: Signal): Promise<string | undefined> {
    await this.ready;
    if (stop?.fired) return undefined;
    const resp = await this.rpc('tools/call', { name, arguments: args }, stop);
    if (!resp) return undefined;
    if (resp.error !== undefined) return JSON.stringify({ error: resp.error });
    const res = resp.result;
    if (res && typeof res === 'object' && !Array.isArray(res) && Array.isArray(res.content)) {
      const texts = res.content
        .filter((c): c is Obj => !!c && typeof c === 'object' && !Array.isArray(c) && typeof c.text === 'string')
        .map((c) => c.text as string);
      if (texts.length > 0) return texts.join('\n');
    }
    return JSON.stringify(res ?? null);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.child.stdin?.end();
    } catch {
      // ignore
    }
    try {
      this.child.kill('SIGTERM');
    } catch {
      // ignore
    }
  }
}

/** Manages MCP client connections per session/thread id with clean teardown. */
export class McpPool {
  private readonly bySession = new Map<string, Map<string, McpClient>>();

  constructor() {
    const cleanup = () => this.closeAll();
    process.on('exit', cleanup);
    process.on('SIGTERM', () => {
      cleanup();
      process.exit(0);
    });
    process.on('SIGINT', () => {
      cleanup();
      process.exit(0);
    });
  }

  attach(sessionId: string, specs: readonly McpServerSpec[]): void {
    if (specs.length === 0) return;
    let map = this.bySession.get(sessionId);
    if (!map) {
      map = new Map();
      this.bySession.set(sessionId, map);
    }
    for (const spec of specs) {
      const prev = map.get(spec.name);
      if (prev && sameSpec(prev.spec, spec)) continue;
      prev?.close();
      map.set(spec.name, new McpClient(spec));
    }
  }

  get(sessionId: string, name: string): McpClient | undefined {
    const map = this.bySession.get(sessionId);
    if (!map) return undefined;
    const direct = map.get(name);
    if (direct) return direct;
    if (name === 'collab') {
      for (const [k, v] of map) {
        if (k === 'collab' || k.endsWith('-collab')) return v;
      }
    }
    return undefined;
  }

  closeAll(): void {
    for (const map of this.bySession.values()) {
      for (const client of map.values()) client.close();
    }
    this.bySession.clear();
  }
}

function sameSpec(a: McpServerSpec, b: McpServerSpec): boolean {
  return (
    a.name === b.name &&
    a.command === b.command &&
    a.args.length === b.args.length &&
    a.args.every((v, i) => v === b.args[i]) &&
    JSON.stringify(a.env) === JSON.stringify(b.env)
  );
}

/** Parses ACP's `params.mcpServers` array. */
export function parseAcpMcpServers(raw: Json | undefined): McpServerSpec[] {
  if (!Array.isArray(raw)) return [];
  const out: McpServerSpec[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const name = typeof item.name === 'string' ? item.name : '';
    const command = typeof item.command === 'string' ? item.command : '';
    if (!name || !command) continue;
    const args = Array.isArray(item.args) ? item.args.filter((a): a is string => typeof a === 'string') : [];
    const env: Record<string, string> = {};
    if (Array.isArray(item.env)) {
      for (const entry of item.env) {
        if (
          entry &&
          typeof entry === 'object' &&
          !Array.isArray(entry) &&
          typeof entry.name === 'string' &&
          typeof entry.value === 'string'
        ) {
          env[entry.name] = entry.value;
        }
      }
    }
    out.push({ name, command, args, env });
  }
  return out;
}

/** Parses Codex app-server's `params.config['mcp_servers.<name>']` entries. */
export function parseCodexMcpServers(config: Json | undefined): McpServerSpec[] {
  if (!config || typeof config !== 'object' || Array.isArray(config)) return [];
  const out: McpServerSpec[] = [];
  for (const [k, v] of Object.entries(config)) {
    if (!k.startsWith('mcp_servers.') || k.endsWith('.enabled')) continue;
    const name = k.slice('mcp_servers.'.length);
    if (!name || config[`mcp_servers.${name}.enabled`] === false) continue;
    if (!v || typeof v !== 'object' || Array.isArray(v)) continue;
    const command = typeof v.command === 'string' ? v.command : '';
    if (!command) continue;
    const args = Array.isArray(v.args) ? v.args.filter((a): a is string => typeof a === 'string') : [];
    const env: Record<string, string> = {};
    if (v.env && typeof v.env === 'object' && !Array.isArray(v.env)) {
      for (const [ek, ev] of Object.entries(v.env)) {
        if (typeof ev === 'string') env[ek] = ev;
      }
    }
    out.push({ name, command, args, env });
  }
  return out;
}

/** Extracts the latest collaboration messageId from a hub-delivered collab envelope, if present. */
export function extractCollabMessageId(text: string): string | undefined {
  const trimmed = text.trimStart();
  if (!trimmed.startsWith('[collab message ')) return undefined;
  let last: string | undefined;
  for (const m of trimmed.matchAll(/\[collab message ([^\s\]]+) from /g)) {
    if (m[1]) last = m[1];
  }
  return last;
}

/** Parses an explicit `[mcp:<server>:<tool>:<jsonArgs>]` directive prompt,
 * resolving `$LAST_MSG_ID` placeholders in string argument values. Only matches
 * when the prompt itself is a directive (never inside a quoted transcript or
 * handoff seed). */
export function parseMcpDirective(text: string, lastMsgId?: string): McpDirective | undefined {
  const trimmed = text.trim();
  if (!trimmed.startsWith('[mcp:')) return undefined;
  const c1 = trimmed.indexOf(':', 5);
  if (c1 < 0) return undefined;
  const c2 = trimmed.indexOf(':', c1 + 1);
  if (c2 < 0) return undefined;
  const server = trimmed.slice(5, c1).trim();
  const tool = trimmed.slice(c1 + 1, c2).trim();
  if (!server || !tool) return undefined;

  let i = c2 + 1;
  while (i < trimmed.length && /\s/.test(trimmed[i]!)) i++;
  if (trimmed[i] !== '{') return undefined;
  let depth = 0;
  let inStr = false;
  let esc = false;
  let end = -1;
  for (let j = i; j < trimmed.length; j++) {
    const ch = trimmed[j]!;
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) {
        end = j;
        break;
      }
    }
  }
  if (end < 0 || trimmed[end + 1] !== ']' || end + 2 !== trimmed.length) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed.slice(i, end + 1));
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
  const resolved = substitutePlaceholders(parsed as Record<string, unknown>, lastMsgId);
  return { server, tool, args: resolved };
}

function substitutePlaceholders(obj: Record<string, unknown>, lastMsgId?: string): Record<string, unknown> {
  if (!lastMsgId) return obj;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (typeof v === 'string') out[k] = v.replaceAll('$LAST_MSG_ID', lastMsgId);
    else if (v && typeof v === 'object' && !Array.isArray(v)) out[k] = substitutePlaceholders(v as Record<string, unknown>, lastMsgId);
    else out[k] = v;
  }
  return out;
}
