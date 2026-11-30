// Desktop <-> Hub RPC bridge for P8 `read_browser` / `list_browser` and P9
// CDP agent browser automation (PLAN.md §9.3, §10).
//
// Transport-agnostic dispatch:
//   - Built-in local desktop mode: attaches to HubHost over the stdio control
//     channel (`attachLocalHub`, surviving dev-mode restarts automatically).
//   - Remote mode (P5c): attaches to any hublink RPC peer implementing
//     `DesktopHubRpcPeer` (`attachHublinkPeer`) with the exact same contract.
import type { DesktopRpcEvent, DesktopRpcRequest, DesktopRpcResponse } from '../../backend/hosts/desktop/bridge';
import type { BrowserCdpController, CdpTakeoverEvent, TakeoverReason } from './browserCdp';
import type { BrowserExtractor } from './browserExtractor';

export const BROWSER_RPC_METHODS = {
  list: 'browser.list',
  read: 'browser.read',
  act: 'browser.act',
  takeover: 'browser.takeover',
  reauthorize: 'browser.reauthorize',
  takeoverStatus: 'browser.takeoverStatus',
  cancel: 'browser.cancel',
} as const;

export const BROWSER_TAKEOVER_EVENT = 'browser.takeover';
const MAX_INFLIGHT_RPCS = 32;

/** Minimal RPC peer surface shared by local `HubHost` (stdio control channel)
 * and remote hublink sessions (P5c). */
export interface DesktopHubRpcPeer {
  readonly transportKind: 'stdio' | 'hublink';
  onRpc(fn: (req: DesktopRpcRequest) => void): () => void;
  sendRpcResponse(res: DesktopRpcResponse): boolean | void;
  sendRpcEvent(event: DesktopRpcEvent): boolean | void;
  onClose?(fn: () => void): () => void;
}

export interface DesktopBrowserBridgeOptions {
  extractor: BrowserExtractor;
  cdp: BrowserCdpController;
}

interface AttachedPeer {
  readonly peer: DesktopHubRpcPeer;
  readonly inflight: Map<string, AbortController>;
  detach(): void;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Connects Desktop's `BrowserExtractor` and `BrowserCdpController` to one or
 * more Hub RPC peers (local stdio built-in Hub and/or remote hublink Hubs). */
export class DesktopBrowserBridge {
  private readonly peers = new Set<AttachedPeer>();
  private readonly unsubCdp: () => void;
  private disposed = false;

  constructor(private readonly opts: DesktopBrowserBridgeOptions) {
    this.unsubCdp = opts.cdp.onEvent((ev) => this.broadcastTakeoverEvent(ev));
  }

  /** Attaches the built-in local `HubHost` over its stdio control channel. */
  attachLocalHub(hub: Omit<DesktopHubRpcPeer, 'transportKind'>): () => void {
    return this.attachPeer({
      transportKind: 'stdio',
      onRpc: (fn) => hub.onRpc(fn),
      sendRpcResponse: (res) => hub.sendRpcResponse(res),
      sendRpcEvent: (ev) => hub.sendRpcEvent(ev),
      onClose: hub.onClose ? (fn) => hub.onClose!(fn) : undefined,
    });
  }

  /** Attaches a remote hublink RPC peer (ready for P5c remote mode). */
  attachHublinkPeer(peer: Omit<DesktopHubRpcPeer, 'transportKind'>): () => void {
    return this.attachPeer({
      transportKind: 'hublink',
      onRpc: (fn) => peer.onRpc(fn),
      sendRpcResponse: (res) => peer.sendRpcResponse(res),
      sendRpcEvent: (ev) => peer.sendRpcEvent(ev),
      onClose: peer.onClose ? (fn) => peer.onClose!(fn) : undefined,
    });
  }

  /** Attaches any `DesktopHubRpcPeer` and returns its detach function. */
  attachPeer(peer: DesktopHubRpcPeer): () => void {
    if (this.disposed) return () => {};
    const inflight = new Map<string, AbortController>();
    let detached = false;

    const cleanupInflight = () => {
      for (const ac of [...inflight.values()]) ac.abort(new Error('peer_disconnected'));
      inflight.clear();
    };

    const unsubRpc = peer.onRpc((req) => {
      if (detached || this.disposed) return;
      void this.handleRpc(attached, req);
    });
    const unsubClose = peer.onClose?.(() => {
      detach();
    });

    const detach = () => {
      if (detached) return;
      detached = true;
      unsubRpc();
      unsubClose?.();
      cleanupInflight();
      this.peers.delete(attached);
    };

    const attached: AttachedPeer = { peer, inflight, detach };
    this.peers.add(attached);
    return detach;
  }

