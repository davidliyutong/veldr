// Agent Collaboration feature on the hub (P8, docs/features/47-agent-collab.md):
//   - MCP JSON-RPC 2.0 endpoint (/api/p/collab/mcp) exposing the tools (§9.3),
//     and the same for nodes relaying their agents' calls (agent op collab.mcp);
//     each agent session is bound to the authenticated caller that registered it
//   - Per-workspace toggles for Collaboration MCP and Managed Config (default OFF)
//   - Workspace scoping, permission intersection, strict (session, object, action) approvals (§9.2)
//   - The agents' messages in SQLite (16 KiB each, 500 to an agent, kept 7 days),
//     delivered into their receivers' work by priority (delivery.ts)
//   - Git-backed managed config publishing & atomic node activation (§9.4)
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { atLeast, OWNER_USER } from '#kernel/access/index.ts';
import type { AuditFields } from '#kernel/audit.ts';
import { defineFeature, type FeatureContext, type FeatureDef } from '#kernel/feature.ts';
import { ERROR_CODES } from './protocol.ts';
import { Fail, forbidden } from '#kernel/fail.ts';
import { readBody } from '#kernel/http/app.ts';
import type { Channel, ChannelHandlers } from '#kernel/channel.ts';
import type { Client, Ctx } from '#kernel/http/env.ts';
import type { Page } from '#kernel/pages.ts';
import { closeStream, type AgentStream } from '#kernel/machines/transport/session.ts';
import { Op, readLine, writeLine } from '#shared/proto/agentproto/index.ts';
import { hubDBBeside } from '#shared/store/index.ts';
import { compileHarnessPreview } from '#features/chat/protocol.ts';
import { watchConfigFolders, type ConfigWatch } from './configWatch.ts';
import { ManagedConfigRepo } from './managedConfig.ts';
import { handleMcpJsonRpc } from './mcp.ts';
import { collabProtocol, KNOWN_SESSION } from './protocol.ts';
import { CollabService, type NodeSummary } from './service.ts';
import { COLLAB_APPROVAL_TIMEOUT, COLLAB_MANAGED_CONFIG_DEFAULT, COLLAB_MCP_DEFAULT, COLLAB_WAIT_TIMEOUT, settings } from './settings.ts';
import { CollabStore } from './store.ts';
import {
  BROWSER_ACT_APPROVAL,
  BrowserDeciderKind,
  DESKTOP_PRINCIPAL,
  devicePrincipal,
  FIRST_WAVE_AGENT_KINDS,
  MESSAGE_RETENTION_MS,
  nodePrincipal,
  type BrowserCaller,
  type BrowserCdpBridge,
  type BrowserDecider,
  type BrowserExtractorBridge,
  type ChatBridge,
  type CollabPrincipal,
  type SupersedeSessionResult,
  type TerminalBridge,
  validCollabId,
} from './types.ts';

const MAX_JSON_BODY = 5 * 1024 * 1024;
const MAX_SMALL_BODY = 64 * 1024;
const MAX_TIMEOUT_MS = 2_147_483_647;

async function parseJson<S extends z.ZodType>(c: Ctx, schema: S, limit = MAX_SMALL_BODY): Promise<z.output<S>> {
  const bytes = await readBody(c.req.raw, limit);
  let raw: unknown;
  try {
    raw = JSON.parse(Buffer.from(bytes).toString('utf8'));
  } catch (e) {
    throw new Fail('bad_request', 400, `invalid JSON: ${(e as Error).message}`);
  }
  const r = schema.safeParse(raw);
  if (!r.success) {
    throw new Fail('bad_request', 400, r.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '));
  }
  return r.data;
}

/** Resolves whether a request may reach a connected Desktop browser bridge:
 * built-in desktop app (`client === 'desktop'`) or a paired remote desktop
 * hublink session (`env.deviceId` with `deviceClass === 'desktop'`). Every
 * other client remains `'remote'`. (A node-relayed agent call arrives over
 * the node's connection instead: serveNodeMcp.) */
function effectiveBrowserClient(c: Ctx): Client {
  if (c.var.client === 'desktop') return 'desktop';
  if (c.env.deviceId && c.var.deviceClass === 'desktop') return 'desktop';
  return 'remote';
}

/** Who an HTTP request comes from, as its authenticated transport names it:
 * the desktop app's built-in windows or a paired hublink device; undefined
 * for neither. */
function principalOf(c: Ctx): CollabPrincipal | undefined {
  if (c.var.client === 'desktop') return DESKTOP_PRINCIPAL;
  if (c.env.deviceId) return devicePrincipal(c.env.deviceId);
  return undefined;
}

/** Whom an HTTP request's browser call is for: the caller itself, so only
 * the desktop app's own windows reach its stdio channel (BrowserCaller). */
function browserCaller(c: Ctx): BrowserCaller {
  const origin = principalOf(c);
  return {
    client: effectiveBrowserClient(c),
    ...(origin ? { origin } : {}),
    ownerUser: callerUser(c),
    isAdmin: atLeast(c.var.hubLevel, 'admin'),
  };
}

/** Real-time collab `/ws` event kinds that carry per-user private pool data
 * and must be restricted to the owning user and hub admins. */
const USER_PRIVATE_COLLAB_EVENTS: ReadonlySet<string> = new Set([
  'message',
  'approval_created',
  'approval_resolved',
  'approvals_cancelled',
  'question_created',
  'question_resolved',
  'questions_cancelled',
  'notify',
  'session_updated',
  'session_ended',
  'session_superseded',
  'agent_state',
  'delivery',
  'opening',
  'opening_done',
  'activity',
  'browser_takeover',
  'browser_view_closed',
]);

function pageUser(p: Page): string {
  if (p.client === 'desktop') return OWNER_USER;
  return p.who.user || OWNER_USER;
}

function pageIsHubAdmin(p: Page): boolean {
  return atLeast(p.hubLevel ? p.hubLevel() : p.level, 'admin');
}

/** Whether the caller of c may decide a `browser_act` approval of a session
 * acting for origin: the user of the browser the session's calls reach,
 * which is the desktop app's own windows for its stdio channel (the
 * built-in hub's owner) and a paired desktop device of the user whose
 * desktops' channels it reaches otherwise. */
function decidesBrowserAct(c: Ctx, decider: BrowserDecider | undefined): boolean {
  if (!decider) return false;
  if (decider.kind === BrowserDeciderKind.Desktop) return c.var.client === 'desktop';
  return decider.user !== '' && Boolean(c.env.deviceId) && c.var.deviceClass === 'desktop' && c.var.who.user === decider.user;
}

function requirePrincipal(c: Ctx): CollabPrincipal {
  const principal = principalOf(c);
  if (!principal) throw new Fail('unauthenticated', 401, 'collaboration sessions need an authenticated client');
  return principal;
}

/** The authenticated hub user owning a request's collaboration resources
 * (OWNER_USER on desktop built-in windows and single-user hubs). */
function callerUser(c: Ctx): string {
  if (c.var.client === 'desktop') return OWNER_USER;
  return c.var.who?.user || OWNER_USER;
}

/** The header a node relay once named itself with: a node's identity is its
 * agent connection's, so an HTTP request claiming one is refused. */
const NODE_HEADER = 'x-collab-node';

/** How long a node relay has to send its request, and the hub to write its
 * answer. */
const NODE_REQUEST_MS = 30_000;
const NODE_REPLY_MS = 10_000;

/** Where the managed config repository is on disk (GET /config): its
 * directory, and the hub's own machine (null for none), whose files routes
 * reach it. */
export interface ConfigRepository {
  node: string | null;
  path: string;
}

/** What a node relay sends after the hub took its stream (op collab.mcp). */
interface NodeMcpRequest {
  /** The agent's session id. */
  session?: unknown;
  /** The MCP JSON-RPC 2.0 request. */
  rpc?: unknown;
}

function within<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    p,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Fail('timeout', 504, 'timed out')), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/** Answers one MCP request a node relayed for an agent it runs, over the
 * node's own agent connection: the caller is that node (nodeId, the hub's
 * machine of the connection), which may act only as the sessions bound to
 * it. The relay going away ends a wait. */
