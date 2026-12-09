// Host-level composition bridges connecting collabFeature to terminalsFeature,
// chatFeature, and the Desktop browser extractor / CDP automation channel
// (stdio local OR remote hublink) without features importing each other directly.
import { randomBytes } from 'node:crypto';
import { Fail } from '#kernel/fail.ts';
import { HIDDEN_LABEL, hidden } from '#shared/proto/agentproto/index.ts';
import * as chat from '#shared/proto/chatproto/index.ts';
import type { ChatFeature } from '#features/chat/hub.ts';
import type { TerminalsFeature } from '#features/terminals/hub.ts';
import type { Conn } from '#shared/proto/hc/index.ts';
import { sanitizeBrowserCdpResult, sanitizeBrowserReadResult, sanitizeBrowserUrl } from '#features/collab/browser.ts';
import {
  BrowserDeciderKind,
  DESKTOP_PRINCIPAL,
  type BrowserCaller,
  type BrowserCdpActionResult,
  type BrowserCdpBridge,
  type BrowserDecider,
  type BrowserExtractorBridge,
  type BrowserReadResult,
  type BrowserTakeoverEvent,
  type BrowserTakeoverStatus,
  type BrowserViewInfo,
  type ChatBridge,
  type CollabPrincipal,
  type TerminalBridge,
  type TerminalInfo,
} from '#features/collab/types.ts';
import type { Channel, ChannelHandlers } from '#kernel/channel.ts';
import {
  desktopControlOverChannel,
  type DesktopControlChannel,
  type DesktopRpcEvent,
  type DesktopRpcResponse,
} from '#hosts/desktop/bridge.ts';

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isHiddenTermRecord(rec: unknown): boolean {
  if (!isObject(rec)) return false;
  const name = typeof rec.name === 'string' ? rec.name : '';
  const labels = isObject(rec.labels) ? rec.labels : {};
  const labelVal = labels[HIDDEN_LABEL];
  return hidden(name, typeof labelVal === 'string' ? labelVal : '');
}

/** The workspace of each terminal the machine's layout (the pages' document
 * `layout`, docs/features/22-terminal-protocol.md) has in a tab, by address;
 * none when the core cannot be asked. */
async function placedTerminals(conn: Conn | null | undefined, signal?: AbortSignal): Promise<Map<string, string>> {
  const placed = new Map<string, string>();
  if (!conn) return placed;
  let doc: unknown;
  try {
    doc = await conn.call<unknown>('doc.get', { name: 'layout' }, { signal });
  } catch {
    return placed;
  }
  const value = isObject(doc) ? doc.value : undefined;
  const workspaces = isObject(value) && Array.isArray(value.workspaces) ? value.workspaces : [];
  const walk = (node: unknown, ws: string, depth: number): void => {
    if (!isObject(node) || depth > 64) return;
    if (typeof node.terminal === 'string' && node.terminal) placed.set(node.terminal, ws);
    if (Array.isArray(node.children)) for (const c of node.children) walk(c, ws, depth + 1);
  };
  for (const ws of workspaces) {
    if (!isObject(ws) || typeof ws.id !== 'string' || !Array.isArray(ws.tabs)) continue;
    for (const tab of ws.tabs) if (isObject(tab)) walk(tab.root, ws.id, 0);
  }
  return placed;
}

/** Connects collab's terminal tools to terminalsFeature.
 * Always skips hidden terminals (chat-host) and ALWAYS passes `lines: 0`
 * to herdr-core's `terminal.read` so background reads never scroll programs. */
