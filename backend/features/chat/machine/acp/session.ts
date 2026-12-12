// One ACP agent process running one session of a chat: what the agent
// reports (session/update) as chat events and changes of the chat, its
// permission requests as the host's, the user's prompts as turns (one per
// prompt: a prompt while a turn runs waits here and is sent when the turn
// ends), and the session's end.
//
// Everything runs on the host's one thread: the sink is called
// synchronously, in the order things happened, from the notification
// handler (which the connection calls in the order of the agent's output),
// from the turns' ends and from the session's methods. So the host has a
// tool call's stored event before the permission request for it, and every
// event of the session before done settles.
import { COLLAB_MCP_SERVER_NAME, COLLAB_TOOL_NAMES } from '#features/collab/protocol.ts';
import { patchAppliedReport } from '../harness/types.ts';
import { Notice, noticeMethod } from '#shared/proto/agentproto/index.ts';
import {
  ChatProtoError,
  Code,
  EventType,
  QueuedState,
  TurnState,
  type ChatError,
  type ConfigOption,
  type Event,
  type SlashCommand,
} from '#shared/proto/chatproto/index.ts';
import * as chat from '#shared/proto/chatproto/index.ts';
import type { Logger } from '#shared/lib/log.ts';
import type { AgentProcess } from '../agentproc.ts';
import type { McpServer, PromptParams, Session, Sink, StartParams } from '../adapter.ts';
import type { SessionObserver } from '../observer.ts';
import { acpExtension } from './extensions.ts';
import {
  Items,
  UPDATE_COMMANDS,
  UPDATE_CONFIG,
  UPDATE_INFO,
  UPDATE_MODE,
  UPDATE_TOOL,
  UPDATE_TOOL_CALL,
  UPDATE_USAGE,
  UPDATE_USER,
  contentUpdate,
} from './items.ts';
import {
  AbortedError,
  ClosedError,
  Conn,
  ProtocolVersionError,
  PROTOCOL_VERSION,
  RequestError,
  RpcCode,
  TimeoutError,
  initialize,
  permissionCancelled,
  permissionSelected,
  type AgentCapabilities,
} from './rpc.ts';
import {
  LEGACY_MODE_ID,
  LEGACY_MODE_ID_ALT,
  MAX_NAME,
  MODE_CANDIDATES,
  USD_PER_TICK,
  clip,
  clientModeOption,
  cloneConfig,
  cloneUsage,
  configOptions,
  contextSizes,
  hasNativeFullMode,
  hasValue,
  highestAutonomousNativeMode,
  isObj,
  markFull,
  modeValue,
  modesOption,
  optionByID,
  optionOf,
  present,
  sameCommands,
  slashCommands,
  str,
  turnMeta,
  usageUpdate,
  withContext,
  type Obj,
} from './state.ts';

/** A session's times, in milliseconds; shorter in tests. */
export interface AcpTiming {
  initialize: number;
  session: number;
  load: number;
  call: number;
  /** How long an agent whose input closed may take to exit before it gets
   * SIGTERM, term how long after that before SIGKILL. */
  grace: number;
  term: number;
  /** How long the output of an agent that exited is read on. */
  drain: number;
  /** Poll interval for Antigravity on-disk subagent transcripts (defaults to
   * DEFAULT_POLL_MS; 0 disables background polling in tests). */
  subagentPollMs?: number;
}

export const ACP_TIMING: AcpTiming = {
  initialize: 60_000,
  session: 60_000,
  load: 120_000,
  call: 30_000,
  grace: 2000,
  term: 3000,
  drain: 2000,
};

/** The most messages that wait for a running turn. */
export const MAX_QUEUE = 16;
/** The most permissions of a session that wait for the user; an agent
 * that asks more is answered that they were cancelled. */
export const MAX_PENDING = 64;
/** The most kinds of unknown updates and requests a session logs (once
 * each). */
const MAX_UNKNOWN = 64;
/** The longest title a chat takes from its agent. */
export const TITLE_RUNES = 200;

const METHOD_UPDATE = 'session/update';
const METHOD_PERMISSION = 'session/request_permission';

const perr = (code: string, message: string): ChatProtoError => new ChatProtoError({ code, message });

/** A prompt turn that runs: its signal ends with it, or when it is
 * cancelled, and the permissions it asks end then. */
interface Turn {
  readonly ac: AbortController;
}

/** A message that waits for the running turn to end. */
interface Queued {
  message: string;
  clientId: string;
  content: unknown[];
  wireContent?: unknown[];
}

/** The session's own MCP servers (StartParams.mcpServers) as session/new,
 * session/resume and session/load take them: stdio servers, which every
 * agent of the protocol runs. */
export function acpMcpServers(servers: readonly McpServer[]): Array<{
  name: string;
  command: string;
  args: string[];
  env: Array<{ name: string; value: string }>;
}> {
  return servers.map((s) => ({
    name: s.name,
    command: s.command,
    args: [...s.args],
    env: Object.entries(s.env ?? {}).map(([name, value]) => ({ name, value })),
  }));
}

/** The error of a command or a turn, from the error of the call to the
 * agent. */
export function callError(err: unknown): ChatError {
  if (err instanceof ChatProtoError) return { ...err.error };
  if (err instanceof ClosedError) return { code: Code.Ended, message: 'the agent is gone' };
  if (err instanceof RequestError) {
    if (err.code === RpcCode.AuthRequired) return { code: Code.AuthRequired, message: err.message };
    if (err.code === RpcCode.MethodNotFound) return { code: Code.Unsupported, message: 'the agent does not know the method' };
    return { code: Code.Failed, message: err.message };
  }
  if (err instanceof TimeoutError) return { code: Code.Failed, message: 'the agent did not answer in time' };
  if (err instanceof AbortedError) return { code: Code.Ended, message: 'the session ends' };
  return { code: Code.Failed, message: (err as Error)?.message ?? String(err) };
}

/** The error of an agent that did not get to a session; signal is the
 * start's. */
export function startError(signal: AbortSignal, err: unknown): ChatError {
  if (err instanceof ChatProtoError) return { ...err.error };
  if (err instanceof ProtocolVersionError)
    return {
      code: Code.Protocol,
      message: `the agent speaks version ${err.version} of the Agent Client Protocol, this host version ${PROTOCOL_VERSION}`,
    };
  if (err instanceof RequestError) {
    if (err.code === RpcCode.AuthRequired) return { code: Code.AuthRequired, message: err.message };
    // The session to take up is not there (some agents like agy report
    // missing sessions as -32603 InternalError).
    if (
      err.code === RpcCode.ResourceNotFound ||
      (err.code === RpcCode.InternalError && /not found|failed to read session|no such session|does not exist/i.test(err.message))
    )
      return { code: Code.NotFound, message: err.message };
    return { code: Code.StartFailed, message: err.message };
  }
  const reason: unknown = signal.reason;
  if (err instanceof TimeoutError || (signal.aborted && reason instanceof DOMException && reason.name === 'TimeoutError'))
    return { code: Code.StartFailed, message: 'the agent did not start in time' };
  if (signal.aborted || err instanceof AbortedError) return { code: Code.Ended, message: 'the start was called off' };
  if (err instanceof ClosedError) return { code: Code.StartFailed, message: '' };
  return { code: Code.StartFailed, message: (err as Error)?.message ?? String(err) };
}