async function serveNodeMcp(
  service: CollabService,
  nodeId: string,
  conn: AgentStream,
  audit: (fields: AuditFields) => void,
): Promise<void> {
  const { stream, reader } = conn;
  const gone = new AbortController();
  try {
    await writeLine(stream, { ok: true });
    const req = await within(readLine<NodeMcpRequest>(reader), NODE_REQUEST_MS);
    if (!req || typeof req !== 'object') return;
    const sessionId = typeof req.session === 'string' ? req.session : '';
    // A tool call of an agent session this hub never registered is another
    // hub's of the node (a node serves several): the node asks the next.
    const rpc = req.rpc as { method?: unknown } | null;
    if (typeof rpc === 'object' && rpc !== null && rpc.method === 'tools/call' && sessionId && !service.store.getSession(sessionId)) {
      await within(writeLine(stream, { unknownSession: true }), NODE_REPLY_MS);
      return;
    }
    void reader.chunk().then(
      () => gone.abort(),
      () => gone.abort(),
    );
    // The agent of the session asked through its collaboration server: it
    // has it (what the pages show of the chat). An answer that acts as no
    // session (tools/list) says whether the session is this hub's, so that
    // a node of several hubs asks the session's own.
    const known = sessionId !== '' && validCollabId(sessionId) ? service.agentAsked(nodeId, sessionId) : undefined;
    const answered = await handleMcpJsonRpc(service, req.rpc, {
      sessionId,
      principal: nodePrincipal(nodeId),
      verifiedNodeId: nodeId,
      client: 'desktop',
      signal: gone.signal,
    });
    const response =
      known !== undefined && answered && rpc?.method === 'tools/list' && typeof answered.result === 'object' && answered.result !== null
        ? { ...answered, result: { ...answered.result, _meta: { [KNOWN_SESSION]: known } } }
        : answered;
    const result = response?.result as { isError?: boolean } | undefined;
    audit({
      machine: nodeId,
      ...(sessionId ? { session: sessionId } : {}),
      status: response?.error || result?.isError ? 'error' : 'ok',
    });
    await within(writeLine(stream, response), NODE_REPLY_MS);
  } catch {
    // the stream broke
  } finally {
    gone.abort();
    closeStream(stream);
  }
}

export interface CollabOptions {
  /** Overrides hub state DB path (empty uses settings path's hub DB, or in-memory). */
  dbPath?: string;
  /** Overrides Git managed config repo directory. */
  configRepoDir?: string;
  /** Fixed hub ID (tests). */
  hubId?: string;
  /** Clock in ms (tests). */
  now?: () => number;
  /** Wait poll interval in ms (tests). */
  pollIntervalMs?: number;
  /** How long an agent that runs has to ask for its collaboration
   * server's tools before it is told without it (tests). */
  mcpAttachGraceMs?: number;
  /** Bridges wired by compose.ts (or mocked in tests). */
  terminals?: TerminalBridge | (() => TerminalBridge | undefined);
  chats?: ChatBridge | (() => ChatBridge | undefined);
  browser?: BrowserExtractorBridge;
  browserCdp?: BrowserCdpBridge;
  /** Adopts a paired desktop's browser control channel (compose.ts: the
   * desktop browser bridge's adoptChannel). */
  desktopControl?: (ch: Channel, owner: { user: string; deviceId: string }) => ChannelHandlers;
  forbiddenBrowserOrigins?: readonly string[];
  /** Overrides node config activation push (tests). */
  pushConfigToNode?: NonNullable<ConstructorParameters<typeof CollabService>[0]['pushConfigToNode']>;
  /** Overrides a node's deactivation of its config version (tests). */
  deactivateOnNode?: NonNullable<ConstructorParameters<typeof CollabService>[0]['deactivateOnNode']>;
  /** Overrides node session config env fetch (tests). */
  fetchSessionConfigEnv?: NonNullable<ConstructorParameters<typeof CollabService>[0]['fetchSessionConfigEnv']>;
  /** How the hub follows the managed config's folders on disk; null: not
   * at all. By default the repository beside settings.json is followed
   * (configWatch.ts) and one configRepoDir names is not. */
  watchConfig?: ConfigWatch | null;
}

export interface CollabFeature extends FeatureDef {
  service(): CollabService | undefined;
  /** Whether an on-demand retention prune timer is currently armed (for tests). */
  hasPruneTimer(): boolean;
  /** Returns session-only managed config env vars for chat-host sessions when
   * Managed Config is enabled for (nodeId, workspaceId); empty when OFF. */
  workspaceConfigEnv(
    nodeId: string,
    workspaceId: string,
    agentKind?: string,
    sessionId?: string,
    signal?: AbortSignal,
  ): Promise<Record<string, string>>;
  /** Authoritative Managed Config state stamped onto every chat start/wake
   * for (nodeId, workspaceId) so chat-host compiles managed bundles only when enabled. */
  managedConfigState(nodeId: string, workspaceId: string): { enabled: boolean; version: string };
  /** Whether a chat made in (nodeId, workspaceId) collaborates: its agent
   * gets the collaboration MCP server (Collaboration MCP is on there). */
  chatCollaborates(nodeId: string, workspaceId: string): boolean;
  /** Registers a collaborating chat the caller of c made on its node as the
   * agent session of the chat's id: bound to the node, whose connection its
   * agent's calls come over, its chain started by the caller. */
  registerChat(c: Ctx, chat: { machine: string; workspace: string; id: string; kind: string; cwd: string }): void;
  /** Ends the agent session of a chat of nodeId that was deleted. */
  endChat(nodeId: string, chatId: string): void;
  /** Verifies that caller `c` may supersede `fromChatId` on `nodeId`
   * (existing supersession & ownerUser check before mutating chats). */
  checkSupersedeChat(c: Ctx, nodeId: string, fromChatId: string): void;
  /** Transfers collaboration identity from fromChatId to toChat on explicit
   * switch+handover (SessionSupersession). */
  supersedeChat(
    nodeId: string,
    workspaceId: string,
    fromChatId: string,
    toChat: { id: string; kind: string; cwd: string },
  ): SupersedeSessionResult | undefined;
  /** Successor chat id if chatId on nodeId was already handed over (read-only). */
  chatSupersededBy(nodeId: string, chatId: string): string | undefined;
  /** Workspace id of a collaborating chat session on nodeId, if registered. */
  chatWorkspace(nodeId: string, chatId: string): string | undefined;
}

function lazyTerminalBridge(src?: TerminalBridge | (() => TerminalBridge | undefined)): TerminalBridge | undefined {
  if (!src) return undefined;
  if (typeof src !== 'function') return src;
  const get = () => {
    const b = src();
    if (!b) throw new Fail('terminals_unavailable', 503, 'terminal bridge unavailable');
    return b;
  };
  return {
    list: (n, s) => get().list(n, s),
    readScreen: (n, t, o) => get().readScreen(n, t, o),
    sendText: (n, t, txt, s) => get().sendText(n, t, txt, s),
    sendKeys: (n, t, d, s) => get().sendKeys(n, t, d, s),
    spawn: (n, o) => get().spawn(n, o),
    close: (n, t, s) => get().close(n, t, s),
  };
}

