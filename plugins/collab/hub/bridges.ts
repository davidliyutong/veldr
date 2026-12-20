import { randomBytes } from 'node:crypto';
import { OWNER_USER } from '../../../backend/plugin-api/access.ts';
import { Fail } from '../../../backend/plugin-api/errors.ts';
import type { ChatControl } from '../../chat/hub/contract.ts';
import type { ServiceRef } from '../../../backend/plugin-api/plugin.ts';
import type { Cores } from '../../terminals/hub/contract.ts';
import {
  browserCdpFailure,
  browserListFailure,
  browserReadFailure,
  browserTakeoverFailure,
  isPlainWebUi,
  sanitizeBrowserCdpResult,
  sanitizeBrowserReadResult,
  sanitizeBrowserUrl,
} from './browser.ts';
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
} from '../shared/types.ts';
import type { Channel, ChannelHandlers } from '../../../backend/plugin-api/channels.ts';
import {
  desktopControlOverChannel,
  type DesktopControlChannel,
  type DesktopRpcEvent,
  type DesktopRpcResponse,
} from '../../../backend/plugin-api/channels.ts';

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

// Wrap void results too: an absent or withdrawn binding never means
// that a write, close or handoff succeeded.
type Source<T> = Pick<ServiceRef<T>, 'call' | 'current'>;
function calls<T>(source: Source<T>, unavailable: string) {
  return async <R>(parent: AbortSignal | undefined, run: (api: T, signal: AbortSignal) => Promise<R>): Promise<R> => {
    const answer = await source.call(async (api, stop) => {
      const signal = parent ? AbortSignal.any([parent, stop]) : stop;
      signal.throwIfAborted();
      return { value: await run(api, signal) };
    });
    if (!answer) throw new Fail(unavailable, 503);
    return answer.value;
  };
}

/** Hidden-terminal filtering and visible-screen reads belong to the core's owner. */
export function buildCollabTerminalBridge(source: Source<Cores>): TerminalBridge {
  const call = calls(source, 'terminals_unavailable');
  const write: TerminalBridge['sendText'] = (node, id, data, parent) =>
    call(parent, ({ control }, signal) => control.writeInput(node, id, data, signal));
  return {
    list: (node, parent) =>
      call(parent, async ({ control }, signal) =>
        (await control.list(node, signal)).map(({ id, ...rest }) => ({ terminalId: id, ...rest })),
      ),
    readScreen: (node, id, opts) => call(opts.signal, ({ control }, signal) => control.readVisibleScreen(node, id, signal)),
    sendText: write,
    sendKeys: write,
    spawn: (node, opts) => call(opts.signal, ({ control }, signal) => control.spawn(node, { ...opts, signal })),
    close: (node, id, parent) => call(parent, ({ control }, signal) => control.close(node, id, signal)),
  };
}