/** The kind of a permission for a tool call of an ACP tool kind. */
export function permissionKind(toolKind: string): string {
  switch (toolKind) {
    case 'execute':
      return chat.PermissionKind.Command;
    case 'edit':
    case 'write':
    case 'delete':
    case 'move':
      return chat.PermissionKind.File;
    case 'mcp':
      return chat.PermissionKind.MCP;
  }
  return chat.PermissionKind.Tool;
}

/** Whether an ACP toolCall may represent an MCP tool invocation for Auto-mode
 * built-in collab MCP auto-approval. Accepts ONLY calls carrying explicit
 * `_meta.mcp` metadata or an empty / `'mcp'` / `'other'` raw ACP kind,
 * explicitly rejecting non-MCP tool kinds such as `'read'`, `'search'`,
 * `'fetch'`, `'execute'`, `'edit'`, `'write'`, `'delete'`, `'move'`, `'think'`,
 * and `'switch_mode'`. */
function isMcpToolCallKind(rawToolCall: unknown, rawKind: string): boolean {
  const hasMcpMeta = isObj(rawToolCall) && isObj(rawToolCall._meta) && isObj(rawToolCall._meta.mcp);
  if (hasMcpMeta) return true;
  const norm = rawKind.trim().toLowerCase();
  return norm === '' || norm === 'mcp' || norm === 'other';
}

/** Extracts an exact (server, tool) pair from an ACP toolCall payload for
 * Auto-mode built-in collab MCP verification. Returns null whenever server or
 * tool cannot be parsed unambiguously (fail closed; never uses prefix
 * matching and never reads untrusted rawInput arguments). */
export function parseMcpToolCall(rawToolCall: unknown, normalizedToolCall: unknown): { server: string; tool: string } | null {
  const extractMeta = (obj: unknown): { server: string; tool: string } | null | undefined => {
    if (!isObj(obj) || !isObj(obj._meta)) return undefined;
    const meta = obj._meta;
    const mcp = isObj(meta.mcp) ? meta.mcp : undefined;
    if (mcp) {
      const server = firstStr(mcp.serverName, mcp.server, mcp.serverId);
      const tool = firstStr(mcp.toolName, mcp.tool, mcp.name);
      return server && tool ? { server, tool } : null;
    }
    const server = firstStr(meta.mcpServer, meta.serverName, meta.server);
    const tool = firstStr(meta.mcpTool, meta.toolName, meta.tool);
    if (server !== undefined || tool !== undefined) {
      return server && tool ? { server, tool } : null;
    }
    return undefined;
  };

  for (const cand of [rawToolCall, normalizedToolCall]) {
    const metaHit = extractMeta(cand);
    if (metaHit !== undefined) return metaHit;
  }

  const labels: string[] = [];
  for (const cand of [rawToolCall, normalizedToolCall]) {
    if (!isObj(cand)) continue;
    for (const k of ['name', 'toolName', 'title'] as const) {
      if (typeof cand[k] === 'string' && cand[k].trim() !== '') labels.push(cand[k]);
    }
  }
  for (const raw of labels) {
    const parsed = parseMcpToolLabel(raw);
    if (parsed) return parsed;
  }
  return null;
}

function firstStr(...vals: unknown[]): string | undefined {
  for (const v of vals) {
    if (typeof v === 'string' && v.trim() !== '') return v.trim();
  }
  return undefined;
}