export function buildCollabTerminalBridge(terminals: TerminalsFeature): TerminalBridge {
  return {
    async list(nodeId, signal) {
      const b = terminals.existing(nodeId);
      if (!b) return [];
      const placed = await placedTerminals(b.connection(), signal);
      const out: TerminalInfo[] = [];
      for (const addr of b.live()) {
        if (b.isHidden(addr)) continue;
        const rec = b.record(addr);
        if (!rec || isHiddenTermRecord(rec)) continue;
        const labels = isObject(rec.labels) ? rec.labels : {};
        out.push({
          terminalId: addr,
          nodeId,
          // Where the user sees it; a terminal run_in_pane ran that no
          // page placed yet by its label.
          workspaceId: placed.get(addr) ?? (typeof labels.workspace === 'string' ? labels.workspace : undefined),
          title: typeof rec.title === 'string' ? rec.title : typeof rec.name === 'string' ? rec.name : addr,
          state: typeof rec.state === 'string' ? rec.state : 'live',
          cwd: typeof rec.cwd === 'string' ? rec.cwd : undefined,
          cols: typeof rec.cols === 'number' ? rec.cols : undefined,
          rows: typeof rec.rows === 'number' ? rec.rows : undefined,
          protected: labels.protected === '1' || labels.protected === 'true',
        });
      }
      return out;
    },

    async readScreen(nodeId, terminalId, opts) {
      const b = terminals.existing(nodeId);
      const conn = b?.connection();
      if (!b || !conn) throw new Fail('terminals_unavailable', 503, 'terminal core is not connected');
      const local = b.localTarget(terminalId);
      if (local === null || b.isHidden(local)) throw new Fail('not_found', 404, 'terminal not found');
      const rec = await conn.call<unknown>('terminal.get', { terminal: local }, { signal: opts.signal });
      if (!isObject(rec) || typeof rec.address !== 'string' || isHiddenTermRecord(rec) || b.isHidden(rec.address)) {
        throw new Fail('not_found', 404, 'terminal not found');
      }
      // Explicitly enforce lines: 0 per AGENTS.md & PLAN.md §9.3.
      const res = await conn.call<{ text?: string }>('terminal.read', { terminal: rec.address, lines: 0 }, { signal: opts.signal });
      return { text: typeof res?.text === 'string' ? res.text : '' };
    },

    async sendText(nodeId, terminalId, text, signal) {
      const sh = terminals.shells(nodeId);
      if (!sh) throw new Fail('terminals_unavailable', 503, 'terminal core is not connected');
      await sh.send(terminalId, text, signal);
    },

    async sendKeys(nodeId, terminalId, data, signal) {
      const sh = terminals.shells(nodeId);
      if (!sh) throw new Fail('terminals_unavailable', 503, 'terminal core is not connected');
      await sh.send(terminalId, data, signal);
    },

    async spawn(nodeId, opts) {
      const b = terminals.existing(nodeId);
      const conn = b?.connection();
      if (!b || !conn) throw new Fail('terminals_unavailable', 503, 'terminal core is not connected');
      const labels: Record<string, string> = { workspace: opts.workspaceId };
      // The pane's name, as the user names one (its tab's title).
      if (opts.label) labels.name = opts.label;
      const res = await conn.call<Record<string, unknown>>(
        'terminal.run',
        {
          ...(opts.command ? { argv: ['/bin/sh', '-c', opts.command] } : {}),
          ...(opts.cwd ? { cwd: opts.cwd } : {}),
          keep: true,
          labels,
        },
        { signal: opts.signal },
      );
      const id =
        typeof res?.address === 'string'
          ? res.address
          : isObject(res?.terminal) && typeof res.terminal.address === 'string'
            ? res.terminal.address
            : '';
      if (!id) throw new Fail('spawn_failed', 502, 'terminal core returned no terminal address');
      return { terminalId: id };
    },

    async close(nodeId, terminalId, signal) {
      const b = terminals.existing(nodeId);
      const conn = b?.connection();
      if (!b || !conn) throw new Fail('terminals_unavailable', 503, 'terminal core is not connected');
      const local = b.localTarget(terminalId);
      if (local === null || b.isHidden(local)) throw new Fail('not_found', 404, 'terminal not found');
      const rec = await conn.call<unknown>('terminal.get', { terminal: local }, { signal });
      if (!isObject(rec) || typeof rec.address !== 'string' || isHiddenTermRecord(rec) || b.isHidden(rec.address)) {
        throw new Fail('not_found', 404, 'terminal not found');
      }
      await conn.call('terminal.kill', { terminal: rec.address }, { signal });
    },
  };
}

/** How long a chat host has to make (or close, or delete) a chat, the
 * host's start and configuration included: as long as a page's POST /new
 * has (the chat routes' Timing.shortMs). */
