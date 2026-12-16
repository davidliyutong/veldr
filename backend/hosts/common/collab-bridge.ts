// Host-level composition bridges connecting collabFeature to terminalsFeature,
// chatFeature, and the Desktop browser extractor / CDP automation channel
// (stdio local OR remote hublink) without features importing each other directly.
import { randomBytes } from 'node:crypto';
import { OWNER_USER } from '#kernel/access/types.ts';
import { Fail } from '#kernel/fail.ts';
import type { ChatFeature } from '../../../plugins/chat/hub/index.ts';
import type { TerminalsFeature } from '../../../plugins/terminals/hub/index.ts';
import { sanitizeBrowserCdpResult, sanitizeBrowserReadResult, sanitizeBrowserUrl } from '../../../plugins/collab/hub/browser.ts';
import {
  BrowserDeciderKind,
  DESKTOP_PRINCIPAL,
  devicePrincipal,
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
} from '../../../plugins/collab/shared/types.ts';
import type { Channel, ChannelHandlers } from '#kernel/channel.ts';
import {
  desktopControlOverChannel,
  type DesktopControlChannel,
  type DesktopRpcEvent,
  type DesktopRpcResponse,
} from '#hosts/desktop/control.ts';

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Connects collab's terminal tools to terminalsFeature.control.
 * Hidden-terminal exclusion, layout workspace resolution, and strict `lines: 0`
 * screen reads are enforced by terminalsFeature.control. */
export function buildCollabTerminalBridge(terminals: TerminalsFeature): TerminalBridge {
  return {
    async list(nodeId, signal) {
      return (await terminals.control.list(nodeId, signal)).map(({ id, ...rest }) => ({ terminalId: id, ...rest }));
    },
    readScreen(nodeId, terminalId, opts) {
      return terminals.control.readVisibleScreen(nodeId, terminalId, opts.signal);
    },
    sendText(nodeId, terminalId, text, signal) {
      return terminals.control.writeInput(nodeId, terminalId, text, signal);
    },
    sendKeys(nodeId, terminalId, data, signal) {
      return terminals.control.writeInput(nodeId, terminalId, data, signal);
    },
    spawn(nodeId, opts) {
      return terminals.control.spawn(nodeId, opts);
    },
    close(nodeId, terminalId, signal) {
      return terminals.control.close(nodeId, terminalId, signal);
    },
  };
}