function lazyChatBridge(src?: ChatBridge | (() => ChatBridge | undefined)): ChatBridge | undefined {
  if (!src) return undefined;
  if (typeof src !== 'function') return src;
  const get = () => {
    const b = src();
    if (!b) throw new Fail('chat_unavailable', 503, 'chat bridge unavailable');
    return b;
  };
  return {
    startAgent: (o) => get().startAgent(o),
    promptAgent: (o) => get().promptAgent(o),
    handoffAgent: (o) => (get().handoffAgent ? get().handoffAgent!(o) : Promise.resolve()),
    stopAgent: (o) => get().stopAgent(o),
    stopManagedChats: (o) => (src()?.stopManagedChats ? src()!.stopManagedChats!(o) : Promise.resolve([])),
    deleteAgent: (o) => get().deleteAgent(o),
    agentState: (nodeId, sessionId) => src()?.agentState(nodeId, sessionId),
    onStates: (fn) => src()?.onStates?.(fn) ?? (() => {}),
  };
}

export function collabFeature(opts: CollabOptions = {}): CollabFeature {
  let svc: CollabService | undefined;
  let hasPruneTimerRef = () => false;

  const def = defineFeature({
    id: 'collab',
    operation: 'collab',
    settings,
    errorCodes: ERROR_CODES,
    setup(ctx: FeatureContext) {
      const now = opts.now ?? Date.now;
      const settingsFile = ctx.settings.path;
      const dbPath = opts.dbPath ?? (settingsFile ? hubDBBeside(settingsFile, 'settings') : '');
      const configDir = opts.configRepoDir ?? (settingsFile ? join(dirname(settingsFile), 'collab-config') : '');
      const store = new CollabStore({ dbPath, hubId: opts.hubId, now: opts.now });
      const configRepo = configDir ? new ManagedConfigRepo(configDir, opts.now) : undefined;

      // On-demand retention pruning: arm one single-shot timer ONLY while at
      // least one unexpired message exists, scheduled for its expiry.
      let pruneTimer: ReturnType<typeof setTimeout> | undefined;
      let retentionActive = false;
      let earliestExpiry: number | undefined;
      let sawMessages = false;
      hasPruneTimerRef = () => pruneTimer !== undefined;

      const clearPruneTimer = () => {
        if (pruneTimer !== undefined) {
          clearTimeout(pruneTimer);
          pruneTimer = undefined;
        }
      };

      const findEarliestExpiry = (): number | undefined => {
        if (!sawMessages && (!dbPath || !existsSync(dbPath))) return undefined;
        store.pruneExpiredMessages();
        const oldest = store.oldestMessageAt();
        if (oldest === undefined) {
          sawMessages = false;
          return undefined;
        }
        sawMessages = true;
        return oldest + MESSAGE_RETENTION_MS;
      };

      const schedulePrune = () => {
        clearPruneTimer();
        if (!retentionActive || earliestExpiry === undefined) return;
        const dueAt = earliestExpiry;
        // store.pruneExpiredMessages deletes created_at < now - MESSAGE_RETENTION_MS (strict <).
        const delay = Math.min(MAX_TIMEOUT_MS, Math.max(1, dueAt - now() + 1));
        pruneTimer = setTimeout(() => {
          pruneTimer = undefined;
          if (!retentionActive) return;
          if (now() <= dueAt) {
            schedulePrune();
            return;
          }
          try {
            earliestExpiry = findEarliestExpiry();
          } catch (e) {
            ctx.logger(`collab retention: ${(e as Error).message}`);
            earliestExpiry = undefined;
          }
          schedulePrune();
        }, delay);
        pruneTimer.unref?.();
      };

      const noteMessage = (createdAt: number) => {
        sawMessages = true;
        const expiresAt = createdAt + MESSAGE_RETENTION_MS;
        if (earliestExpiry === undefined || expiresAt < earliestExpiry) {
          earliestExpiry = expiresAt;
          schedulePrune();
        }
      };

      const listNodes = (): NodeSummary[] =>
        ctx.machines.states().map((st) => ({
          id: st.id,
          label: st.label,
          status: st.status,
          local: st.kind === 'local',
          ...(st.platform ? { platform: st.platform } : {}),
        }));

      const pushConfigToNode =
        opts.pushConfigToNode ??
        (async (nodeId, bundle, signal) => {
          const m = ctx.machines.get(nodeId);
          if (!m) throw new Fail('machine_offline', 409, `node ${nodeId} not found`);
          return ctx.call(m, collabProtocol, 'activateConfig', bundle, { signal });
        });

      const deactivateOnNode =
        opts.deactivateOnNode ??
        (async (nodeId: string, signal?: AbortSignal) => {
          const m = ctx.machines.get(nodeId);
          if (!m) throw new Fail('machine_offline', 409, `node ${nodeId} not found`);
          try {
            return await ctx.call(m, collabProtocol, 'deactivateConfig', {}, { signal });
          } catch (e) {
            // A node of an earlier build has no such action.
            if (e instanceof Fail && e.code === 'bad_params')
              throw new Fail('outdated', 409, 'the node cannot deactivate a config version');
            throw e;
          }
        });

      const fetchSessionConfigEnv =
        opts.fetchSessionConfigEnv ??
        (async (nodeId, params, signal) => {
          const m = ctx.machines.get(nodeId);
          if (!m) return { env: {}, configDir: null, version: null };
          return ctx.call(m, collabProtocol, 'sessionConfigEnv', params, { signal });
        });

      const readBool = (key: string, fallback: boolean): boolean => {
        try {
          return ctx.settings.bool(key);
        } catch {
          return fallback;
        }
      };
      const readInt = (key: string, fallback: number): number => {
        try {
          return ctx.settings.number(key);
        } catch {
          return fallback;
        }
      };

      const service = new CollabService({
        store,
        configRepo,
        terminals: lazyTerminalBridge(opts.terminals),
        chats: lazyChatBridge(opts.chats),
        browser: opts.browser,
        browserCdp: opts.browserCdp,
        forbiddenBrowserOrigins: opts.forbiddenBrowserOrigins,
        listNodes,
        pushConfigToNode,
        deactivateOnNode,
        fetchSessionConfigEnv,
        isPluginEnabled: () => ctx.enabledFor('desktop') || ctx.enabledFor('remote'),
        defaultMcpEnabled: () => readBool(COLLAB_MCP_DEFAULT, false),
        defaultManagedConfigEnabled: () => readBool(COLLAB_MANAGED_CONFIG_DEFAULT, false),
        approvalTimeoutMs: () => readInt(COLLAB_APPROVAL_TIMEOUT, 60) * 1000,
        defaultWaitSeconds: () => readInt(COLLAB_WAIT_TIMEOUT, 30),
        pollIntervalMs: opts.pollIntervalMs,
        mcpAttachGraceMs: opts.mcpAttachGraceMs,
        now: opts.now,
        authorizeNode: (session, targetNodeId, operation, plugin, requiredLevel) => {
          const origin = store.sessionOrigin(session.sessionId);
          const client: Client = origin === DESKTOP_PRINCIPAL ? 'desktop' : 'remote';
          const caller = ctx.callerForUser(session.ownerUser, client, 'desktop');
          return atLeast(caller.machineLevel(targetNodeId, operation, plugin), requiredLevel);
        },
        authorizeAllNodes: (session, operation, plugin, requiredLevel) => {
          const origin = store.sessionOrigin(session.sessionId);
          const client: Client = origin === DESKTOP_PRINCIPAL ? 'desktop' : 'remote';
          const caller = ctx.callerForUser(session.ownerUser, client, 'desktop');
          return atLeast(caller.allMachinesLevel(operation, plugin), requiredLevel);
        },
        broadcast: (data, machine = '', ownerUser) => {
          if (data.kind === 'message') {
            const msg = data.message as { createdAt?: unknown } | undefined;
            noteMessage(typeof msg?.createdAt === 'number' ? msg.createdAt : now());
          }
          const kind = typeof data.kind === 'string' ? data.kind : '';
          const isPrivate = USER_PRIVATE_COLLAB_EVENTS.has(kind);
          if (!isPrivate && !ownerUser) {
            ctx.broadcast(data, machine);
            return;
          }
          ctx.pages.broadcast({ t: 'plugin', plugin: 'collab', m: machine, data }, (p) => {
            if (p.caller && !p.caller.mayHear('collab', machine)) return false;
            if (pageIsHubAdmin(p)) return true;
            return Boolean(ownerUser) && pageUser(p) === ownerUser;
          });
        },
      });
      svc = service;

      // React to settings changes: disabling plugin, default MCP, or default Managed Config takes effect immediately.
      const unsubSettings = ctx.settings.onChange((changes) => {
        for (const ch of changes) {
          if (ch.key === 'plugins.collab.enabled' && !ctx.enabledFor('desktop') && !ctx.enabledFor('remote')) {
            service.disableAll();
          } else if (ch.key === COLLAB_MCP_DEFAULT && !readBool(COLLAB_MCP_DEFAULT, false)) {
            service.handleDefaultMcpDisabled();
          } else if (ch.key === COLLAB_MANAGED_CONFIG_DEFAULT && !readBool(COLLAB_MANAGED_CONFIG_DEFAULT, false)) {
            service.handleDefaultManagedConfigDisabled();
          }
        }
      });

      const api = ctx.route('/api/p/collab', { pluginTag: 'collab', perMachinePlugin: 'collab' });
      const wsRouteMeta = ctx.meta({ machineParam: 'node', perMachinePlugin: null });
      const hubConfigMeta = ctx.meta({ perMachinePlugin: null });

      // Multi-user per-machine and per-user ownership authorization for global
      // /api/p/collab/* routes: every read filters to machines where caller
      // holds operate on collab (and non-admins see only their own pool), and
      // every mutation checks Caller.machineLevel(nodeId, 'collab', 'collab')
      // plus workspace/session ownership.
      const isAdmin = (c: Ctx): boolean => atLeast(c.var.hubLevel, 'admin');
      const mayCollabNode = (c: Ctx, nodeId: string): boolean => atLeast(ctx.caller(c).machineLevel(nodeId, 'collab', 'collab'), 'operate');
      const requireCollabNode = (c: Ctx, nodeId: string): void => {
        if (!mayCollabNode(c, nodeId)) throw forbidden();
      };
      const mayBrowserView = (c: Ctx, viewId: string): boolean => {
        const sep = viewId.indexOf('|');
        if (sep <= 0) return atLeast(ctx.caller(c).allMachinesLevel('collab', 'collab'), 'operate');
        return mayCollabNode(c, viewId.slice(0, sep));
      };
      const requireBrowserView = (c: Ctx, viewId: string): void => {
        if (!mayBrowserView(c, viewId)) throw forbidden();
      };
      const requireWorkspaceOwner = (c: Ctx, nodeId: string, workspaceId: string): void => {
        if (isAdmin(c)) return;
        const caller = callerUser(c);
        const ws = store.getWorkspace(nodeId, workspaceId);
        if (ws.ownerUser && ws.ownerUser !== caller) {
          throw new Fail('workspace_unreachable', 403, 'target workspace is unreachable');
        }
        for (const s of store.listSessions({ nodeId, workspaceId })) {
          if (s.status !== 'closed' && s.ownerUser && s.ownerUser !== caller) {
            throw new Fail('workspace_unreachable', 403, 'target workspace is unreachable');
          }
        }
      };
      const requireSessionOwner = (c: Ctx, ownerUser: string | undefined): void => {
        if (isAdmin(c)) return;
        if (!ownerUser || ownerUser !== callerUser(c)) throw forbidden();
      };
      const requireBrowserViewOwner = (c: Ctx, viewId: string): void => {
        if (isAdmin(c)) return;
        const owner = service.browserViewOwner(viewId);
        if (owner && owner !== callerUser(c)) throw forbidden();
        if (opts.browserCdp?.decider) {
          const decider = opts.browserCdp.decider(principalOf(c), callerUser(c));
          if (decider?.kind === BrowserDeciderKind.User && decider.user !== '' && decider.user !== callerUser(c)) {
            throw forbidden();
          }
        }
      };
      const maySeeWorkspace = (c: Ctx, w: { nodeId: string; ownerUser?: string }): boolean =>
        mayCollabNode(c, w.nodeId) && (isAdmin(c) || !w.ownerUser || w.ownerUser === callerUser(c));
      const maySeeSession = (c: Ctx, s: { nodeId: string; ownerUser?: string }): boolean =>
        mayCollabNode(c, s.nodeId) && (isAdmin(c) || (Boolean(s.ownerUser) && s.ownerUser === callerUser(c)));
      const maySeeSessionId = (c: Ctx, nodeId: string, sessionId: string): boolean => {
        if (!mayCollabNode(c, nodeId)) return false;
        if (isAdmin(c)) return true;
        const s = store.getSession(sessionId);
        return Boolean(s) && Boolean(s!.ownerUser) && s!.ownerUser === callerUser(c);
      };
      const maySeeOwned = (c: Ctx, nodeId: string, ownerUser: string | undefined): boolean =>
        mayCollabNode(c, nodeId) && (isAdmin(c) || (Boolean(ownerUser) && ownerUser === callerUser(c)));
      const maySeeTakeover = (c: Ctx, t: { viewId: string; ownerUser?: string }): boolean => {
        if (!mayBrowserView(c, t.viewId)) return false;
        if (isAdmin(c)) return true;
        const owner = t.ownerUser || service.browserViewOwner(t.viewId);
        return Boolean(owner) && owner === callerUser(c);
      };

      // 1. Overall snapshot (filtered to caller's authorized machines & user pool)
      api.get('/', (c) => {
        const snap = service.snapshot();
        const superseded: Record<string, string> = {};
        for (const link of store.listSuperseded()) {
          if (maySeeSessionId(c, link.nodeId, link.fromSessionId)) superseded[link.fromSessionId] = link.toSessionId;
        }
        return c.json({
          ...snap,
          workspaces: snap.workspaces.filter((w) => maySeeWorkspace(c, w)),
          sessions: snap.sessions.filter((s) => maySeeSession(c, s)),
          superseded,
          approvals: snap.approvals.filter((a) => maySeeSessionId(c, a.nodeId, a.agentSessionId)),
          questions: snap.questions.filter((q) => maySeeSessionId(c, q.nodeId, q.agentSessionId)),
          nodeActivations: snap.nodeActivations.filter((a) => mayCollabNode(c, a.nodeId)),
          openings: snap.openings.filter((o) => maySeeOwned(c, o.nodeId, o.ownerUser)),
          activity: snap.activity.filter((e) => maySeeOwned(c, e.nodeId, e.ownerUser ?? store.getSession(e.sessionId)?.ownerUser)),
          takeovers: snap.takeovers.filter((t) => maySeeTakeover(c, t)),
        });
      });

      // 2. MCP JSON-RPC 2.0 endpoint. The caller is the authenticated client
      // (principalOf), which acts only as the sessions bound to it; a node's
      // identity is never taken from a header (agents' calls a node relays
      // arrive over its agent connection: serveNodeMcp).
      api.post('/mcp', ctx.mutating('mcp'), async (c) => {
        if (c.req.header(NODE_HEADER) !== undefined) {
          throw new Fail('node_identity_refused', 403, "a node's identity is its agent connection's, not a header's");
        }
        const principal = requirePrincipal(c);
        const bytes = await readBody(c.req.raw, 512 * 1024);
        let raw: unknown;
        try {
          raw = JSON.parse(Buffer.from(bytes).toString('utf8'));
        } catch {
          return c.json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, 400);
        }
        const sessionHeader = c.req.header('x-collab-session') ?? '';
        const metaSession =
          typeof raw === 'object' &&
          raw !== null &&
          typeof (raw as { params?: { _meta?: { sessionId?: unknown } } }).params?._meta?.sessionId === 'string'
            ? ((raw as { params: { _meta: { sessionId: string } } }).params._meta.sessionId as string)
            : '';
        const targetSessionId = sessionHeader || metaSession;
        if (targetSessionId && validCollabId(targetSessionId)) {
          const sess = store.getSession(targetSessionId);
          if (sess) {
            requireCollabNode(c, sess.nodeId);
            requireSessionOwner(c, sess.ownerUser);
          }
        }
        const response = await handleMcpJsonRpc(service, raw, {
          sessionId: sessionHeader,
          principal,
          client: effectiveBrowserClient(c),
          signal: c.req.raw.signal,
        });
        if (response === null) return c.body(null, 204);
        return c.json(response);
      });

      // Agents' MCP calls a node relays, over the node's own connection.
      ctx.agentStream(Op.CollabMcp, (m, conn) => {
        void serveNodeMcp(service, m.id, conn, (fields) => ctx.audit.log(null, 'collab.mcp', fields));
      });

      // 3. Workspaces list & toggle update
      api.get('/workspaces', (c) =>
        c.json({ hubId: service.hubId(), workspaces: store.listWorkspaces().filter((w) => maySeeWorkspace(c, w)) }),
      );

      const workspaceBody = z.object({
        mcpEnabled: z.boolean().optional(),
        managedConfigEnabled: z.boolean().optional(),
      });
      api.put('/workspaces/:node/:workspace', wsRouteMeta, ctx.mutating('workspace'), async (c) => {
        const nodeId = c.req.param('node');
        const workspaceId = c.req.param('workspace');
        requireCollabNode(c, nodeId);
        requireWorkspaceOwner(c, nodeId, workspaceId);
        const b = await parseJson(c, workspaceBody);
        const result = service.setWorkspace(nodeId, workspaceId, { ...b, ownerUser: callerUser(c) });
        await service.flushManagedStops();
        c.var.audit.node = nodeId;
        c.var.audit.workspace = workspaceId;
        c.var.audit.mcp_enabled = result.workspace.mcpEnabled;
        c.var.audit.managed_config_enabled = result.workspace.managedConfigEnabled;
        return c.json(result);
      });

      // Stops collaboration in a workspace and ends what it started there
      // (the agents that agents started, the terminals they ran).
      api.post('/workspaces/:node/:workspace/stop', wsRouteMeta, ctx.mutating('workspace_stop'), async (c) => {
        const nodeId = c.req.param('node');
        const workspaceId = c.req.param('workspace');
        requireCollabNode(c, nodeId);
        requireWorkspaceOwner(c, nodeId, workspaceId);
        const result = await service.stopWorkspace(nodeId, workspaceId, c.req.raw.signal);
        c.var.audit.node = nodeId;
        c.var.audit.workspace = workspaceId;
        c.var.audit.stopped_agents = result.stoppedAgents.length;
        c.var.audit.closed_terminals = result.closedTerminals.length;
        c.var.audit.failed = result.failed.length;
        return c.json(result);
      });

      // Removes a workspace's collaboration: stopped, its sessions ended,
      // its switches forgotten.
      api.delete('/workspaces/:node/:workspace', wsRouteMeta, ctx.mutating('workspace_remove'), async (c) => {
        const nodeId = c.req.param('node');
        const workspaceId = c.req.param('workspace');
        requireCollabNode(c, nodeId);
        requireWorkspaceOwner(c, nodeId, workspaceId);
        const result = await service.removeWorkspace(nodeId, workspaceId, c.req.raw.signal);
        c.var.audit.node = nodeId;
        c.var.audit.workspace = workspaceId;
        c.var.audit.stopped_agents = result.stoppedAgents.length;
        c.var.audit.closed_terminals = result.closedTerminals.length;
        c.var.audit.ended_sessions = result.endedSessions.length;
        return c.json(result);
      });

      // 4. Sessions registry & automatic delivery (wake)
      api.get('/sessions', (c) => {
        const nodeId = c.req.query('node') || undefined;
        const workspaceId = c.req.query('workspace') || undefined;
        if (nodeId) requireCollabNode(c, nodeId);
        const sessions = service.agentViews({ nodeId, workspaceId }).filter((s) => maySeeSession(c, s));
        return c.json({ hubId: service.hubId(), sessions });
      });

      // What agents made that a page put in a tab of its workspace: the
      // others drop it (CollabOpening).
      api.post('/openings/:id/done', ctx.writable, (c) => {
        const id = c.req.param('id');
        if (!/^open_[0-9a-f]{16}$/.test(id)) throw new Fail('invalid_opening', 400, 'invalid opening id');
        const op = service.openings.get(id);
        if (op) {
          requireCollabNode(c, op.nodeId);
          requireSessionOwner(c, op.ownerUser);
        }
        return c.json({ ok: service.openings.done(id) });
      });

      const registerSessionBody = z.object({
        sessionId: z.string().min(1).max(128).optional(),
        nodeId: z.string().min(1).max(128),
        workspaceId: z.string().min(1).max(128),
        agentKind: z.enum(FIRST_WAVE_AGENT_KINDS),
        cwd: z.string().min(1).max(4096),
      });
      // The session is bound to the client that registers it.
      api.post('/sessions', ctx.mutating('session_register'), async (c) => {
        const principal = requirePrincipal(c);
        const b = await parseJson(c, registerSessionBody);
        requireCollabNode(c, b.nodeId);
        requireWorkspaceOwner(c, b.nodeId, b.workspaceId);
        const session = service.registerSession({ ...b, principal, ownerUser: callerUser(c) });
        c.var.audit.session = session.sessionId;
        c.var.audit.agent_kind = session.agentKind;
        return c.json({ session });
      });

      api.delete('/sessions/:sessionId', ctx.mutating('session_end'), (c) => {
        const sessionId = c.req.param('sessionId');
        if (!validCollabId(sessionId)) throw new Fail('invalid_session_id', 400, 'invalid sessionId');
        const existing = store.getSession(sessionId);
        if (existing) {
          requireCollabNode(c, existing.nodeId);
          requireSessionOwner(c, existing.ownerUser);
        }
        const removed = service.endSession(sessionId);
        if (!removed) throw new Fail('session_not_found', 404, 'session not found');
        c.var.audit.session = sessionId;
        return c.json({ ok: true });
      });

      const wakeBody = z.object({ enabled: z.boolean() });
      api.put('/sessions/:sessionId/wake', ctx.mutating('wake_toggle'), async (c) => {
        const sessionId = c.req.param('sessionId');
        const existing = validCollabId(sessionId) ? store.getSession(sessionId) : undefined;
        if (existing) {
          requireCollabNode(c, existing.nodeId);
          requireSessionOwner(c, existing.ownerUser);
        }
        const b = await parseJson(c, wakeBody);
        const session = service.setSessionWake(sessionId, b.enabled);
        c.var.audit.session = sessionId;
        c.var.audit.wake_enabled = session.wakeEnabled;
        return c.json({ session });
      });

      // Takes back the user's stop of an agent (resumeSession).
      api.post('/sessions/:sessionId/resume', ctx.mutating('session_resume'), (c) => {
        const sessionId = c.req.param('sessionId');
        const existing = validCollabId(sessionId) ? store.getSession(sessionId) : undefined;
        if (existing) {
          requireCollabNode(c, existing.nodeId);
          requireSessionOwner(c, existing.ownerUser);
        }
        c.var.audit.session = sessionId;
        return c.json({ session: service.resumeSession(sessionId) });
      });

      // 5. Sensitive-action confirmations (browser_automation, user/protected terminals, user-started agents, UI focus)
      api.get('/approvals', (c) => {
        const pendingOnly = c.req.query('all') !== '1';
        return c.json({
          approvals: service.approvals.list({ pendingOnly }).filter((a) => maySeeSessionId(c, a.nodeId, a.agentSessionId)),
        });
      });

      const approvalDecisionBody = z.object({ decision: z.enum(['approve', 'deny']) });
      // Who decides a browser_act approval: the user of the browser the
      // session's calls reach (BrowserCdpBridge.decider), else the desktop
      // app's own windows.
      const browserDecider = (sessionId: string): BrowserDecider | undefined => {
        const origin = store.sessionOrigin(sessionId);
        const ownerUser = store.getSession(sessionId)?.ownerUser;
        return opts.browserCdp?.decider ? opts.browserCdp.decider(origin, ownerUser) : { kind: BrowserDeciderKind.Desktop };
      };
      api.post('/approvals/:id', ctx.mutating('approval'), async (c) => {
        const id = c.req.param('id');
        const b = await parseJson(c, approvalDecisionBody);
        const pending = service.approvals.get(id);
        if (pending) {
          requireCollabNode(c, pending.nodeId);
          requireSessionOwner(c, store.getSession(pending.agentSessionId)?.ownerUser);
        }
        if (pending?.action.startsWith(BROWSER_ACT_APPROVAL) && !decidesBrowserAct(c, browserDecider(pending.agentSessionId))) {
          throw new Fail('forbidden', 403, "only the browser's own user decides its automation");
        }
        const resolved = service.approvals.resolve(id, b.decision, c.var.who.user ?? c.var.client);
        c.var.audit.approval = id;
        c.var.audit.decision = b.decision;
        c.var.audit.action = resolved.action;
        return c.json({ approval: resolved });
      });

      // 6. User questions (`ask_user`)
      api.get('/questions', (c) => {
        const pendingOnly = c.req.query('all') !== '1';
        return c.json({
          questions: service.questions.list({ pendingOnly }).filter((q) => maySeeSessionId(c, q.nodeId, q.agentSessionId)),
        });
      });

      const questionAnswerBody = z.object({
        answer: z.string().max(4096).optional(),
        cancelled: z.boolean().optional(),
      });
      api.post('/questions/:id', ctx.mutating('question'), async (c) => {
        const id = c.req.param('id');
        const b = await parseJson(c, questionAnswerBody);
        const existing = service.questions.get(id);
        if (existing) {
          requireCollabNode(c, existing.nodeId);
          requireSessionOwner(c, store.getSession(existing.agentSessionId)?.ownerUser);
        }
        const resolved = service.questions.answer(id, b);
        c.var.audit.question = id;
        c.var.audit.status = resolved.status;
        return c.json({ question: resolved });
      });

      // 7. An agent's messages: its receive queue and what it received
      // (received), and its outbox (sent), the latest first.
      // The user takes back a message still queued for its receiver.
      api.post('/messages/:id/withdraw', ctx.mutating('message_withdraw'), (c) => {
        const id = c.req.param('id');
        const existing = validCollabId(id) ? store.getMessage(id) : undefined;
        if (existing) {
          const toSess = store.getSession(existing.toSessionId);
          const fromSess = store.getSession(existing.fromSessionId);
          if (!toSess && !fromSess && !isAdmin(c)) throw forbidden();
          if (toSess) {
            requireCollabNode(c, toSess.nodeId);
            requireSessionOwner(c, toSess.ownerUser);
          }
          if (fromSess && fromSess.nodeId !== toSess?.nodeId) requireCollabNode(c, fromSess.nodeId);
          if (fromSess) requireSessionOwner(c, fromSess.ownerUser);
        }
        const message = service.withdrawMessage(id);
        c.var.audit.message = id;
        return c.json({ message });
      });

      api.get('/messages/:sessionId', (c) => {
        const sessionId = c.req.param('sessionId');
        if (!validCollabId(sessionId)) throw new Fail('invalid_session_id', 400, 'invalid sessionId');
        const existing = store.getSession(sessionId);
        if (existing) {
          requireCollabNode(c, existing.nodeId);
          requireSessionOwner(c, existing.ownerUser);
        } else if (!isAdmin(c)) {
          throw new Fail('session_not_found', 404, 'session not found');
        }
        const limitRaw = Number(c.req.query('limit') ?? '100');
        const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.floor(limitRaw) : 100;
        return c.json({ sessionId, received: store.listReceived(sessionId, { limit }), sent: store.listSent(sessionId, { limit }) });
      });

      // 8. Managed Config (Git-backed)
      // The repository's folder, which the panel shows in the system's file
      // manager or the file explorer through the files routes of the hub's
      // own machine: told to an administrator only, as those routes open the
      // hub's state directory to administrators alone.
      const repository = (c: Ctx): ConfigRepository | null => {
        if (!configRepo || !atLeast(c.var.hubLevel, 'admin')) return null;
        return { node: listNodes().find((n) => n.local)?.id ?? null, path: configRepo.dir };
      };
      api.get('/config', async (c) => {
        const releases = store.listConfigReleases();
        const activations = store.listNodeActivations().filter((a) => mayCollabNode(c, a.nodeId));
        const currentFiles = configRepo ? await configRepo.readFiles('HEAD').catch(() => []) : [];
        // The folders as they are on disk, where the user edits them.
        const working = await service.configWorking().catch(() => null);
        const readStr = (key: string): string => {
          try {
            return ctx.settings.string(key);
          } catch {
            return '';
          }
        };
        const coreConfig = {
          ...(readInt('chat.contextWindowTokens', 0) > 0 ? { contextWindowTokens: readInt('chat.contextWindowTokens', 0) } : {}),
          ...(readInt('chat.autoCompactRatio', 0) > 0 ? { autoCompactRatio: readInt('chat.autoCompactRatio', 0) } : {}),
          ...(readStr('chat.globalInstructions').trim() ? { globalInstructions: readStr('chat.globalInstructions').trim() } : {}),
        };
        const previewKinds = [...FIRST_WAVE_AGENT_KINDS, 'opencode', 'gemini'].filter((k, i, a) => a.indexOf(k) === i);
        const previewModels: Record<string, string | undefined> = {};
        for (const k of previewKinds) {
          const raw = readStr(`purpose.chat.${k}`).trim();
          const slash = raw.indexOf('/');
          const parsed = slash >= 0 ? raw.slice(slash + 1).trim() : '';
          if (parsed === '@last') {
            const last = readStr(`chat.lastModel.${k}`).trim();
            if (last) previewModels[k] = last;
          } else if (parsed) {
            previewModels[k] = parsed;
          }
        }
        const harnessReports = compileHarnessPreview(previewKinds, currentFiles, coreConfig, previewModels);
        // autoVersion: the hub follows the folders and makes a version of a
        // save itself, so a page need not.
        return c.json({
          releases,
          activations,
          files: currentFiles,
          working,
          repository: repository(c),
          autoVersion: configFollowed,
          harnessReports,
        });
      });

      // Editing the managed config as files: the repository's folders are
      // edited in place (the file explorer's editor, on the hub's own
      // machine), and a save there makes a version. Both are the
      // administrators', as the repository's folder is.
      const requireConfigAdmin = (c: Ctx): ManagedConfigRepo => {
        if (!atLeast(c.var.hubLevel, 'admin')) throw new Fail('forbidden', 403, 'the managed config is edited by administrators');
        if (!configRepo) throw new Fail('config_repo_unavailable', 503, 'managed config repository is not configured');
        return configRepo;
      };
      const saveBody = z.object({
        summary: z.string().max(200).optional(),
        confirmExecutableMcp: z.boolean().optional(),
        confirmationToken: z.string().max(128).optional(),
      });
      api.post('/config/save', hubConfigMeta, ctx.mutating('config_save'), async (c) => {
        requireConfigAdmin(c);
        const b = await parseJson(c, saveBody);
        const result = await service.saveConfig({ ...b, publisher: c.var.who.user ?? c.var.client });
        c.var.audit.result = result.status;
        if (result.status === 'confirmation_required') {
          return c.json(
            {
              error: 'executable_mcp_confirmation_required',
              confirmationToken: result.confirmationToken,
              bundleDigest: result.bundleDigest,
              executableMcp: result.executableMcp,
            },
            409,
          );
        }
        if (result.status === 'published') {
          c.var.audit.version = result.release.version;
          return c.json({ status: result.status, release: result.release, working: result.working });
        }
        if (result.status === 'invalid') c.var.audit.problems = result.working.problems.length;
        return c.json({ status: result.status, working: result.working });
      });

      const fileBody = z.object({ path: z.string().min(1).max(512) });
      api.post('/config/file', hubConfigMeta, ctx.mutating('config_file'), async (c) => {
        const repo = requireConfigAdmin(c);
        const b = await parseJson(c, fileBody);
        const made = await repo.createFile(b.path);
        c.var.audit.path = made.path;
        const working = await repo.working();
        ctx.broadcast({ kind: 'config_working', working });
        return c.json({ ...made, working });
      });

      // The folders a version is made of, made when absent, for a page
      // about to show them.
      api.post('/config/folders', hubConfigMeta, ctx.mutating('config_folders'), async (c) => {
        const repo = requireConfigAdmin(c);
        await repo.ensureFolders();
        return c.json({ ok: true });
      });

      const publishBody = z.object({
        files: z.array(z.object({ path: z.string().min(1).max(512), content: z.string().max(256 * 1024) })).max(256),
        summary: z.string().max(200).optional(),
        confirmExecutableMcp: z.boolean().optional(),
        confirmationToken: z.string().max(128).optional(),
      });
      api.post('/config/publish', hubConfigMeta, ctx.mutating('config_publish'), async (c) => {
        if (!atLeast(c.var.hubLevel, 'admin')) throw new Fail('forbidden', 403, 'the managed config is published by administrators');
        const b = await parseJson(c, publishBody, MAX_JSON_BODY);
        const result = await service.publishConfig({
          ...b,
          publisher: c.var.who.user ?? c.var.client,
        });
        if (result.status === 'confirmation_required') {
          c.var.audit.confirmation_required = true;
          return c.json(
            {
              error: 'executable_mcp_confirmation_required',
              confirmationToken: result.confirmationToken,
              bundleDigest: result.bundleDigest,
              executableMcp: result.executableMcp,
            },
            409,
          );
        }
        c.var.audit.version = result.release.version;
        c.var.audit.has_executable_mcp = result.release.hasExecutableMcp;
        return c.json({ release: result.release, files: result.files });
      });

      const activateBody = z.object({
        version: z.string().max(64).optional(),
        nodeIds: z.array(z.string().min(1).max(128)).min(1).max(64),
      });
      api.post('/config/activate', ctx.mutating('config_activate'), async (c) => {
        const b = await parseJson(c, activateBody);
        for (const nodeId of b.nodeIds) requireCollabNode(c, nodeId);
        const activations = await service.activateConfig(b, c.req.raw.signal);
        c.var.audit.nodes = b.nodeIds;
        c.var.audit.version = activations[0]?.activeVersion ?? '';
        return c.json({ activations });
      });

      // Takes a version off the list: the newest (the repository's HEAD)
      // and any a machine runs or keeps stay. Its commit and tag stay in
      // the repository, the record of what ran where.
      api.delete('/config/releases/:version', hubConfigMeta, ctx.mutating('config_release_remove'), async (c) => {
        if (!atLeast(c.var.hubLevel, 'admin')) throw new Fail('forbidden', 403, 'the managed config is edited by administrators');
        const version = c.req.param('version');
        if (!version || version.length > 64) throw new Fail('bad_request', 400, 'version: a version of the managed config');
        c.var.audit.version = version;
        const releases = store.listConfigReleases();
        const release = releases.find((r) => r.version === version);
        if (!release) throw new Fail('not_found', 404, 'no such version');
        const head = configRepo ? (await configRepo.getBundle('HEAD').catch(() => null))?.commitSha : undefined;
        // The newest: the repository's HEAD, else the latest listed.
        if (head ? release.commitSha === head : release === releases[0])
          throw new Fail('release_in_use', 409, 'the newest version stays listed');
        const used = store.listNodeActivations().filter((a) => a.activeVersion === version || a.retainedVersions.includes(version));
        if (used.length) {
          c.var.audit.nodes = used.map((a) => a.nodeId);
          throw new Fail('release_in_use', 409, 'a machine runs or keeps the version');
        }
        const removed = store.deleteConfigRelease(version);
        if (removed) ctx.broadcast({ kind: 'config_release_removed', version });
        return c.json({ removed });
      });

      // Stops nodes injecting their active version.
      const deactivateBody = z.object({ nodeIds: z.array(z.string().min(1).max(128)).min(1).max(64) });
      api.post('/config/deactivate', ctx.mutating('config_deactivate'), async (c) => {
        const b = await parseJson(c, deactivateBody);
        for (const nodeId of b.nodeIds) requireCollabNode(c, nodeId);
        const activations = await service.deactivateConfig(b, c.req.raw.signal);
        c.var.audit.nodes = b.nodeIds;
        return c.json({ activations });
      });

      // 9. P9 Browser CDP Takeover & Re-authorization
      api.get('/browser/:viewId/status', async (c) => {
        const viewId = c.req.param('viewId');
        requireBrowserView(c, viewId);
        requireBrowserViewOwner(c, viewId);
        const status = await service.getBrowserTakeoverStatus(viewId, browserCaller(c), c.req.raw.signal);
        return c.json(status);
      });

      api.post('/browser/:viewId/takeover', ctx.mutating('browser_takeover'), async (c) => {
        const viewId = c.req.param('viewId');
        requireBrowserView(c, viewId);
        requireBrowserViewOwner(c, viewId);
        const status = await service.takeOverBrowserView(viewId, browserCaller(c), c.req.raw.signal);
        c.var.audit.view = viewId;
        c.var.audit.taken_over = status.takenOver;
        return c.json(status);
      });

      api.post('/browser/:viewId/reauthorize', ctx.mutating('browser_reauthorize'), async (c) => {
        const viewId = c.req.param('viewId');
        requireBrowserView(c, viewId);
        requireBrowserViewOwner(c, viewId);
        const status = await service.reauthorizeBrowserView(viewId, browserCaller(c), c.req.raw.signal);
        c.var.audit.view = viewId;
        c.var.audit.taken_over = status.takenOver;
        return c.json(status);
      });

      // 10. A paired desktop app's browser control channel over its hublink
      // session (docs/features/48): the agents' browser calls reach the
      // browser views of this hub's windows in that app.
      api.get('/desktop', ctx.meta({ kind: 'ws' }), ctx.writable, (c) => {
        if (!c.env.upgrade) throw new Fail('upgrade_required', 426);
        const deviceId = c.env.deviceId;
        if (!deviceId || c.var.deviceClass !== 'desktop') {
          throw new Fail('forbidden', 403, 'only a paired desktop app attaches its browser');
        }
        const adopt = opts.desktopControl;
        if (!adopt) throw new Fail('unavailable', 503, 'desktop browser control is unavailable');
        ctx.audit.log(c.var.who, 'collab.desktop_attach', { device: deviceId });
        return c.env.upgrade((ch) => adopt(ch, { user: c.var.who.user ?? '', deviceId }));
      });

      // A save of a file of the managed config's folders makes a version,
      // whether or not a page shows the panel: the hub follows the folders
      // while the feature is on. Where the platform refuses to follow them,
      // a page makes the version as its panel's tab opens (autoVersion
      // false).
      let configFollowed = false;
      // The repository beside settings.json is followed; one named by the
      // options (tests) only as they say (watchConfig).
      const watchConfig = opts.watchConfig !== undefined ? opts.watchConfig : opts.configRepoDir === undefined ? watchConfigFolders : null;
      if (configRepo && watchConfig) {
        ctx.service(
          'config-watch',
          async (signal) => {
            let stop: (() => void) | undefined;
            try {
              stop = watchConfig(configRepo.dir, () => {
                void service.configChanged().catch((e: unknown) => ctx.logger(`collab config: no version made: ${(e as Error).message}`));
              });
              configFollowed = true;
            } catch (e) {
              ctx.logger(`collab config: its folders are not followed: ${(e as Error).message}`);
            }
            await new Promise<void>((r) => (signal.aborted ? r() : signal.addEventListener('abort', () => r(), { once: true })));
            configFollowed = false;
            stop?.();
          },
          { whileEnabled: true },
        );
      }

      // Background retention pruning (on-demand single-shot timer only while
      // unexpired messages exist) & graceful shutdown.
      ctx.service('retention', async (signal) => {
        retentionActive = true;
        try {
          const diskEarliest = findEarliestExpiry();
          if (diskEarliest !== undefined && (earliestExpiry === undefined || diskEarliest < earliestExpiry)) {
            earliestExpiry = diskEarliest;
          }
          schedulePrune();
        } catch (e) {
          ctx.logger(`collab retention: ${(e as Error).message}`);
        }
        await new Promise<void>((r) => (signal.aborted ? r() : signal.addEventListener('abort', () => r(), { once: true })));
        retentionActive = false;
        clearPruneTimer();
        unsubSettings();
        service.disableAll();
        service.dispose();
        store.close();
      });

      ctx.onForget((nodeId) => service.forgetNode(nodeId));
    },
  });

  return Object.assign(def, {
    service: () => svc,
    hasPruneTimer: () => hasPruneTimerRef(),
    workspaceConfigEnv: (nodeId: string, workspaceId: string, agentKind = 'claude', sessionId?: string, signal?: AbortSignal) =>
      svc ? svc.resolveSessionConfigEnv(nodeId, workspaceId, agentKind, sessionId, signal) : Promise.resolve({}),
    managedConfigState: (nodeId: string, workspaceId: string) =>
      svc ? svc.managedConfigState(nodeId, workspaceId) : { enabled: false, version: '' },
    chatCollaborates: (nodeId: string, workspaceId: string) => (svc ? svc.isWorkspaceMcpEnabled(nodeId, workspaceId) : false),
    registerChat: (c: Ctx, chat: { machine: string; workspace: string; id: string; kind: string; cwd: string }) => {
      if (!svc) throw new Fail('unavailable', 503, 'collaboration is not set up');
      const caller = callerUser(c);
      if (c.var.level !== undefined && !atLeast(c.var.hubLevel, 'admin')) {
        const ws = svc.store.getWorkspace(chat.machine, chat.workspace);
        if (ws.ownerUser && ws.ownerUser !== caller) {
          throw new Fail('workspace_unreachable', 403, 'target workspace is unreachable');
        }
        for (const s of svc.store.listSessions({ nodeId: chat.machine, workspaceId: chat.workspace })) {
          if (s.status !== 'closed' && s.ownerUser && s.ownerUser !== caller) {
            throw new Fail('workspace_unreachable', 403, 'target workspace is unreachable');
          }
        }
      }
      svc.registerSession({
        sessionId: chat.id,
        principal: nodePrincipal(chat.machine),
        origin: principalOf(c) ?? '',
        ownerUser: caller,
        nodeId: chat.machine,
        workspaceId: chat.workspace,
        agentKind: chat.kind,
        cwd: chat.cwd,
      });
    },
    endChat: (nodeId: string, chatId: string) => {
      if (!svc || !validCollabId(chatId)) return;
      const s = svc.store.getSession(chatId);
      if (s && s.nodeId === nodeId && svc.store.sessionPrincipal(chatId) === nodePrincipal(nodeId)) svc.endSession(chatId);
    },
    checkSupersedeChat: (c: Ctx, nodeId: string, fromChatId: string) => {
      if (!svc || !validCollabId(fromChatId)) return;
      const from = svc.store.getSession(fromChatId);
      if (!from || from.nodeId !== nodeId) return;
      if (from.supersededBy) {
        throw new Fail('already_superseded', 409, `chat ${fromChatId} was already handed over to ${from.supersededBy}`);
      }
      if (from.ownerUser !== callerUser(c)) {
        throw new Fail('workspace_unreachable', 403, 'cannot supersede a session owned by another user');
      }
    },
    supersedeChat: (nodeId: string, _workspaceId: string, fromChatId: string, toChat: { id: string; kind: string; cwd: string }) => {
      if (!svc || !validCollabId(fromChatId) || !validCollabId(toChat.id)) return undefined;
      const from = svc.store.getSession(fromChatId);
      const to = svc.store.getSession(toChat.id);
      if (!from || from.nodeId !== nodeId || !to || to.nodeId !== nodeId) return undefined;
      return svc.supersedeSession({ fromSessionId: fromChatId, toSessionId: toChat.id, reason: 'switch_agent' });
    },
    chatSupersededBy: (nodeId: string, chatId: string) => {
      if (!svc || !validCollabId(chatId)) return undefined;
      const s = svc.store.getSession(chatId);
      return s && s.nodeId === nodeId ? s.supersededBy : undefined;
    },
    chatWorkspace: (nodeId: string, chatId: string) => {
      if (!svc || !validCollabId(chatId)) return undefined;
      const s = svc.store.getSession(chatId);
      return s && s.nodeId === nodeId ? s.workspaceId : undefined;
    },
  });
}