  /** Directly dispatches a single RPC request (useful for unit testing and custom adapters). */
  async dispatch(req: DesktopRpcRequest, signal?: AbortSignal): Promise<DesktopRpcResponse> {
    if (!req || typeof req.id !== 'string' || !req.id || typeof req.method !== 'string') {
      return {
        id: typeof req?.id === 'string' ? req.id : '',
        ok: false,
        error: { code: 'invalid_request', message: 'malformed desktop RPC request' },
      };
    }
    const params = isRecord(req.params) ? req.params : {};
    try {
      switch (req.method) {
        case BROWSER_RPC_METHODS.list: {
          return { id: req.id, ok: true, result: this.opts.extractor.listViews() };
        }
        case BROWSER_RPC_METHODS.read: {
          const viewId = typeof params.viewId === 'string' ? params.viewId : '';
          const timeoutMs = typeof params.timeoutMs === 'number' ? params.timeoutMs : undefined;
          const result = await this.opts.extractor.readView(viewId, { signal, timeoutMs });
          return { id: req.id, ok: true, result };
        }
        case BROWSER_RPC_METHODS.act: {
          const viewId = typeof params.viewId === 'string' ? params.viewId : '';
          const action = typeof params.action === 'string' ? params.action : '';
          const actionParams = isRecord(params.params) ? params.params : {};
          const timeoutMs = typeof params.timeoutMs === 'number' ? params.timeoutMs : undefined;
          const result = await this.opts.cdp.act(viewId, action, actionParams, { signal, timeoutMs });
          return { id: req.id, ok: true, result };
        }
        case BROWSER_RPC_METHODS.takeover: {
          const viewId = typeof params.viewId === 'string' ? params.viewId : '';
          const reason: TakeoverReason = params.reason === 'user_input' || params.reason === 'devtools' ? params.reason : 'explicit';
          this.opts.cdp.takeOver(viewId, reason);
          const status = this.opts.cdp.takeoverStatus(viewId);
          return { id: req.id, ok: true, result: status };
        }
        case BROWSER_RPC_METHODS.reauthorize: {
          const viewId = typeof params.viewId === 'string' ? params.viewId : '';
          const status = this.opts.cdp.reauthorize(viewId);
          return { id: req.id, ok: true, result: status };
        }
        case BROWSER_RPC_METHODS.takeoverStatus: {
          const viewId = typeof params.viewId === 'string' ? params.viewId : '';
          const status = this.opts.cdp.takeoverStatus(viewId);
          return { id: req.id, ok: true, result: status };
        }
        default:
          return {
            id: req.id,
            ok: false,
            error: { code: 'method_not_found', message: `unknown desktop RPC method: ${req.method}` },
          };
      }
    } catch (err) {
      return {
        id: req.id,
        ok: false,
        error: { code: 'internal_error', message: err instanceof Error ? err.message : String(err) },
      };
    }
  }

  private async handleRpc(attached: AttachedPeer, req: DesktopRpcRequest): Promise<void> {
    if (!req || typeof req.id !== 'string' || typeof req.method !== 'string') return;
    if (req.method === BROWSER_RPC_METHODS.cancel) {
      const targetId = isRecord(req.params) && typeof req.params.requestId === 'string' ? req.params.requestId : '';
      if (targetId) {
        const ac = attached.inflight.get(targetId);
        if (ac) {
          ac.abort(new Error('cancelled_by_hub'));
          attached.inflight.delete(targetId);
        }
      }
      attached.peer.sendRpcResponse({ id: req.id, ok: true, result: { cancelled: true } });
      return;
    }

    if (attached.inflight.size >= MAX_INFLIGHT_RPCS) {
      attached.peer.sendRpcResponse({
        id: req.id,
        ok: false,
        error: { code: 'too_many_requests', message: 'too many concurrent desktop browser RPC requests' },
      });
      return;
    }

    const ac = new AbortController();
    attached.inflight.set(req.id, ac);
    try {
      const res = await this.dispatch(req, ac.signal);
      if (!this.disposed && this.peers.has(attached)) {
        attached.peer.sendRpcResponse(res);
      }
    } finally {
      attached.inflight.delete(req.id);
    }
  }

  private broadcastTakeoverEvent(ev: CdpTakeoverEvent): void {
    const rpcEvent: DesktopRpcEvent = {
      event: BROWSER_TAKEOVER_EVENT,
      data: {
        kind: ev.kind,
        viewId: ev.viewId,
        ...(ev.reason ? { reason: ev.reason } : {}),
        at: ev.at,
      },
    };
    for (const attached of [...this.peers]) {
      try {
        attached.peer.sendRpcEvent(rpcEvent);
      } catch {
        // ignore disconnected peer
      }
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.unsubCdp();
    for (const attached of [...this.peers]) attached.detach();
    this.peers.clear();
  }
}
