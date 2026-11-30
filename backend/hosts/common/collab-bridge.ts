// Host-level composition bridges connecting collabFeature to terminalsFeature,
// chatFeature, and the Desktop browser extractor / CDP automation channel
// (stdio local OR remote hublink) without features importing each other directly.
import { randomBytes } from 'node:crypto';
import { Fail } from '#kernel/fail.ts';
import { HIDDEN_LABEL, hidden } from '#shared/proto/agentproto/index.ts';
import * as chat from '#shared/proto/chatproto/index.ts';
import type { ChatFeature } from '#features/chat/hub.ts';
import type { TerminalsFeature } from '#features/terminals/hub.ts';
import { sanitizeBrowserCdpResult, sanitizeBrowserReadResult, sanitizeBrowserUrl } from '#features/collab/browser.ts';
import type {
  BrowserCdpActionResult,
  BrowserCdpBridge,
  BrowserExtractorBridge,
  BrowserReadResult,
  BrowserTakeoverEvent,
  BrowserTakeoverStatus,
  BrowserViewInfo,
  ChatBridge,
  TerminalBridge,
  TerminalInfo,
} from '#features/collab/types.ts';
import type { DesktopControlChannel, DesktopRpcEvent, DesktopRpcResponse } from '#hosts/desktop/bridge.ts';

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

/** Connects collab's terminal tools to terminalsFeature.
 * Always skips hidden terminals (chat-host) and ALWAYS passes `lines: 0`
 * to herdr-core's `terminal.read` so background reads never scroll programs. */