/** Connects collab's start_agent / wake / handoff tools to chatFeature.control. */
export function buildCollabChatBridge(chatFeat: ChatFeature): ChatBridge {
  return {
    async startAgent(opts) {
      const { chatId } = await chatFeat.control.createCollabChat({
        machine: opts.nodeId,
        kind: opts.agentKind,
        cwd: opts.cwd,
        ...(opts.workspaceId ? { workspaceId: opts.workspaceId } : {}),
        ...(opts.title ? { title: opts.title } : {}),
        signal: opts.signal,
      });
      return { sessionId: chatId };
    },
    promptAgent(opts) {
      return chatFeat.control.prompt({
        machine: opts.nodeId,
        chatId: opts.sessionId,
        clientId: opts.clientId,
        text: opts.text,
        ...(opts.delivery ? { delivery: opts.delivery } : {}),
        ...(opts.until ? { until: opts.until } : {}),
        ...(opts.onTaken ? { onTaken: opts.onTaken } : {}),
        signal: opts.signal,
      });
    },
    async handoffAgent(opts) {
      const fromNode = opts.fromNodeId ?? opts.nodeId;
      // Yield one macrotask so an Op.CollabMcp caller finishes writing its
      // JSON-RPC tool response before closing the caller's own agent process,
      // and detach from the caller's stream abort signal.
      await new Promise<void>((r) => {
        const t = setTimeout(r, 0);
        t.unref?.();
      });
      const closeSignal = AbortSignal.timeout(15_000);
      // Stop the handing-off source chat's agent process cleanly; tolerate
      // already-closed, non-chat, or deleted source sessions.
      await chatFeat.control.close(fromNode, opts.fromSessionId, closeSignal).catch((e: unknown) => {
        const inner = typeof e === 'object' && e !== null && 'error' in e ? (e as { error?: { code?: string } }).error : undefined;
        const code = inner?.code ?? (e instanceof Fail ? e.code : undefined);
        if (code === 'not_found' || code === 'closed' || code === 'not_running') return;
        throw e;
      });
    },
    stopAgent(opts) {
      return chatFeat.control.close(opts.nodeId, opts.sessionId, opts.signal);
    },
    stopManagedChats(opts) {
      return chatFeat.control.stopManagedChats({
        machine: opts.nodeId,
        ...(opts.workspaceId !== undefined ? { workspaceId: opts.workspaceId } : {}),
        ...(opts.excludeWorkspaces ? { excludeWorkspaces: opts.excludeWorkspaces } : {}),
        signal: opts.signal,
      });
    },
    deleteAgent(opts) {
      return chatFeat.control.delete(opts.nodeId, opts.sessionId, opts.signal);
    },
    onStates(fn) {
      return chatFeat.control.onStates(fn);
    },
    agentState(nodeId, sessionId) {
      return chatFeat.control.stateOf(nodeId, sessionId);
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
  const takeoverListeners = new Set<(ev: BrowserTakeoverEvent, ownerUser?: string) => void>();

  // In the order attached.
  const attached: AttachedChannel[] = [];

  /** Where a browser call acting for origin/ownerUser goes. The built-in desktop
   * app's own channel (stdio), its owner's browser, serves only the app's
   * own windows (DESKTOP_PRINCIPAL) and the agents they started: a paired
   * device or a node-relayed agent another started never reaches it. Paired
   * desktop channels match the caller's user (or exact device origin) so one
   * user never reaches another user's browser; an unattributed call goes to
   * the latest paired desktop only when all attached desktops belong to one user. */
  const activeAttached = (origin: CollabPrincipal | undefined, ownerUser?: string): AttachedChannel | undefined => {
    const live = attached.filter((a) => a.channel.connected);
    if (origin === DESKTOP_PRINCIPAL) {
      const stdio = live.find((a) => a.channel.transportKind === 'stdio');
      if (stdio) return stdio;
    }
    const paired = live.filter((a) => a.channel.transportKind !== 'stdio');
    if (ownerUser) {
      const exactDevice = origin
        ? paired.filter((a) => a.owner?.deviceId !== undefined && devicePrincipal(a.owner.deviceId) === origin)
        : [];
      if (exactDevice.length > 0) return exactDevice[exactDevice.length - 1];
      const byUser = paired.filter((a) => (a.owner?.user || OWNER_USER) === ownerUser);
      if (byUser.length === 0) return undefined;
      return byUser[byUser.length - 1];
    }
    if (new Set(paired.map((a) => a.owner?.user ?? '')).size !== 1) return undefined;
    return paired[paired.length - 1];
  };
  const active = (origin: CollabPrincipal | undefined, ownerUser?: string): DesktopControlChannel | undefined =>
    activeAttached(origin, ownerUser)?.channel;

  /** Who decides the browser_act approvals of calls acting for origin/ownerUser:
   * the desktop app's own windows for its stdio channel, the user of the paired
   * desktops' channel otherwise (none for a channel attached without an
   * owner); undefined while the calls reach no channel. */
  const decider = (origin: CollabPrincipal | undefined, ownerUser?: string): BrowserDecider | undefined => {
    const a = activeAttached(origin, ownerUser);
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

  const handleEvent = (ev: DesktopRpcEvent, ownerUser?: string) => {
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
        fn(parsed, ownerUser);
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
      channel.onEvent((ev) =>
        handleEvent(ev, channel.transportKind === 'stdio' ? OWNER_USER : owner ? owner.user || OWNER_USER : undefined),
      ),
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
    ownerUser: string | undefined,
    method: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<DesktopRpcResponse> => {
    const ch = active(origin, ownerUser);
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
      if (!active(ctx.origin, ctx.ownerUser)) {
        return { status: 'unavailable', code: 'unavailable', views: [] };
      }
      const res = await sendRpc(ctx.origin, ctx.ownerUser, 'browser.list', {}, ctx.signal);
      if (!res.ok || !isObject(res.result)) {
        return { status: 'unavailable', code: 'unavailable', views: [] };
      }
      const rawViews = Array.isArray(res.result.views) ? res.result.views : [];
      const views: BrowserViewInfo[] = [];
      for (const v of rawViews) {
        if (!isObject(v) || typeof v.viewId !== 'string') continue;
        const url = sanitizeBrowserUrl(typeof v.url === 'string' ? v.url : '');
        if (!url) continue;
        const sep = v.viewId.indexOf('|');
        const viewNode = sep > 0 ? v.viewId.slice(0, sep) : ctx.nodeId;
        const sameNode = !viewNode || !ctx.nodeId || viewNode === ctx.nodeId;
        views.push({
          viewId: v.viewId,
          ...(viewNode ? { nodeId: viewNode } : {}),
          ...(sameNode && ctx.workspaceId ? { workspaceId: ctx.workspaceId } : {}),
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
      if (!active(ctx.origin, ctx.ownerUser)) {
        return {
          status: 'unavailable',
          code: 'unavailable',
          message: 'desktop browser extractor is offline',
        };
      }
      const res = await sendRpc(ctx.origin, ctx.ownerUser, 'browser.read', { viewId }, ctx.signal);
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
      if (!active(ctx.origin, ctx.ownerUser)) {
        return {
          status: 'unavailable',
          code: 'unavailable',
          message: 'desktop browser automation controller is offline',
          viewId: req.viewId,
          action: req.action,
        };
      }
      const res = await sendRpc(
        ctx.origin,
        ctx.ownerUser,
        'browser.act',
        { viewId: req.viewId, action: req.action, params: req.params },
        ctx.signal,
      );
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
      if (!active(ctx.origin, ctx.ownerUser)) {
        return { status: 'unavailable', code: 'unavailable', viewId, takenOver: false };
      }
      const res = await sendRpc(ctx.origin, ctx.ownerUser, 'browser.takeover', { viewId, reason: ctx.reason ?? 'explicit' }, ctx.signal);
      if (!res.ok || !isObject(res.result)) {
        return { status: 'unavailable', code: 'unavailable', viewId, takenOver: false };
      }
      return res.result as unknown as BrowserTakeoverStatus;
    },

    async reauthorize(viewId, ctx): Promise<BrowserTakeoverStatus> {
      if (isPlainWebUi(ctx)) {
        return { status: 'unsupported', code: 'unsupported', viewId, takenOver: false };
      }
      if (!active(ctx.origin, ctx.ownerUser)) {
        return { status: 'unavailable', code: 'unavailable', viewId, takenOver: false };
      }
      const res = await sendRpc(ctx.origin, ctx.ownerUser, 'browser.reauthorize', { viewId }, ctx.signal);
      if (!res.ok || !isObject(res.result)) {
        return { status: 'unavailable', code: 'unavailable', viewId, takenOver: false };
      }
      return res.result as unknown as BrowserTakeoverStatus;
    },

    async takeoverStatus(viewId, ctx): Promise<BrowserTakeoverStatus> {
      if (isPlainWebUi(ctx)) {
        return { status: 'unsupported', code: 'unsupported', viewId, takenOver: false };
      }
      if (!active(ctx.origin, ctx.ownerUser)) {
        return { status: 'unavailable', code: 'unavailable', viewId, takenOver: false };
      }
      const res = await sendRpc(ctx.origin, ctx.ownerUser, 'browser.takeoverStatus', { viewId }, ctx.signal);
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