export function buildCollabChatBridge(
  source: Source<ChatControl> & { subscribe(fn: () => void): void | (() => void) },
  retired?: AbortSignal,
): ChatBridge {
  const call = calls(source, 'chat_unavailable');
  return {
    startAgent: (opts) =>
      call(opts.signal, async (api, signal) => {
        const { chatId } = await api.createCollabChat({
          machine: opts.nodeId,
          kind: opts.agentKind,
          cwd: opts.cwd,
          workspaceId: opts.workspaceId,
          title: opts.title,
          signal,
        });
        return { sessionId: chatId };
      }),
    promptAgent: (opts) =>
      call(opts.signal, (api, signal) =>
        api.prompt({
          machine: opts.nodeId,
          chatId: opts.sessionId,
          clientId: opts.clientId,
          text: opts.text,
          delivery: opts.delivery,
          until: opts.until,
          onTaken: () => {
            if (!signal.aborted) opts.onTaken?.();
          },
          signal,
        }),
      ),
    // Allow the caller's MCP response to leave the node before closing
    // its agent. Keep the original chat binding across that wait.
    handoffAgent: (opts) =>
      call(AbortSignal.timeout(15_000), async (api, signal) => {
        await new Promise<void>((r) => {
          const timer = setTimeout(r, 0);
          timer.unref?.();
        });
        signal.throwIfAborted();
        try {
          await api.close(opts.fromNodeId ?? opts.nodeId, opts.fromSessionId, signal);
        } catch (e) {
          const inner = typeof e === 'object' && e !== null && 'error' in e ? (e as { error?: { code?: string } }).error : undefined;
          const code = inner?.code ?? (e instanceof Fail ? e.code : undefined);
          if (code !== 'not_found' && code !== 'closed' && code !== 'not_running') throw e;
        }
      }),
    stopAgent: (o) => call(o.signal, (api, signal) => api.close(o.nodeId, o.sessionId, signal)),
    stopManagedChats: (o) =>
      call(o.signal, (api, signal) =>
        api.stopManagedChats({ machine: o.nodeId, workspaceId: o.workspaceId, excludeWorkspaces: o.excludeWorkspaces, signal }),
      ),
    deleteAgent: (o) => call(o.signal, (api, signal) => api.delete(o.nodeId, o.sessionId, signal)),
    onStates(fn) {
      let detach: (() => void) | undefined;
      const stop = source.subscribe(() => {
        detach?.();
        const api = source.current();
        detach = api?.onStates((...args) => {
          if (!retired?.aborted && api === source.current()) fn(...args);
        });
      });
      return () => {
        stop?.();
        detach?.();
      };
    },
    agentState: (node, id) => (retired?.aborted ? undefined : source.current()?.stateOf(node, id)),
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

  const abortResponse = (id: string, reason: unknown): DesktopRpcResponse => {
    const isTakeover = reason instanceof Fail && reason.code === 'user_takeover';
    return {
      id,
      ok: false,
      error: {
        code: isTakeover ? 'user_takeover' : 'unavailable',
        message: isTakeover ? 'user took control of browser view' : 'request aborted',
      },
    };
  };

  const cancelRpc = (ch: DesktopControlChannel, id: string) => {
    try {
      if (ch.connected) {
        ch.sendRpc({ id: `cancel_${id}`, method: 'browser.cancel', params: { requestId: id } });
      }
    } catch {
      // ignore cancel failure
    }
  };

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
        resolve(abortResponse(id, signal.reason));
        return;
      }

      const timer = setTimeout(() => {
        const entry = pending.get(id);
        if (!entry) return;
        pending.delete(id);
        entry.cleanupSignal?.();
        cancelRpc(ch, id);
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
          cancelRpc(ch, id);
          resolve(abortResponse(id, signal.reason));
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

  const callTakeoverRpc = async (
    method: 'browser.takeover' | 'browser.reauthorize' | 'browser.takeoverStatus',
    viewId: string,
    params: Record<string, unknown>,
    ctx: BrowserCaller & { signal?: AbortSignal },
  ): Promise<BrowserTakeoverStatus> => {
    if (isPlainWebUi(ctx)) return browserTakeoverFailure(viewId, 'unsupported');
    if (!active(ctx.origin, ctx.ownerUser)) return browserTakeoverFailure(viewId, 'unavailable');
    const res = await sendRpc(ctx.origin, ctx.ownerUser, method, params, ctx.signal);
    if (!res.ok || !isObject(res.result)) return browserTakeoverFailure(viewId, 'unavailable');
    return res.result as unknown as BrowserTakeoverStatus;
  };

  return {
    attachTransport: (channel, owner) => attachTransport(channel, owner),
    adoptChannel,
    detachTransport,
    isConnected: () => Boolean(active(DESKTOP_PRINCIPAL)),
    transportKind: () => active(DESKTOP_PRINCIPAL)?.transportKind ?? null,
    decider,

    async listViews(ctx) {
      if (isPlainWebUi(ctx)) return browserListFailure('unsupported');
      if (!active(ctx.origin, ctx.ownerUser)) return browserListFailure('unavailable');
      const res = await sendRpc(ctx.origin, ctx.ownerUser, 'browser.list', {}, ctx.signal);
      if (!res.ok || !isObject(res.result)) return browserListFailure('unavailable');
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
      if (isPlainWebUi(ctx)) return browserReadFailure('unsupported');
      if (!active(ctx.origin, ctx.ownerUser)) return browserReadFailure('unavailable');
      const res = await sendRpc(ctx.origin, ctx.ownerUser, 'browser.read', { viewId }, ctx.signal);
      if (!res.ok) {
        return browserReadFailure('unavailable', {
          code: res.error?.code === 'timeout' ? 'timeout' : 'unavailable',
          message: res.error?.message ?? 'desktop browser extractor is unavailable',
        });
      }
      if (!isObject(res.result)) {
        return browserReadFailure('unavailable', { code: 'extract_failed', message: 'malformed desktop extractor reply' });
      }
      return sanitizeBrowserReadResult(res.result as unknown as BrowserReadResult);
    },

    async act(req, ctx): Promise<BrowserCdpActionResult> {
      if (isPlainWebUi(ctx)) return browserCdpFailure(req.viewId, req.action, 'unsupported');
      if (!active(ctx.origin, ctx.ownerUser)) return browserCdpFailure(req.viewId, req.action, 'unavailable');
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
          return browserCdpFailure(req.viewId, req.action, 'user_takeover', {
            message: res.error?.message,
          });
        }
        return browserCdpFailure(req.viewId, req.action, code === 'unavailable' ? 'unavailable' : 'error', {
          code: (code as BrowserCdpActionResult['code']) ?? 'unavailable',
          message: res.error?.message ?? 'desktop browser automation call failed',
        });
      }
      if (!isObject(res.result)) {
        return browserCdpFailure(req.viewId, req.action, 'error', {
          code: 'action_failed',
          message: 'malformed desktop CDP reply',
        });
      }
      return sanitizeBrowserCdpResult(res.result as unknown as BrowserCdpActionResult);
    },

    takeOver(viewId, ctx) {
      return callTakeoverRpc('browser.takeover', viewId, { viewId, reason: ctx.reason ?? 'explicit' }, ctx);
    },

    reauthorize(viewId, ctx) {
      return callTakeoverRpc('browser.reauthorize', viewId, { viewId }, ctx);
    },

    takeoverStatus(viewId, ctx) {
      return callTakeoverRpc('browser.takeoverStatus', viewId, { viewId }, ctx);
    },

    onTakeoverEvent(listener) {
      takeoverListeners.add(listener);
      return () => {
        takeoverListeners.delete(listener);
      };
    },
  };
}