export function buildCollabTerminalBridge(terminals: TerminalsFeature): TerminalBridge {
  return {
    async list(nodeId) {
      const b = terminals.existing(nodeId);
      if (!b) return [];
      const out: TerminalInfo[] = [];
      for (const addr of b.live()) {
        if (b.isHidden(addr)) continue;
        const rec = b.record(addr);
        if (!rec || isHiddenTermRecord(rec)) continue;
        const labels = isObject(rec.labels) ? rec.labels : {};
        out.push({
          terminalId: addr,
          nodeId,
          workspaceId: typeof labels.workspace === 'string' ? labels.workspace : undefined,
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
      if (opts.label) labels.label = opts.label;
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

/** Connects collab's start_agent / wake / handoff tools to chatFeature. */
export function buildCollabChatBridge(chatFeat: ChatFeature): ChatBridge {
  return {
    async startAgent(opts) {
      const board = chatFeat.switchboard();
      if (!board) throw new Fail('chat_unavailable', 503, 'chat switchboard unavailable');
      const res = await board.request(
        opts.nodeId,
        {
          op: chat.Op.New,
          kind: opts.agentKind,
          cwd: opts.cwd,
        },
        { start: true, agent: true, signal: opts.signal ?? AbortSignal.timeout(30_000) },
      );
      const created = isObject(res.chat) && typeof res.chat.id === 'string' ? res.chat.id : '';
      if (!created) throw new Fail('start_agent_failed', 502, 'chat host returned no chat id');
      return { sessionId: created };
    },

    async wakeAgent(opts) {
      const board = chatFeat.switchboard();
      if (!board) throw new Fail('chat_unavailable', 503, 'chat switchboard unavailable');
      const c = await board.connect(opts.nodeId, {
        start: true,
        agent: true,
        signal: opts.signal ?? AbortSignal.timeout(30_000),
      });
      try {
        await c.sendLine(`{"op":${JSON.stringify(chat.Op.Attach)},"chat":${JSON.stringify(opts.sessionId)},"from":18446744073709551615}\n`);
        const promptText = `[collab message ${opts.messageId} from ${opts.fromSessionId} (chain ${opts.chainId})]${opts.subject ? ` ${opts.subject}:` : ''}\n${opts.body}`;
        await c.write(chat.line({ op: chat.CommandOp.Prompt, id: `wake-${opts.messageId}`, text: promptText }));
      } finally {
        c.close();
      }
    },
  };
}

const DEFAULT_DESKTOP_RPC_TIMEOUT_MS = 35_000;

export interface DesktopBrowserBridgeController extends BrowserExtractorBridge, BrowserCdpBridge {
  /** Attaches (or replaces) the active Desktop control channel (local stdio or
   * remote hublink session). Returns a detach callback. */
  attachTransport(channel: DesktopControlChannel): () => void;
  /** Detaches the current Desktop control channel, failing in-flight calls as `unavailable`. */
  detachTransport(): void;
  /** Whether a Desktop transport is currently attached and connected. */
  isConnected(): boolean;
  /** Current transport kind ('stdio' | 'hublink'), or null when offline. */
  transportKind(): 'stdio' | 'hublink' | null;
}

interface PendingRpc {
  resolve: (res: DesktopRpcResponse) => void;
  timer: ReturnType<typeof setTimeout>;
  cleanupSignal?: () => void;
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

  let current: DesktopControlChannel | undefined;
  let unsubs: Array<() => void> = [];

  const failAllPending = (code: string, message: string) => {
    for (const [id, entry] of [...pending.entries()]) {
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

  const detachTransport = () => {
    for (const u of unsubs.splice(0)) {
      try {
        u();
      } catch {
        // ignore
      }
    }
    current = undefined;
    failAllPending('unavailable', 'desktop browser bridge disconnected');
  };

  const attachTransport = (channel: DesktopControlChannel): (() => void) => {
    detachTransport();
    current = channel;
    unsubs.push(
      channel.onRpcResponse((res) => {
        if (!res || typeof res.id !== 'string') return;
        const entry = pending.get(res.id);
        if (!entry) return;
        pending.delete(res.id);
        clearTimeout(entry.timer);
        entry.cleanupSignal?.();
        entry.resolve(res);
      }),
      channel.onEvent(handleEvent),
      channel.onDisconnect(() => {
        if (current === channel) detachTransport();
      }),
    );
    return () => {
      if (current === channel) detachTransport();
    };
  };

  if (initialChannel) attachTransport(initialChannel);

  const sendRpc = (method: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<DesktopRpcResponse> => {
    const ch = current;
    if (!ch || !ch.connected) {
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
          if (current === ch && ch.connected) {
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
            if (current === ch && ch.connected) {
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

      pending.set(id, { resolve, timer, cleanupSignal });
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

  const isPlainWebUi = (ctx: { client: 'desktop' | 'browser'; viaNode?: boolean }): boolean => ctx.client === 'browser' && !ctx.viaNode;

  return {
    attachTransport,
    detachTransport,
    isConnected: () => Boolean(current && current.connected),
    transportKind: () => (current && current.connected ? current.transportKind : null),

    async listViews(ctx) {
      if (isPlainWebUi(ctx)) {
        return { status: 'unsupported', code: 'unsupported', views: [] };
      }
      if (!current || !current.connected) {
        return { status: 'unavailable', code: 'unavailable', views: [] };
      }
      const res = await sendRpc('browser.list', {}, ctx.signal);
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
      if (!current || !current.connected) {
        return {
          status: 'unavailable',
          code: 'unavailable',
          message: 'desktop browser extractor is offline',
        };
      }
      const res = await sendRpc('browser.read', { viewId }, ctx.signal);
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
      if (!current || !current.connected) {
        return {
          status: 'unavailable',
          code: 'unavailable',
          message: 'desktop browser automation controller is offline',
          viewId: req.viewId,
          action: req.action,
        };
      }
      const res = await sendRpc('browser.act', { viewId: req.viewId, action: req.action, params: req.params }, ctx.signal);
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
      if (!current || !current.connected) {
        return { status: 'unavailable', code: 'unavailable', viewId, takenOver: true, reason: ctx.reason ?? 'explicit' };
      }
      const res = await sendRpc('browser.takeover', { viewId, reason: ctx.reason ?? 'explicit' }, ctx.signal);
      if (!res.ok || !isObject(res.result)) {
        return { status: 'unavailable', code: 'unavailable', viewId, takenOver: true, reason: ctx.reason ?? 'explicit' };
      }
      return res.result as unknown as BrowserTakeoverStatus;
    },

    async reauthorize(viewId, ctx): Promise<BrowserTakeoverStatus> {
      if (isPlainWebUi(ctx)) {
        return { status: 'unsupported', code: 'unsupported', viewId, takenOver: false };
      }
      if (!current || !current.connected) {
        return { status: 'unavailable', code: 'unavailable', viewId, takenOver: false };
      }
      const res = await sendRpc('browser.reauthorize', { viewId }, ctx.signal);
      if (!res.ok || !isObject(res.result)) {
        return { status: 'unavailable', code: 'unavailable', viewId, takenOver: false };
      }
      return res.result as unknown as BrowserTakeoverStatus;
    },

    async takeoverStatus(viewId, ctx): Promise<BrowserTakeoverStatus> {
      if (isPlainWebUi(ctx)) {
        return { status: 'unsupported', code: 'unsupported', viewId, takenOver: false };
      }
      if (!current || !current.connected) {
        return { status: 'unavailable', code: 'unavailable', viewId, takenOver: false };
      }
      const res = await sendRpc('browser.takeoverStatus', { viewId }, ctx.signal);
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