function parseMcpToolLabel(raw: string): { server: string; tool: string } | null {
  // Strip at most one optional leading "MCP:" / "Call " label; reject any
  // remaining whitespace so shell commands like "echo veldr-collab/reply"
  // never parse as an MCP tool call.
  const s = raw
    .trim()
    .replace(/^(?:mcp\s*:\s*|call\s+)/i, '')
    .trim();
  if (!s || /\s/.test(s)) return null;
  // mcp__<server>__<tool>
  let m = /^mcp__([A-Za-z0-9._-]+)__([A-Za-z0-9._-]+)$/.exec(s);
  if (m) return { server: m[1]!, tool: m[2]! };
  // <server>/<tool> or <server>:<tool>
  m = /^([A-Za-z0-9._-]+)[/:]([A-Za-z0-9._-]+)$/.exec(s);
  if (m) return { server: m[1]!, tool: m[2]! };
  // mcp_<server>_<tool> (server segment contains no underscores; tool may)
  m = /^mcp_([A-Za-z0-9.-]+)_([A-Za-z0-9_]+)$/.exec(s);
  if (m) return { server: m[1]!, tool: m[2]! };
  // <server>.<tool>
  m = /^([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/.exec(s);
  if (m) return { server: m[1]!, tool: m[2]! };
  return null;
}

/** The agent's options of a permission that the user is offered: not those
 * that allow or reject for good, which an agent may keep in its own
 * settings. */
export function permissionOptions(opts: Array<{ optionId: string; name: string; kind: string }>): chat.PermissionOption[] {
  return opts
    .filter((o) => (o.kind === chat.OptionKind.AllowOnce || o.kind === chat.OptionKind.RejectOnce) && o.optionId !== '')
    .map((o) => ({ optionId: o.optionId, name: clip(o.name, MAX_NAME), kind: o.kind }));
}

/** A permission request's params as the adapter reads them; null for
 * params that are none. */
function permissionParams(p: unknown): { toolCall: unknown; options: Array<{ optionId: string; name: string; kind: string }> } | null {
  if (!isObj(p) || str(p.sessionId) === undefined) return null;
  if (present(p.options) && !Array.isArray(p.options)) return null;
  const options: Array<{ optionId: string; name: string; kind: string }> = [];
  for (const o of (p.options as unknown[] | undefined) ?? []) {
    if (o === null) {
      options.push({ optionId: '', name: '', kind: '' });
      continue;
    }
    if (!isObj(o) || str(o.optionId) === undefined || str(o.name) === undefined || str(o.kind) === undefined) return null;
    options.push({ optionId: str(o.optionId)!, name: str(o.name)!, kind: str(o.kind)! });
  }
  return { toolCall: p.toolCall, options };
}

/** An agent process running one session of a chat. */
export class AcpSession implements Session {
  readonly done: Promise<chat.ChatError | undefined>;
  private resolveDone!: (e: chat.ChatError | undefined) => void;
  conn!: Conn;
  proc!: AgentProcess;
  /** Ends when the session does: the requests of the agent that wait for
   * the user return then. */
  private readonly ac = new AbortController();

  private sid = '';
  private caps: AgentCapabilities = {
    loadSession: false,
    image: false,
    audio: false,
    embeddedContext: false,
    list: false,
    resume: false,
    close: false,
    fork: false,
  };
  private readonly it: Items;
  private turn: Turn | null = null;
  private compactingTurn: Turn | null = null;
  private preCompactUsed = 0;
  private lastUsed = 0;
  private queue: Queued[] = [];
  /** session/load replays what the chat's log has. */
  private replaying = false;
  private closing = false;
  private ended = false;
  private err: ChatError | undefined;
  private pending = 0;
  private config: ConfigOption[] = [];
  /** The id of the option made of the agent's session modes; "" for none. */
  private legacy = '';
  /** The id of the client-enforced permission mode option (for agents like
   * Grok that advertise no mode option); "" when the agent has native modes. */
  private clientModeId = '';
  private clientMode: string = chat.Mode.Default;
  /** For ACP agents with native modes lacking any Mode.Full value (e.g. agy's
   * default | accept-edits | auto | plan), the host synthesizes Mode.Full
   * over the highest native autonomous mode (typically 'auto') and enforces
   * hostBypassPermissions via AllowOnce in session/request_permission. */
  private synthesizedFullModeId = '';
  private synthesizedFullNativeMode = '';
  private nativeModeValue = '';
  private hostBypassPermissions = false;
  /** Exact server id of the host-injected built-in collaboration MCP server
   * when this session collaborates; "" otherwise. */
  private builtinCollabMcpName = '';
  /** One-time first-turn managed-config preamble injected on the wire only. */
  private firstTurnPreamble = '';
  private onPreambleInjected?: () => void;
  private commands: SlashCommand[] = [];
  /** Context windows by model id. */
  private sizes = new Map<string, number>();
  /** The agent sent a usage_update, and one with its cost. */
  private sawUsage = false;
  private sawCost = false;
  private readonly unknown = new Set<string>();
  private readonly kind: string;
  private readonly logger: Logger;
  private readonly sink: Sink;
  private readonly t: AcpTiming;
  private observer: SessionObserver | null = null;

  constructor(kind: string, logger: Logger, sink: Sink, t: AcpTiming, itemPrefix: string) {
    this.kind = kind;
    this.logger = logger;
    this.sink = sink;
    this.t = t;
    this.done = new Promise((r) => (this.resolveDone = r));
    this.it = new Items(itemPrefix, true, (ev) => this.emit(ev));
  }

  /** Agent kind id served by this session (e.g. 'agy', 'kimi', 'grok'). */
  get agentKind(): string {
    return this.kind;
  }

  /** Speaks the protocol on proc's pipes and follows its end. */
  attach(proc: AgentProcess, name: string): void {
    this.proc = proc;
    this.conn = new Conn(proc, this, { name, logger: this.logger });
    this.watch().catch((e: unknown) => this.logf(`watching the agent: ${(e as Error).message}`));
  }

  get id(): string {
    return this.sid;
  }

  /** The agent's process id, which is its process group's. */
  get pid(): number {
    return this.proc?.pid ?? 0;
  }

  private logf(line: string): void {
    this.logger(`acp ${this.kind}: ${line}`);
  }

  /** Logs what the session passes over, once for each kind. */
  private once(what: string): void {
    if (this.unknown.has(what) || this.unknown.size >= MAX_UNKNOWN) return;
    this.unknown.add(what);
    this.logf(`passed over ${what}`);
  }

  private emit(ev: Event): void {
    this.sink.event(ev);
  }

  /** States the session's configuration options, and the capabilities they
   * make. */
  private stateConfig(): void {
    const cfg = cloneConfig(this.config);
    const model = optionOf(cfg, chat.Category.Model) !== undefined;
    const effort = optionOf(cfg, chat.Category.ThoughtLevel) !== undefined;
    this.sink.update((c) => {
      if (cfg.length > 0) c.config = cfg;
      else delete c.config;
      c.capabilities.model = model;
      c.capabilities.effort = effort;
    });
  }

  /** Takes the agent's configuration options, its session modes, or both:
   * an agent without an option of category mode has its session modes as an
   * option of the chat's own (LEGACY_MODE_ID), which session/set_mode sets;
   * an agent with neither gets a client-enforced permission mode option
   * applied in session/request_permission via allow_once. undefined leaves
   * what the session has. */
  takeConfig(options: unknown, modes: unknown): void {
    let mode: ConfigOption | undefined;
    let cfg: ConfigOption[] = [];
    for (const o of this.config) {
      if (this.legacy !== '' && o.id === this.legacy) mode = cloneConfig([o])[0];
      else if (this.clientModeId !== '' && o.id === this.clientModeId) continue;
      else cfg.push(o);
    }
    if (present(options)) cfg = configOptions(options) ?? [];
    if (present(modes)) {
      const o = modesOption(modes, '');
      if (o) mode = o;
    }
    this.legacy = '';
    this.clientModeId = '';
    if (!optionOf(cfg, chat.Category.Mode)) {
      const id = optionByID(cfg, LEGACY_MODE_ID) ? LEGACY_MODE_ID_ALT : LEGACY_MODE_ID;
      if (mode) {
        mode.id = id;
        cfg.push(mode);
        this.legacy = id;
      } else {
        cfg.push(clientModeOption(id, this.clientMode));
        this.clientModeId = id;
      }
    }
    markFull(cfg);
    // Synthesize Mode.Full for agents that expose native modes without any
    // native full-access value (e.g. Antigravity's default | accept-edits |
    // auto | plan). Gated by chat.allowFullAccess via ConfigValue.full.
    const modeOpt = optionOf(cfg, chat.Category.Mode);
    if (this.clientModeId === '' && modeOpt && modeOpt.options.length > 0 && !hasNativeFullMode(modeOpt)) {
      const rawCurrent = modeOpt.currentValue;
      this.nativeModeValue = rawCurrent;
      this.synthesizedFullModeId = modeOpt.id;
      this.synthesizedFullNativeMode = highestAutonomousNativeMode(modeOpt);
      modeOpt.options.push({ value: chat.Mode.Full, name: 'Full access', full: true });
      if (this.hostBypassPermissions) {
        if (rawCurrent === this.synthesizedFullNativeMode) {
          modeOpt.currentValue = chat.Mode.Full;
        } else {
          // Agent explicitly switched away from the underlying autonomous mode.
          this.hostBypassPermissions = false;
        }
      }
    } else {
      if (modeOpt && this.clientModeId === '') this.nativeModeValue = modeOpt.currentValue;
      this.synthesizedFullModeId = '';
      this.synthesizedFullNativeMode = '';
      this.hostBypassPermissions = false;
    }
    this.config = cfg;
    this.stateConfig();
  }

  /** The configuration options as the session keeps them (tests). */
  get configOptions(): ConfigOption[] {
    return cloneConfig(this.config);
  }

  /** Whether the agent advertises a /compact slash command. */
  private hasCompactCommand(): boolean {
    return this.commands.some((c) => c.name.replace(/^\/+/, '').toLowerCase() === 'compact');
  }

  /** Speaks the protocol up to the session, and sets what the chat starts
   * with. */
  async open(p: StartParams, signal: AbortSignal): Promise<void> {
    const init = await initialize(this.conn, p.client, this.t.initialize, signal);
    this.caps = init.capabilities;
    const meta = p.newSessionMeta ? { _meta: p.newSessionMeta } : {};
    const mcpServers = acpMcpServers(p.mcpServers ?? []);
    let res: unknown;
    let id = p.resume;
    const loadSession = async () => {
      // The agent replays the session before it answers: the chat's log has
      // all of it.
      this.sid = id;
      this.replaying = true;
      try {
        return await this.conn.call('session/load', { sessionId: id, cwd: p.cwd, mcpServers, ...meta }, { ms: this.t.load, signal });
      } finally {
        this.replaying = false;
      }
    };
    if (p.resume === '') {
      res = await this.conn.call('session/new', { cwd: p.cwd, mcpServers, ...meta }, { ms: this.t.session, signal });
      if (!isObj(res) || typeof res.sessionId !== 'string' || res.sessionId === '')
        throw new Error('acp: session/new: an answer without a sessionId');
      id = res.sessionId;
    } else if (this.caps.resume) {
      this.sid = id;
      try {
        res = await this.conn.call('session/resume', { sessionId: id, cwd: p.cwd, mcpServers, ...meta }, { ms: this.t.session, signal });
      } catch (err) {
        if (
          this.caps.loadSession &&
          err instanceof RequestError &&
          err.code === RpcCode.InternalError &&
          /session\/load|failed to read session/i.test(err.message)
        ) {
          res = await loadSession();
        } else {
          throw err;
        }
      }
    } else if (this.caps.loadSession) {
      res = await loadSession();
    } else {
      throw perr(Code.Unsupported, 'the agent cannot take up a session');
    }
    const r: Obj = isObj(res) ? res : {};
    const version = clip(init.version, MAX_NAME);
    const caps: chat.Capabilities = {
      images: this.caps.image,
      compact: this.hasCompactCommand(),
      queue: true,
      plan: false,
      questions: false,
      effort: false,
      model: false,
      cancelQueued: true,
      steer: false,
      stopTask: false,
      fork: this.caps.fork,
      rewind: false,
      rewindFiles: false,
    };
    this.sid = id;
    const ext = acpExtension(this.kind);
    if (ext?.createObserver) {
      this.observer = ext.createObserver(
        p,
        {
          emit: (ev) => this.emit(ev),
          updateTasks: (tasks) => {
            if (this.ended || this.closing) return;
            this.sink.update((c) => {
              if (tasks.length > 0) c.tasks = tasks;
              else delete c.tasks;
            });
          },
          logf: (line) => this.logf(line),
        },
        this.t.subagentPollMs,
      );
      this.observer.setSession(id);
    }
    this.sizes = contextSizes(r.models);
    this.sink.update((c) => {
      c.sessionId = id;
      if (version) c.agentVersion = version;
      else delete c.agentVersion;
      c.capabilities = { ...caps };
    });
    if (p.options.mode === chat.Mode.AcceptEdits || (p.options.mode === chat.Mode.Full && p.settings.allowFull)) {
      this.clientMode = p.options.mode;
    }
    const injectedBuiltIn =
      p.builtinCollabMcpName !== undefined
        ? p.builtinCollabMcpName
        : p.mcpServers?.some((s) => s.name === COLLAB_MCP_SERVER_NAME)
          ? COLLAB_MCP_SERVER_NAME
          : '';
    this.builtinCollabMcpName = injectedBuiltIn !== '' && p.mcpServers?.some((s) => s.name === injectedBuiltIn) ? injectedBuiltIn : '';
    this.firstTurnPreamble = p.firstTurnPreamble?.trim() ?? '';
    this.onPreambleInjected = p.onPreambleInjected;
    this.takeConfig(r.configOptions, r.modes);
    await this.applyOptions(p.options, p.settings, signal);
  }

  /** Sets what the chat starts with: the model, the effort and the mode,
   * each when the agent has it and it is not already set. A value the agent
   * does not offer is left (the host checks what it was asked). */
  private async applyOptions(o: chat.Options, settings: chat.ClampedHostSettings, signal: AbortSignal): Promise<void> {
    // The model: the first of the chat's (Options.model, then Options.models) the agent offers.
    const modelOpt = optionOf(this.config, chat.Category.Model);
    const models = chat.startModels(o);
    const model = (modelOpt && models.find((m) => hasValue(modelOpt, m))) || models[0];
    const wants: Array<[string, string | undefined]> = [
      [chat.Category.Model, model],
      [chat.Category.ThoughtLevel, o.effort],
      [chat.Category.Mode, o.mode],
    ];
    for (const [category, want] of wants) {
      if (!want) continue;
      const opt = optionOf(this.config, category);
      let value = '';
      if (opt) {
        value = category === chat.Category.Mode ? modeValue(opt, want) : hasValue(opt, want) ? want : '';
      }
      if (!opt || value === '') {
        this.logf(`no ${category} ${JSON.stringify(want)} to start with`);
        continue;
      }
      if (category === chat.Category.Mode) {
        const chosen = opt.options.find((v) => v.value === value);
        if ((value === chat.Mode.Full || chosen?.full) && !settings.allowFull) {
          this.logf(`full access is off; skipping start mode ${JSON.stringify(value)}`);
          continue;
        }
      }
      if (value === opt.currentValue) continue;
      try {
        await this.set(signal, this.sid, opt.id, value, opt.id === this.legacy);
      } catch (e) {
        this.logf(`setting ${opt.id} to ${JSON.stringify(value)}: ${(e as Error).message}`);
      }
    }
    // Dynamically apply core harness context_window / auto_compact if the ACP
    // agent exposes matching configOptions; update appliedReport when applied
    // so live chats reflect actual runtime support rather than staying stale.
    let appliedCtx: string | undefined;
    if (settings.contextWindowTokens && settings.contextWindowTokens > 0) {
      const ctxOpt = this.config.find((c) => c.category === 'context_window' || c.id === 'context_window' || c.id === 'contextWindow');
      if (ctxOpt) {
        const picked = pickClosestTokenOption(ctxOpt, settings.contextWindowTokens);
        if (picked) {
          if (picked === ctxOpt.currentValue) {
            appliedCtx = picked;
          } else {
            try {
              await this.set(signal, this.sid, ctxOpt.id, picked, false);
              appliedCtx = picked;
            } catch (e) {
              this.logf(`setting ${ctxOpt.id} to ${JSON.stringify(picked)}: ${(e as Error).message}`);
            }
          }
        }
      }
    }
    let appliedCmp: string | undefined;
    if (settings.autoCompactRatio && settings.autoCompactRatio > 0) {
      const cmpOpt = this.config.find((c) => c.category === 'auto_compact' || c.id === 'auto_compact' || c.id === 'autoCompactRatio');
      if (cmpOpt) {
        const picked = pickClosestRatioOption(cmpOpt, settings.autoCompactRatio);
        if (picked) {
          if (picked === cmpOpt.currentValue) {
            appliedCmp = picked;
          } else {
            try {
              await this.set(signal, this.sid, cmpOpt.id, picked, false);
              appliedCmp = picked;
            } catch (e) {
              this.logf(`setting ${cmpOpt.id} to ${JSON.stringify(picked)}: ${(e as Error).message}`);
            }
          }
        }
      }
    }
    if (appliedCtx !== undefined || appliedCmp !== undefined) {
      this.sink.update((c) => {
        if (appliedCtx !== undefined) {
          c.appliedReport = patchAppliedReport(c.appliedReport, 'context_window', 'native', `acp:${appliedCtx}`);
        }
        if (appliedCmp !== undefined) {
          c.appliedReport = patchAppliedReport(c.appliedReport, 'auto_compact', 'native', `acp:${appliedCmp}`);
        }
      });
    }
  }

  /** A notification of the agent (rpc.Handler), in the order of its
   * output. */
  notification(method: string, params: unknown): void {
    if (method !== METHOD_UPDATE) {
      this.once(`notification ${method}`);
      return;
    }
    const u = isObj(params) ? params.update : undefined;
    if (
      !isObj(params) ||
      typeof params.sessionId !== 'string' ||
      !isObj(u) ||
      typeof u.sessionUpdate !== 'string' ||
      u.sessionUpdate === ''
    ) {
      this.once('a malformed session/update');
      return;
    }
    if (this.ended || (this.sid !== '' && params.sessionId !== this.sid)) return;
    const kind = u.sessionUpdate;
    if (contentUpdate(kind)) {
      if (this.replaying) return; // what the chat's log has
      if (kind === UPDATE_USER) {
        this.once(`update ${kind}`);
        return; // the host states the user's prompts
      }
      if (this.observer?.onToolUpdate && (kind === UPDATE_TOOL_CALL || kind === UPDATE_TOOL)) {
        const norm = this.observer.onToolUpdate(u);
        if (norm) {
          this.it.update(UPDATE_TOOL_CALL, norm);
          return;
        }
      }
      this.it.update(kind, u);
      return;
    }
    switch (kind) {
      case UPDATE_COMMANDS: {
        const cmds = slashCommands(u);
        if (cmds && !sameCommands(cmds, this.commands)) {
          this.commands = cmds;
          const cp = cmds.map((c) => ({ ...c }));
          const compact = this.hasCompactCommand();
          this.sink.update((c) => {
            if (cp.length > 0) c.commands = cp;
            else delete c.commands;
            c.capabilities.compact = compact;
          });
        }
        return;
      }
      case UPDATE_CONFIG:
        if (present(u.configOptions)) this.takeConfig(u.configOptions, undefined);
        return;
      case UPDATE_MODE: {
        const o =
          this.legacy !== ''
            ? optionByID(this.config, this.legacy)
            : this.synthesizedFullModeId !== ''
              ? optionByID(this.config, this.synthesizedFullModeId)
              : undefined;
        if (o && typeof u.currentModeId === 'string' && hasValue(o, u.currentModeId)) {
          this.nativeModeValue = u.currentModeId;
          if (this.synthesizedFullModeId === o.id && this.hostBypassPermissions) {
            if (u.currentModeId === this.synthesizedFullNativeMode) {
              if (o.currentValue !== chat.Mode.Full) {
                o.currentValue = chat.Mode.Full;
                this.stateConfig();
              }
              return;
            }
            this.hostBypassPermissions = false;
          }
          o.currentValue = u.currentModeId;
          this.stateConfig();
        }
        return;
      }
      case UPDATE_INFO: {
        if (typeof u.title !== 'string') return;
        const title = clip(u.title.trim(), TITLE_RUNES);
        if (title !== '') this.sink.update((c) => void (c.title = title));
        return;
      }
      case UPDATE_USAGE: {
        const n = usageUpdate(u);
        if (!n) {
          this.once('a malformed usage_update');
          return;
        }
        this.sawUsage = true;
        if (n.cost) this.sawCost = true;
        // During a /compact turn, some ACP agents emit the summarization LLM
        // call's pre-compact prompt size (>= preCompactUsed) instead of the
        // compacted context size: keep context usage invalidated until a real
        // post-compact or next-turn update arrives.
        const ignoreSpike =
          this.turn !== null && this.turn === this.compactingTurn && n.used > 0 && this.preCompactUsed > 0 && n.used >= this.preCompactUsed;
        if (!ignoreSpike) this.lastUsed = n.used;
        this.sink.update((c) => {
          const usage = cloneUsage(c.usage);
          if (!ignoreSpike) {
            const size = n.size > 0 ? n.size : usage.size;
            withContext(usage, n.used, size);
            delete usage.stale;
          }
          if (n.cost) usage.cost = { ...n.cost };
          c.usage = usage;
        });
        return;
      }
    }
    this.once(`update ${kind}`);
  }

  /** A request of the agent (rpc.Handler): a permission, which waits for
   * the user's answer, the turn's cancel or the session's end; every other
   * method is one this client does not serve. */
  async request(method: string, params: unknown, signal: AbortSignal): Promise<unknown> {
    if (method !== METHOD_PERMISSION) {
      this.once(`request ${method}`);
      throw RequestError.methodNotFound(method);
    }
    const req = permissionParams(params);
    if (!req) throw new RequestError(RpcCode.InvalidParams, 'Invalid params');
    if (this.ended || this.pending >= MAX_PENDING) return permissionCancelled();
    this.pending++;
    try {
      const toolCall = this.it.toolCall(req.toolCall);
      const tc = isObj(req.toolCall) ? req.toolCall : {};
      let kind = this.it.toolKind(typeof tc.toolCallId === 'string' ? tc.toolCallId : '');
      if (typeof tc.kind === 'string' && tc.kind !== '') kind = tc.kind;
      if (!kind || kind.toLowerCase() === 'other') {
        const xai = isObj(tc._meta) && isObj(tc._meta['x.ai/tool']) ? tc._meta['x.ai/tool'] : undefined;
        if (xai && typeof xai.kind === 'string' && xai.kind !== '') kind = xai.kind;
      }
      const options = permissionOptions(req.options);
      if (options.length === 0) return permissionCancelled();
      const permKind = permissionKind(kind);
      const shouldAutoApprove =
        (this.clientModeId !== '' &&
          (this.clientMode === chat.Mode.Full || (this.clientMode === chat.Mode.AcceptEdits && permKind === chat.PermissionKind.File))) ||
        this.hostBypassPermissions ||
        ((this.isCurrentModeAuto() || this.isCurrentModeFull()) &&
          permKind !== chat.PermissionKind.Command &&
          permKind !== chat.PermissionKind.File &&
          isMcpToolCallKind(req.toolCall, kind) &&
          this.isExactBuiltinCollabMcpCall(req.toolCall, toolCall));
      if (shouldAutoApprove) {
        // Only AllowOnce may ever be auto-selected; NEVER AllowAlways (which
        // would persist permission into the user's agent settings). When the
        // agent offered no AllowOnce option, fall through to ask the user (with
        // allow_always stripped) or cancel if no user answers.
        const allow = options.find((o) => o.kind === chat.OptionKind.AllowOnce);
        if (allow) return permissionSelected(allow.optionId);
      }
      const wait = AbortSignal.any([(this.turn?.ac ?? this.ac).signal, signal]);
      if (wait.aborted) return permissionCancelled();
      // The host has what came before the request: the tool call's events
      // went to the sink synchronously, before this request was read.
      let ans;
      try {
        ans = await this.sink.permission({ kind: permKind, toolCall, options, parent: '' }, wait);
      } catch {
        return permissionCancelled();
      }
      if (ans.cancelled || !options.some((o) => o.optionId === ans.option)) return permissionCancelled();
      return permissionSelected(ans.option);
    } finally {
      this.pending--;
    }
  }

  /** Whether the session is currently in Mode.Auto. */
  private isCurrentModeAuto(): boolean {
    const o = optionOf(this.config, chat.Category.Mode);
    return !!o && MODE_CANDIDATES[chat.Mode.Auto]!.includes(o.currentValue);
  }

  /** Whether the session is currently in Mode.Full (native or synthesized). */
  private isCurrentModeFull(): boolean {
    if (this.hostBypassPermissions) return true;
    const o = optionOf(this.config, chat.Category.Mode);
    return !!o && (o.currentValue === chat.Mode.Full || MODE_CANDIDATES[chat.Mode.Full]!.includes(o.currentValue));
  }

  /** True ONLY when this session has the built-in collaboration MCP server
   * injected AND the tool call exact-matches (server === builtinCollabMcpName)
   * AND tool is in the fixed COLLAB_TOOL_NAMES set. Fails closed otherwise. */
  private isExactBuiltinCollabMcpCall(rawToolCall: unknown, normalizedToolCall: unknown): boolean {
    if (!this.builtinCollabMcpName) return false;
    const parsed = parseMcpToolCall(rawToolCall, normalizedToolCall);
    if (!parsed) return false;
    return parsed.server === this.builtinCollabMcpName && COLLAB_TOOL_NAMES.has(parsed.tool);
  }

  /** Why the session takes no command; null when it does. */
  private usable(): ChatProtoError | null {
    if (this.ended || this.closing) return perr(Code.Ended, 'the agent is gone');
    return null;
  }

  /** Starts a turn with the user's message, or queues it while one runs:
   * the protocol has a turn per prompt, and the message is sent once the
   * turn ended (a queued event waiting, then taken). With delivery
   * "interrupt", the prompt is placed ahead of unrelated queued messages and
   * only the active turn is cancelled. A message that starts a turn the host
   * did not record is told here (its user event). */
  async prompt(p: PromptParams): Promise<void> {
    this.checkContent(p.content);
    const e = this.usable();
    if (e) throw e;
    const isDirectCompact = this.hasCompactCommand() && isCompactPrompt(p.content);
    const prefixBlocks: unknown[] = [];
    if (this.firstTurnPreamble && !isDirectCompact) {
      prefixBlocks.push({ type: 'text', text: this.firstTurnPreamble });
      this.firstTurnPreamble = '';
      this.onPreambleInjected?.();
    }
    if (p.handoffContext) prefixBlocks.push({ type: 'text', text: p.handoffContext });
    const wireContent = prefixBlocks.length > 0 ? [...prefixBlocks, ...p.content] : [...p.content];
    if (this.turn || this.queue.length > 0) {
      if (p.delivery === chat.Delivery.Steer) {
        throw perr(Code.Unsupported, 'the agent does not support mid-turn steering');
      }
      if (this.queue.length >= MAX_QUEUE) throw perr(Code.Busy, 'too many messages wait for the turn');
      const q: Queued = {
        message: p.message,
        clientId: p.clientId,
        content: [...p.content],
        ...(prefixBlocks.length > 0 ? { wireContent } : {}),
      };
      if (p.delivery === chat.Delivery.Interrupt) {
        this.queue.unshift(q);
        this.emit(queuedEvent(QueuedState.Waiting, q, true));
        await this.cancel(undefined, { keepQueue: true });
        return;
      }
      this.queue.push(q);
      this.emit(queuedEvent(QueuedState.Waiting, q, true));
      return;
    }
    // Not recorded: the host saw a turn run, which ended meanwhile.
    const user: Event | undefined = p.recorded
      ? undefined
      : {
          t: EventType.User,
          content: [...p.content],
          ...(p.clientId ? { clientId: p.clientId } : {}),
          ...(p.uuid ? { item: p.uuid } : {}),
        };
    if (isDirectCompact) {
      this.invalidateUsageForCompact();
      this.emit({ t: EventType.Notice, method: noticeMethod(Notice.Compacting) });
    }
    const t = this.startTurn(wireContent, user);
    if (isDirectCompact) this.compactingTurn = t;
  }

  /** Resets displayed context usage to 0 (stale/invalid) upon compaction,
   * preserving context window size, cost and limits until the next real
   * usage_update arrives. */
  private invalidateUsageForCompact(): void {
    this.preCompactUsed = this.lastUsed;
    this.lastUsed = 0;
    this.sink.update((c) => {
      const usage = cloneUsage(c.usage);
      withContext(usage, 0, usage.size);
      usage.stale = true;
      c.usage = usage;
    });
  }

  /** Refuses content blocks the agent did not say it takes. */
  private checkContent(content: unknown[]): void {
    if (content.length === 0) throw perr(Code.BadRequest, 'a prompt without content');
    for (const b of content) {
      if (!isObj(b) || str(b.type) === undefined) throw perr(Code.BadRequest, 'a content block that is no object');
      let ok = true;
      switch (b.type) {
        case 'text':
        case 'resource_link':
          break;
        case 'image':
          ok = this.caps.image;
          break;
        case 'audio':
          ok = this.caps.audio;
          break;
        case 'resource':
          ok = this.caps.embeddedContext;
          break;
        default:
          throw perr(Code.BadRequest, 'a content block of an unknown type');
      }
      if (!ok) throw perr(Code.Unsupported, `the agent takes no ${String(b.type)} blocks`);
    }
  }

  /** Sends a prompt as a turn, after the prompt's user event when user is
   * given. No turn runs. The prompt is written before startTurn returns, so
   * a cancel after it goes after it. */
  private startTurn(content: unknown[], user: Event | undefined): Turn {
    this.it.endTurn(); // what the agent said between turns
    if (user) this.emit(user);
    const t: Turn = { ac: new AbortController() };
    this.turn = t;
    this.emit({ t: EventType.Turn, state: TurnState.Start });
    const answer = this.conn.call('session/prompt', { sessionId: this.sid, prompt: content }, { signal: this.ac.signal });
    this.runTurn(t, answer).catch((e: unknown) => this.logf(`a turn: ${(e as Error).message}`));
    return t;
  }

  /** Waits for the agent's end of a turn, then sends the next queued
   * message. */
  private async runTurn(t: Turn, answer: Promise<unknown>): Promise<void> {
    let res: unknown;
    let err: unknown;
    try {
      res = await answer;
      if (res !== null && !isObj(res)) throw new Error('acp: session/prompt: a malformed answer');
      if (isObj(res) && str(res.stopReason) === undefined) throw new Error('acp: session/prompt: a malformed answer');
    } catch (e) {
      err = e;
    }
    // The session's end ends the turn.
    if (this.turn !== t || err instanceof ClosedError || this.ac.signal.aborted) return;
    const wasCompacting = this.compactingTurn === t;
    if (wasCompacting) this.compactingTurn = null;
    const aborted = err !== undefined || (isObj(res) && res.stopReason === 'cancelled');
    this.observer?.onTurnEnd?.(aborted);
    this.it.endTurn(aborted && this.observer?.tracks ? (id) => !this.observer!.tracks!(id) : undefined);
    this.turn = null;
    t.ac.abort();
    if (err !== undefined) {
      this.emit({ t: EventType.Turn, state: TurnState.Error, error: callError(err) });
    } else {
      const r: Obj = isObj(res) ? res : {};
      const stopReason = str(r.stopReason)!;
      if (wasCompacting && stopReason !== 'cancelled') {
        this.emit({ t: EventType.Notice, method: noticeMethod(Notice.Compacted) });
      }
      this.emit({ t: EventType.Turn, state: TurnState.End, ...(stopReason ? { stopReason } : {}) });
      this.turnUsage(r, wasCompacting);
    }
    const q = this.queue.shift();
    if (q && !this.closing) {
      this.emit(queuedEvent(QueuedState.Taken, q, true));
      const isQueuedCompact = this.hasCompactCommand() && isCompactPrompt(q.content);
      if (isQueuedCompact) {
        this.invalidateUsageForCompact();
        this.emit({ t: EventType.Notice, method: noticeMethod(Notice.Compacting) });
      }
      const nextTurn = this.startTurn(q.wireContent ?? q.content, undefined);
      if (isQueuedCompact) this.compactingTurn = nextTurn;
    } else if (q) {
      this.queue.unshift(q);
    }
  }

  /** Takes what an answer's _meta tells of the turn (Grok's): the context
   * in use, when the agent sends no usage_update, and the turn's cost, added
   * to the session's, when it sends no cost. */
  private turnUsage(res: Obj, wasCompacting = false): void {
    if (!present(res._meta)) return;
    const m = turnMeta(res._meta);
    if (!m) return;
    const ignoreSpike = wasCompacting && m.totalTokens > 0 && this.preCompactUsed > 0 && m.totalTokens >= this.preCompactUsed;
    const setContext = !this.sawUsage && m.totalTokens > 0 && !ignoreSpike;
    const used = m.totalTokens;
    const size = this.sizes.get(m.modelId) ?? 0;
    const cost = !this.sawCost && m.costUsdTicks > 0 ? m.costUsdTicks * USD_PER_TICK : 0;
    if (!setContext && cost === 0) return;
    if (setContext) this.lastUsed = used;
    this.sink.update((c) => {
      const usage = cloneUsage(c.usage);
      if (setContext) {
        const effectiveSize = size > 0 ? size : usage.size;
        withContext(usage, used, effectiveSize);
        delete usage.stale;
      }
      if (cost > 0) {
        if (!usage.cost || usage.cost.currency !== 'USD') usage.cost = { amount: 0, currency: 'USD' };
        usage.cost.amount += cost;
      }
      c.usage = usage;
    });
  }

  /** Cancels the running turn: the agent is told, the permissions it asks
   * are answered as cancelled, and (unless opts.keepQueue is true) the
   * queued messages are withdrawn. */
  async cancel(_signal?: AbortSignal, opts?: { keepQueue?: boolean }): Promise<void> {
    const e = this.usable();
    if (e) throw e;
    if (!opts?.keepQueue) this.dropQueue();
    const t = this.turn;
    if (!t) return;
    t.ac.abort();
    try {
      await this.conn.notify('session/cancel', { sessionId: this.sid });
    } catch (err) {
      throw new ChatProtoError(callError(err));
    }
  }

  /** Withdraws every queued message. */
  private dropQueue(): void {
    for (const q of this.queue) this.emit(queuedEvent(QueuedState.Cancelled, q, false));
    this.queue = [];
  }

  async cancelQueued(message: string): Promise<void> {
    const e = this.usable();
    if (e) throw e;
    const i = this.queue.findIndex((q) => q.message === message);
    if (i < 0) throw perr(Code.NotFound, 'no such message waits');
    const [q] = this.queue.splice(i, 1);
    this.emit(queuedEvent(QueuedState.Cancelled, q!, false));
  }

  /** Promotes a queued message to run immediately by cancelling only the
   * active turn (delivery "interrupt"); mid-turn steering is unsupported. */
  async steerQueued(message: string, delivery: 'steer' | 'interrupt', _signal?: AbortSignal): Promise<void> {
    const e = this.usable();
    if (e) throw e;
    if (delivery !== 'interrupt') throw perr(Code.Unsupported, 'the agent does not support mid-turn steering');
    const i = this.queue.findIndex((q) => q.message === message);
    if (i < 0) throw perr(Code.NotFound, 'no such message waits');
    if (i > 0) {
      const [q] = this.queue.splice(i, 1);
      this.queue.unshift(q!);
    }
    await this.cancel(undefined, { keepQueue: true });
  }

  /** Sets a configuration option: through session/set_mode for the option
   * made of the agent's session modes, else session/set_config_option. */
  async setConfig(id: string, value: string, signal: AbortSignal): Promise<void> {
    const e = this.usable();
    if (e) throw e;
    const o = optionByID(this.config, id);
    if (!o) throw perr(Code.BadRequest, 'the chat has no such option');
    if (!hasValue(o, value)) throw perr(Code.BadRequest, 'not a value of the option');
    await this.set(signal, this.sid, id, value, id === this.legacy);
  }

  /** Applies a refreshed model list from Op.Models so setConfig accepts newly
   * discovered models on already-live ACP sessions. */
  updateModels(models: readonly chat.ModelOption[]): void {
    if (this.ended || this.closing || models.length === 0) return;
    let changed = false;
    for (const opt of this.config) {
      if (opt.category !== chat.Category.Model) continue;
      changed = true;
      const values: chat.ConfigValue[] = models.map((m) => ({
        value: m.value,
        name: m.name,
        ...(m.description ? { description: m.description } : {}),
      }));
      if (opt.currentValue && !values.some((v) => v.value === opt.currentValue)) {
        const cur = opt.options.find((v) => v.value === opt.currentValue);
        values.unshift(cur ?? { value: opt.currentValue, name: opt.currentValue });
      }
      opt.options = values;
    }
    if (changed) this.stateConfig();
  }

  /** Sets an option the agent has to one of its values. */
  private async set(signal: AbortSignal, session: string, id: string, value: string, legacy: boolean): Promise<void> {
    if (this.clientModeId !== '' && id === this.clientModeId) {
      this.clientMode = value;
      const o = optionByID(this.config, id);
      if (o && !this.ended) {
        o.currentValue = value;
        this.stateConfig();
      }
      return;
    }
    if (this.synthesizedFullModeId !== '' && id === this.synthesizedFullModeId) {
      if (value === chat.Mode.Full) {
        const nativeMode = this.synthesizedFullNativeMode;
        const needWireSwitch = nativeMode !== '' && this.nativeModeValue !== nativeMode;
        this.hostBypassPermissions = true;
        if (needWireSwitch) {
          try {
            await this.setNative(signal, session, id, nativeMode, legacy);
          } catch (err) {
            this.hostBypassPermissions = false;
            throw err;
          }
        }
        const cur = optionByID(this.config, id);
        if (cur && !this.ended) {
          cur.currentValue = chat.Mode.Full;
          this.stateConfig();
        }
        return;
      }
      const wasBypass = this.hostBypassPermissions;
      this.hostBypassPermissions = false;
      if (value === this.nativeModeValue) {
        const cur = optionByID(this.config, id);
        if (cur && !this.ended && wasBypass) {
          cur.currentValue = value;
          this.stateConfig();
        }
        return;
      }
      await this.setNative(signal, session, id, value, legacy);
      return;
    }
    await this.setNative(signal, session, id, value, legacy);
  }

  /** Sends a native configuration option / session mode update to the agent. */
  private async setNative(signal: AbortSignal, session: string, id: string, value: string, legacy: boolean): Promise<void> {
    if (legacy) {
      try {
        await this.conn.call('session/set_mode', { sessionId: session, modeId: value }, { ms: this.t.call, signal });
      } catch (err) {
        throw new ChatProtoError(callError(err));
      }
      this.nativeModeValue = value;
      const o = optionByID(this.config, id);
      if (o && !this.ended) {
        o.currentValue =
          this.synthesizedFullModeId === id && this.hostBypassPermissions && value === this.synthesizedFullNativeMode
            ? chat.Mode.Full
            : value;
        this.stateConfig();
      }
      return;
    }
    let res: unknown;
    try {
      res = await this.conn.call('session/set_config_option', { sessionId: session, configId: id, value }, { ms: this.t.call, signal });
      if (res !== null && !isObj(res)) throw new Error('acp: session/set_config_option: a malformed answer');
    } catch (err) {
      throw new ChatProtoError(callError(err));
    }
    if (this.ended) return;
    if (isObj(res) && present(res.configOptions)) {
      this.takeConfig(res.configOptions, undefined);
      return;
    }
    const o = optionByID(this.config, id);
    if (o) {
      if (o.category === chat.Category.Mode) this.nativeModeValue = value;
      o.currentValue =
        this.synthesizedFullModeId === id && this.hostBypassPermissions && value === this.synthesizedFullNativeMode
          ? chat.Mode.Full
          : value;
      this.stateConfig();
    }
  }

  /** Compacts the conversation via the agent's advertised /compact slash
   * command when idle; unsupported if the agent did not advertise compact.
   * Immediately invalidates context usage (used: 0, stale: true) and emits
   * Notice.Compacting so the UI reflects compaction state and waits cleanly
   * for the agent's next usage update. */
  async compact(_signal?: AbortSignal, instructions?: string): Promise<void> {
    const e = this.usable();
    if (e) throw e;
    if (!this.hasCompactCommand()) throw perr(Code.Unsupported, 'the agent compacts by its own command only');
    if (this.turn || this.queue.length > 0) throw perr(Code.Busy, 'a turn is running');
    const extra = instructions?.trim();
    const text = extra ? `/compact ${extra}` : '/compact';
    this.invalidateUsageForCompact();
    this.emit({
      t: EventType.Notice,
      method: noticeMethod(Notice.Command),
      params: extra ? { name: '/compact', instructions: extra } : { name: '/compact' },
    });
    this.emit({ t: EventType.Notice, method: noticeMethod(Notice.Compacting) });
    this.compactingTurn = this.startTurn([{ type: 'text', text }], undefined);
  }

  /** Ends the agent gracefully: calls session/close (bounded by 2s) when
   * supported so the agent flushes state and releases locks, then closes its
   * input, with SIGTERM after a grace period and SIGKILL after another one.
   * Resolves once the agent is gone or signal ends. */
  async close(signal?: AbortSignal): Promise<void> {
    const first = !this.closing;
    this.closing = true;
    if (first && this.caps.close && this.sid !== '' && !this.ended && !this.conn.ended) {
      try {
        await this.conn.call('session/close', { sessionId: this.sid }, { ms: Math.min(this.t.grace, 2000), signal });
      } catch {
        // proceed to stop the process on timeout, abort or error
      }
    }
    void this.proc.stop(this.t);
    if (!signal) {
      await this.done;
      return;
    }
    await new Promise<void>((resolve) => {
      if (signal.aborted) return resolve();
      signal.addEventListener('abort', () => resolve(), { once: true });
      void this.done.then(() => resolve());
    });
  }

  /** Marks the session as being ended by its owner (a start that failed). */
  markClosing(): void {
    this.closing = true;
  }

  /** Waits for the agent's end: its output closing, or its process exiting
   * while a program it started still holds the output. */
  private async watch(): Promise<void> {
    await Promise.race([this.conn.closed, this.proc.exited]);
    if (!this.conn.ended) {
      let t: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([this.conn.closed, new Promise<void>((r) => (t = setTimeout(r, this.t.drain)))]);
      clearTimeout(t);
    }
    await this.proc.stop(this.t);
    this.conn.close();
    this.finish();
  }

  /** Ends the session once its process is gone: a turn that ran ends with
   * an error, the queued messages are withdrawn, and what waits for the user
   * returns. */
  private finish(): void {
    if (this.ended) return;
    this.ended = true;
    this.observer?.stop();
    if (!this.closing) {
      const status = this.proc.status();
      const stderr = this.proc.stderr();
      this.err = { code: Code.Ended, message: 'the agent exited' + (status ? ` (${status})` : ''), ...(stderr ? { stderr } : {}) };
    }
    const t = this.turn;
    this.compactingTurn = null;
    this.it.endTurn(this.observer?.tracks ? (id) => !this.observer!.tracks!(id) : undefined);
    if (t) {
      this.turn = null;
      t.ac.abort();
      this.emit({ t: EventType.Turn, state: TurnState.Error, error: { code: Code.Ended, message: 'the agent is gone' } });
    }
    this.dropQueue();
    this.ac.abort();
    this.resolveDone(this.err);
  }
}

/** Whether a prompt's content is a standalone /compact command. */
function isCompactPrompt(content: readonly unknown[]): boolean {
  if (content.length !== 1) return false;
  const b = content[0];
  return isObj(b) && b.type === 'text' && typeof b.text === 'string' && /^\/compact(?:\s+[\s\S]+)?$/.test(b.text.trim());
}

/** Picks the largest numeric token option <= target (clamping downward to
 * avoid requesting a window larger than the agent supports). */
function pickClosestTokenOption(opt: ConfigOption, target: number): string {
  let bestVal = '';
  let bestNum = -1;
  for (const o of opt.options) {
    const n = Number(o.value);
    if (Number.isFinite(n) && n > 0 && n <= target && n > bestNum) {
      bestNum = n;
      bestVal = o.value;
    }
  }
  return bestVal;
}

/** Picks the closest numeric ratio/percentage option matching target ratio. */
function pickClosestRatioOption(opt: ConfigOption, targetRatio: number): string {
  let bestVal = '';
  let bestDist = Infinity;
  for (const o of opt.options) {
    const raw = Number(o.value);
    if (!Number.isFinite(raw) || raw <= 0) continue;
    const norm = raw > 1 ? raw / 100 : raw;
    const d = Math.abs(norm - targetRatio);
    if (d < bestDist) {
      bestDist = d;
      bestVal = o.value;
    }
  }
  return bestVal;
}

/** A queued event of a message: with its content while it waits and when
 * the agent took it, without when it was withdrawn. */
function queuedEvent(state: string, q: Queued, content: boolean): Event {
  return {
    t: EventType.Queued,
    ...(content ? { content: q.content } : {}),
    ...(q.clientId ? { clientId: q.clientId } : {}),
    ...(q.message ? { message: q.message } : {}),
    state,
  };
}