const CHAT_REQUEST_MS = 45_000;
/** How long a chat has to ack a prompt the call does not wait the turn of:
 * longer than a chat host takes to start the agent (60 s) and to have it
 * take the prompt (30 s), so that a prompt is not told undelivered while
 * the chat still takes it. */
const PROMPT_ACK_MS = 120_000;
/** How long a machine has to get Anthropic's Agent SDK for a Claude Code
 * chat, as the chat routes give it. */
const SDK_MS = 10 * 60_000;

const within = (ms: number, signal?: AbortSignal) =>
  signal ? AbortSignal.any([signal, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms);

/** Connects collab's start_agent / wake / handoff tools to chatFeature. */
export function buildCollabChatBridge(chatFeat: ChatFeature): ChatBridge {
  const board = () => {
    const b = chatFeat.switchboard();
    if (!b) throw new Fail('chat_unavailable', 503, 'chat switchboard unavailable');
    return b;
  };
  return {
    async startAgent(opts) {
      // A Claude Code chat runs on Anthropic's Agent SDK, which the machine
      // gets first, as for a chat the user starts.
      await board().ensureSdk(opts.nodeId, opts.agentKind, within(SDK_MS, opts.signal), { retry: true });
      const res = await board().request(
        opts.nodeId,
        { op: chat.Op.New, kind: opts.agentKind, cwd: opts.cwd, collab: true, ...(opts.title ? { title: opts.title } : {}) },
        { start: true, agent: true, signal: within(CHAT_REQUEST_MS, opts.signal) },
      );
      const created = isObject(res.chat) && typeof res.chat.id === 'string' ? res.chat.id : '';
      if (!created) throw new Fail('start_agent_failed', 502, 'chat host returned no chat id');
      return { sessionId: created };
    },

    async promptAgent(opts) {
      // A wait for the agent to take it, or for the turn's end, lasts as
      // long as that: the caller's signal ends it (a delivery cancelled); an
      // ack has a time limit.
      const until = opts.until ?? 'acked';
      const signal = until !== 'acked' ? (opts.signal ?? new AbortController().signal) : within(PROMPT_ACK_MS, opts.signal);
      await board().prompt(opts.nodeId, opts.sessionId, {
        text: opts.text,
        clientId: opts.clientId,
        ...(opts.delivery ? { delivery: opts.delivery } : {}),
        until,
        ...(opts.onTaken ? { onTaken: opts.onTaken } : {}),
        signal,
      });
    },

    async stopAgent(opts) {
      await board().request(
        opts.nodeId,
        { op: chat.Op.Close, chat: opts.sessionId },
        { start: true, agent: false, signal: within(CHAT_REQUEST_MS, opts.signal) },
      );
    },

    async deleteAgent(opts) {
      await board().request(
        opts.nodeId,
        { op: chat.Op.Delete, chat: opts.sessionId },
        { start: true, agent: false, signal: within(CHAT_REQUEST_MS, opts.signal) },
      );
    },

    onStates(fn) {
      return chatFeat.onStates((m, states, o) =>
        fn(
          m,
          states.map((s) => ({
            id: s.id,
            state: s.state,
            ...(s.title ? { title: s.title } : {}),
            ...(s.archived ? { archived: true } : {}),
          })),
          o,
        ),
      );
    },

    agentState(nodeId, sessionId) {
      const known = chatFeat.switchboard()?.watch.snapshot().machines[nodeId];
      if (!known) return undefined;
      const st = known.states.find((s) => s.id === sessionId);
      if (!st || st.state === chat.State.Deleted) return { state: 'gone' };
      return { state: st.state, ...(st.title ? { title: st.title } : {}), ...(st.archived ? { archived: true } : {}) };
    },
  };
}

const DEFAULT_DESKTOP_RPC_TIMEOUT_MS = 35_000;

/** Whose a paired desktop's control channel is: its hublink device and that device's user. */
export interface DesktopControlOwner {
  readonly user: string;
  readonly deviceId: string;
}

export interface DesktopBrowserBridgeController extends BrowserExtractorBridge, BrowserCdpBridge {
  /** Attaches a Desktop control channel (the built-in app's stdio one, or a
   * paired desktop's over hublink, with its owner). Calls go to the one
   * `active` picks for their origin. Returns a detach callback. */
  attachTransport(channel: DesktopControlChannel, owner?: DesktopControlOwner): () => void;
  /** Adopts a paired desktop's browser control channel (`GET
   * /api/p/collab/desktop` over its hublink session) as owner's
   * (desktopControlOverChannel's messages). A device's new channel
   * replaces its earlier one. */
  adoptChannel(ch: Channel, owner: DesktopControlOwner): ChannelHandlers;
  /** Detaches every Desktop control channel, failing in-flight calls as `unavailable`. */
  detachTransport(): void;
  /** Whether a Desktop transport serves the desktop windows' calls. */
  isConnected(): boolean;
  /** The transport kind ('stdio' | 'hublink') serving the desktop windows'
   * calls, or null when none does. */
  transportKind(): 'stdio' | 'hublink' | null;
}

interface PendingRpc {
  resolve: (res: DesktopRpcResponse) => void;
  timer: ReturnType<typeof setTimeout>;
  cleanupSignal?: () => void;
  /** The channel the call went out on: only its answer settles it. */
  channel: DesktopControlChannel;
}

interface AttachedChannel {
  readonly channel: DesktopControlChannel;
  readonly owner?: DesktopControlOwner;
  readonly unsubs: Array<() => void>;
  /** Ends the transport under it (an adopted channel). */
  readonly close?: () => void;
}

/** Connects collabFeature's P8 `read_browser`/`list_browser` and P9 CDP
 * `browser_act` / takeover controls to the Desktop app over either the built-in
 * stdio control channel or a remote hublink RPC transport (P5c). */
export function buildCollabDesktopBrowserBridge(
  initialChannel?: DesktopControlChannel,
  opts: { rpcTimeoutMs?: number } = {},
): DesktopBrowserBridgeController {
  const rpcTimeoutMs = Math.max(100, opts.rpcTimeoutMs ?? DEFAULT_DESKTOP_RPC_TIMEOUT_MS);
  const pending = new Map<string, PendingRpc>();
  const takeoverListeners = new Set<(ev: BrowserTakeoverEvent) => void>();

  // In the order attached.
  const attached: AttachedChannel[] = [];

  /** Where a browser call acting for origin goes. The built-in desktop
   * app's own channel (stdio), its owner's browser, serves only the app's
   * own windows (DESKTOP_PRINCIPAL) and the agents they started: a paired
   * device or a node-relayed agent another started never reaches it. Every
   * other call goes to the paired desktop attached last over hublink, as
   * long as every one attached is the same user's. With several users'
   * desktops attached, none: a call never goes to one user's browser by
   * guess (agent sessions carry no user to choose by). */
  const activeAttached = (origin: CollabPrincipal | undefined): AttachedChannel | undefined => {
    const live = attached.filter((a) => a.channel.connected);
    if (origin === DESKTOP_PRINCIPAL) {
      const stdio = live.find((a) => a.channel.transportKind === 'stdio');
      if (stdio) return stdio;
    }
    const paired = live.filter((a) => a.channel.transportKind !== 'stdio');
    if (new Set(paired.map((a) => a.owner?.user ?? '')).size !== 1) return undefined;
    return paired[paired.length - 1];
  };
  const active = (origin: CollabPrincipal | undefined): DesktopControlChannel | undefined => activeAttached(origin)?.channel;

  /** Who decides the browser_act approvals of calls acting for origin: the
   * desktop app's own windows for its stdio channel, the user of the paired
   * desktops' channel otherwise (none for a channel attached without an
   * owner); undefined while the calls reach no channel. */
  const decider = (origin: CollabPrincipal | undefined): BrowserDecider | undefined => {
    const a = activeAttached(origin);
    if (!a) return undefined;
    if (a.channel.transportKind === 'stdio') return { kind: BrowserDeciderKind.Desktop };
    return { kind: BrowserDeciderKind.User, user: a.owner?.user ?? '' };
  };

  /** Fails the calls sent on channel. */
  const failPending = (channel: DesktopControlChannel, code: string, message: string) => {
    for (const [id, entry] of [...pending.entries()]) {
      if (entry.channel !== channel) continue;
      pending.delete(id);
      clearTimeout(entry.timer);
      entry.cleanupSignal?.();
      entry.resolve({ id, ok: false, error: { code, message } });
    }
  };

  const handleEvent = (ev: DesktopRpcEvent) => {
    if (!ev || ev.event !== 'browser.takeover' || !isObject(ev.data)) return;
    const kind = ev.data.kind;
    const viewId = typeof ev.data.viewId === 'string' ? ev.data.viewId : '';
    if (!viewId || (kind !== 'user_takeover' && kind !== 'takeover_cleared' && kind !== 'view_closed')) return;
    const reason =
      ev.data.reason === 'user_input' ||
      ev.data.reason === 'explicit' ||
      ev.data.reason === 'devtools' ||
      ev.data.reason === 'reauthorized' ||
      ev.data.reason === 'destroyed'
        ? ev.data.reason
        : undefined;
    const at = typeof ev.data.at === 'number' && Number.isFinite(ev.data.at) ? ev.data.at : Date.now();
    const parsed: BrowserTakeoverEvent = { kind, viewId, ...(reason ? { reason } : {}), at };
    for (const fn of [...takeoverListeners]) {
      try {
        fn(parsed);
      } catch {
        // ignore listener error
      }
    }
  };

  const detachOne = (a: AttachedChannel) => {
    const i = attached.indexOf(a);
    if (i < 0) return;
    attached.splice(i, 1);
    for (const u of a.unsubs.splice(0)) {
      try {
        u();
      } catch {
        // ignore
      }
    }
    failPending(a.channel, 'unavailable', 'desktop browser bridge disconnected');
  };

  const detachTransport = () => {
    for (const a of [...attached]) detachOne(a);
  };

  const attachTransport = (channel: DesktopControlChannel, owner?: DesktopControlOwner, close?: () => void): (() => void) => {
    const a: AttachedChannel = { channel, owner, unsubs: [], close };
    attached.push(a);
    a.unsubs.push(
      channel.onRpcResponse((res) => {
        if (!res || typeof res.id !== 'string') return;
        const entry = pending.get(res.id);
        if (!entry || entry.channel !== channel) return;
        pending.delete(res.id);
        clearTimeout(entry.timer);
        entry.cleanupSignal?.();
        entry.resolve(res);
      }),
      channel.onEvent(handleEvent),
      channel.onDisconnect(() => detachOne(a)),
    );
    return () => detachOne(a);
  };

  const adoptChannel = (ch: Channel, owner: DesktopControlOwner): ChannelHandlers => {
    // One channel per device: a new one (a new session's) replaces the old.
    for (const a of [...attached]) {
      if (a.owner?.deviceId === owner.deviceId) {
        detachOne(a);
        a.close?.();
      }
    }
    const { control, handlers } = desktopControlOverChannel(ch);
    attachTransport(control, owner, () => {
      handlers.close?.(1000, 'replaced');
      ch.close(1000, 'replaced');
    });
    return handlers;
  };

  if (initialChannel) attachTransport(initialChannel);

  const sendRpc = (
    origin: CollabPrincipal | undefined,
    method: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<DesktopRpcResponse> => {
    const ch = active(origin);
    if (!ch) {
      return Promise.resolve({
        id: '',
        ok: false,
        error: { code: 'unavailable', message: 'desktop browser bridge is offline' },
      });
    }
    const id = `drpc_${randomBytes(10).toString('hex')}`;
    return new Promise<DesktopRpcResponse>((resolve) => {
      if (signal?.aborted) {
        const reason = signal.reason;
        const isTakeover = reason instanceof Fail && reason.code === 'user_takeover';
        resolve({
          id,
          ok: false,
          error: {
            code: isTakeover ? 'user_takeover' : 'unavailable',
            message: isTakeover ? 'user took control of browser view' : 'request aborted',
          },
        });
        return;
      }

      const timer = setTimeout(() => {
        const entry = pending.get(id);
        if (!entry) return;
        pending.delete(id);
        entry.cleanupSignal?.();
        try {
          if (ch.connected) {
            ch.sendRpc({ id: `cancel_${id}`, method: 'browser.cancel', params: { requestId: id } });
          }
        } catch {
          // ignore cancel failure
        }
        resolve({ id, ok: false, error: { code: 'timeout', message: `desktop RPC '${method}' timed out` } });
      }, rpcTimeoutMs);
      timer.unref?.();

      let cleanupSignal: (() => void) | undefined;
      if (signal) {
        const onAbort = () => {
          const entry = pending.get(id);
          if (!entry) return;
          pending.delete(id);
          clearTimeout(entry.timer);
          try {
            if (ch.connected) {
              ch.sendRpc({ id: `cancel_${id}`, method: 'browser.cancel', params: { requestId: id } });
            }
          } catch {
            // ignore
          }
          const reason = signal.reason;
          const isTakeover = reason instanceof Fail && reason.code === 'user_takeover';
          resolve({
            id,
            ok: false,
            error: {
              code: isTakeover ? 'user_takeover' : 'unavailable',
              message: isTakeover ? 'user took control of browser view' : 'request aborted',
            },
          });
        };
        signal.addEventListener('abort', onAbort, { once: true });
        cleanupSignal = () => signal.removeEventListener('abort', onAbort);
      }

      pending.set(id, { resolve, timer, cleanupSignal, channel: ch });
      try {
        ch.sendRpc({ id, method, params });
      } catch (e) {
        const entry = pending.get(id);
        if (entry) {
          pending.delete(id);
          clearTimeout(entry.timer);
          entry.cleanupSignal?.();
        }
        resolve({
          id,
          ok: false,
          error: { code: 'unavailable', message: e instanceof Error ? e.message : 'failed to send desktop RPC' },
        });
      }
    });
  };

  const isPlainWebUi = (ctx: BrowserCaller): boolean => ctx.client === 'remote' && !ctx.viaNode;

  return {
    attachTransport: (channel, owner) => attachTransport(channel, owner),
    adoptChannel,
    detachTransport,
    isConnected: () => Boolean(active(DESKTOP_PRINCIPAL)),
    transportKind: () => active(DESKTOP_PRINCIPAL)?.transportKind ?? null,
    decider,

    async listViews(ctx) {
      if (isPlainWebUi(ctx)) {
        return { status: 'unsupported', code: 'unsupported', views: [] };
      }
      if (!active(ctx.origin)) {
        return { status: 'unavailable', code: 'unavailable', views: [] };
      }
      const res = await sendRpc(ctx.origin, 'browser.list', {}, ctx.signal);
      if (!res.ok || !isObject(res.result)) {
        return { status: 'unavailable', code: 'unavailable', views: [] };
      }
      const rawViews = Array.isArray(res.result.views) ? res.result.views : [];
      const views: BrowserViewInfo[] = [];
      for (const v of rawViews) {
        if (!isObject(v) || typeof v.viewId !== 'string') continue;
        const url = sanitizeBrowserUrl(typeof v.url === 'string' ? v.url : '');
        if (!url) continue;
        views.push({
          viewId: v.viewId,
          ...(ctx.nodeId ? { nodeId: ctx.nodeId } : {}),
          ...(ctx.workspaceId ? { workspaceId: ctx.workspaceId } : {}),
          url,
          title: typeof v.title === 'string' ? v.title.slice(0, 256) : '',
        });
      }
      return { status: 'ok', views };
    },

    async readView(viewId, ctx): Promise<BrowserReadResult> {
      if (isPlainWebUi(ctx)) {
        return {
          status: 'unsupported',
          code: 'unsupported',
          message: 'cross-origin iframe reading is unsupported in WebUI',
        };
      }
      if (!active(ctx.origin)) {
        return {
          status: 'unavailable',
          code: 'unavailable',
          message: 'desktop browser extractor is offline',
        };
      }
      const res = await sendRpc(ctx.origin, 'browser.read', { viewId }, ctx.signal);
      if (!res.ok) {
        return {
          status: 'unavailable',
          code: res.error?.code === 'timeout' ? 'timeout' : 'unavailable',
          message: res.error?.message ?? 'desktop browser extractor is unavailable',
        };
      }
      if (!isObject(res.result)) {
        return { status: 'unavailable', code: 'extract_failed', message: 'malformed desktop extractor reply' };
      }
      return sanitizeBrowserReadResult(res.result as unknown as BrowserReadResult);
    },

    async act(req, ctx): Promise<BrowserCdpActionResult> {
      if (isPlainWebUi(ctx)) {
        return {
          status: 'unsupported',
          code: 'unsupported',
          message: 'CDP browser automation is unsupported in WebUI',
          viewId: req.viewId,
          action: req.action,
        };
      }
      if (!active(ctx.origin)) {
        return {
          status: 'unavailable',
          code: 'unavailable',
          message: 'desktop browser automation controller is offline',
          viewId: req.viewId,
          action: req.action,
        };
      }
      const res = await sendRpc(ctx.origin, 'browser.act', { viewId: req.viewId, action: req.action, params: req.params }, ctx.signal);
      if (!res.ok) {
        const code = res.error?.code;
        if (code === 'user_takeover') {
          return {
            status: 'user_takeover',
            code: 'user_takeover',
            message: res.error?.message ?? 'user took control of browser view',
            viewId: req.viewId,
            action: req.action,
          };
        }
        return {
          status: code === 'unavailable' ? 'unavailable' : 'error',
          code: (code as BrowserCdpActionResult['code']) ?? 'unavailable',
          message: res.error?.message ?? 'desktop browser automation call failed',
          viewId: req.viewId,
          action: req.action,
        };
      }
      if (!isObject(res.result)) {
        return {
          status: 'error',
          code: 'action_failed',
          message: 'malformed desktop CDP reply',
          viewId: req.viewId,
          action: req.action,
        };
      }
      return sanitizeBrowserCdpResult(res.result as unknown as BrowserCdpActionResult);
    },

    async takeOver(viewId, ctx): Promise<BrowserTakeoverStatus> {
      if (isPlainWebUi(ctx)) {
        return { status: 'unsupported', code: 'unsupported', viewId, takenOver: false };
      }
      if (!active(ctx.origin)) {
        return { status: 'unavailable', code: 'unavailable', viewId, takenOver: true, reason: ctx.reason ?? 'explicit' };
      }
      const res = await sendRpc(ctx.origin, 'browser.takeover', { viewId, reason: ctx.reason ?? 'explicit' }, ctx.signal);
      if (!res.ok || !isObject(res.result)) {
        return { status: 'unavailable', code: 'unavailable', viewId, takenOver: true, reason: ctx.reason ?? 'explicit' };
      }
      return res.result as unknown as BrowserTakeoverStatus;
    },

    async reauthorize(viewId, ctx): Promise<BrowserTakeoverStatus> {
      if (isPlainWebUi(ctx)) {
        return { status: 'unsupported', code: 'unsupported', viewId, takenOver: false };
      }
      if (!active(ctx.origin)) {
        return { status: 'unavailable', code: 'unavailable', viewId, takenOver: false };
      }
      const res = await sendRpc(ctx.origin, 'browser.reauthorize', { viewId }, ctx.signal);
      if (!res.ok || !isObject(res.result)) {
        return { status: 'unavailable', code: 'unavailable', viewId, takenOver: false };
      }
      return res.result as unknown as BrowserTakeoverStatus;
    },

    async takeoverStatus(viewId, ctx): Promise<BrowserTakeoverStatus> {
      if (isPlainWebUi(ctx)) {
        return { status: 'unsupported', code: 'unsupported', viewId, takenOver: false };
      }
      if (!active(ctx.origin)) {
        return { status: 'unavailable', code: 'unavailable', viewId, takenOver: false };
      }
      const res = await sendRpc(ctx.origin, 'browser.takeoverStatus', { viewId }, ctx.signal);
      if (!res.ok || !isObject(res.result)) {
        return { status: 'unavailable', code: 'unavailable', viewId, takenOver: false };
      }
      return res.result as unknown as BrowserTakeoverStatus;
    },

    onTakeoverEvent(listener) {
      takeoverListeners.add(listener);
      return () => {
        takeoverListeners.delete(listener);
      };
    },
  };
}
