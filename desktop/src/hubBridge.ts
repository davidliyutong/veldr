// Desktop <-> Hub RPC bridge for P8 `read_browser` / `list_browser` and P9
// CDP agent browser automation (PLAN.md §9.3, §10).
//
// Transport-agnostic dispatch:
//   - Built-in local desktop mode: attaches to HubHost over the stdio control
//     channel (`attachLocalHub`, surviving dev-mode restarts automatically).
//   - Remote mode (P5c): attaches each connected paired hub's browser control
//     channel (`remoteBrowser.ts`, `attachHublinkPeer`) with the exact same
//     contract.
//
// Each peer is a hub, and reaches only the views of that hub's windows
// (`hubOf`): it lists only those, any other view id is one it does not know
// (the answer an untracked view gets), and it hears takeover events of its
// own views only. A hub never sees, reads, drives, locks or unlocks a view of
// another hub's window, the local hub's included.
import type { DesktopRpcEvent, DesktopRpcRequest, DesktopRpcResponse } from '../../backend/hosts/desktop/control';
import {
  normalizeCdpAction,
  type BrowserCdpController,
  type CdpActionResult,
  type CdpTakeoverEvent,
  type CdpTakeoverStatusResult,
  type TakeoverReason,
} from './browserCdp';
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
  /** The hub whose window holds a tracked view; undefined for a view it
   * does not know. A peer reaches only the views of its own hub. */
  hubOf(viewId: string): string | undefined;
}

interface AttachedPeer {
  readonly peer: DesktopHubRpcPeer;
  /** The hub the peer is: the views it may reach are its windows'. */
  readonly hubId: string;
  readonly inflight: Map<string, AbortController>;
  detach(): void;
}

const NOT_TRACKED = 'browser view is not tracked by BrowserHost';

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** The status of a view no one tracks and no one locked. */
function unknownStatus(viewId: string): CdpTakeoverStatusResult {
  return { status: 'unavailable', code: 'not_found', viewId, takenOver: false };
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

  /** Attaches the built-in local `HubHost` over its stdio control channel,
   * as hub hubId (the local hub's id). */
  attachLocalHub(hub: Omit<DesktopHubRpcPeer, 'transportKind'>, hubId: string): () => void {
    return this.attachPeer(
      {
        transportKind: 'stdio',
        onRpc: (fn) => hub.onRpc(fn),
        sendRpcResponse: (res) => hub.sendRpcResponse(res),
        sendRpcEvent: (ev) => hub.sendRpcEvent(ev),
        onClose: hub.onClose ? (fn) => hub.onClose!(fn) : undefined,
      },
      hubId,
    );
  }

  /** Attaches a paired remote hub's browser control channel (hublink), as hub hubId. */
  attachHublinkPeer(peer: Omit<DesktopHubRpcPeer, 'transportKind'>, hubId: string): () => void {
    return this.attachPeer(
      {
        transportKind: 'hublink',
        onRpc: (fn) => peer.onRpc(fn),
        sendRpcResponse: (res) => peer.sendRpcResponse(res),
        sendRpcEvent: (ev) => peer.sendRpcEvent(ev),
        onClose: peer.onClose ? (fn) => peer.onClose!(fn) : undefined,
      },
      hubId,
    );
  }

  /** Attaches any `DesktopHubRpcPeer` as hub hubId and returns its detach function. */
  attachPeer(peer: DesktopHubRpcPeer, hubId: string): () => void {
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

    const attached: AttachedPeer = { peer, hubId, inflight, detach };
    this.peers.add(attached);
    return detach;
  }

  /** Dispatches a single RPC request of hub hubId (useful for unit testing
   * and custom adapters): it reaches only the views of that hub's windows. */
  async dispatch(req: DesktopRpcRequest, hubId: string, signal?: AbortSignal): Promise<DesktopRpcResponse> {
    if (!req || typeof req.id !== 'string' || !req.id || typeof req.method !== 'string') {
      return {
        id: typeof req?.id === 'string' ? req.id : '',
        ok: false,
        error: { code: 'invalid_request', message: 'malformed desktop RPC request' },
      };
    }
    const params = isRecord(req.params) ? req.params : {};
    const viewId = typeof params.viewId === 'string' ? params.viewId : '';
    // Another hub's view (or the local hub's) is one this hub does not know.
    const foreign = !viewId || this.opts.hubOf(viewId) !== hubId;
    try {
      switch (req.method) {
        case BROWSER_RPC_METHODS.list: {
          const listed = this.opts.extractor.listViews();
          return { id: req.id, ok: true, result: { ...listed, views: listed.views.filter((v) => this.opts.hubOf(v.viewId) === hubId) } };
        }
        case BROWSER_RPC_METHODS.read: {
          if (foreign) return { id: req.id, ok: true, result: { status: 'unavailable', code: 'not_found', message: NOT_TRACKED } };
          const timeoutMs = typeof params.timeoutMs === 'number' ? params.timeoutMs : undefined;
          const result = await this.opts.extractor.readView(viewId, { signal, timeoutMs });
          return { id: req.id, ok: true, result };
        }
        case BROWSER_RPC_METHODS.act: {
          const action = typeof params.action === 'string' ? params.action : '';
          const actionParams = isRecord(params.params) ? params.params : {};
          const timeoutMs = typeof params.timeoutMs === 'number' ? params.timeoutMs : undefined;
          if (foreign) {
            const known = normalizeCdpAction(action);
            const result: CdpActionResult = known
              ? { status: 'error', code: 'not_found', message: NOT_TRACKED, viewId, action: known }
              : { status: 'error', code: 'invalid_params', message: `unsupported CDP action: ${action}`, viewId, action: 'snapshot' };
            return { id: req.id, ok: true, result };
          }
          const result = await this.opts.cdp.act(viewId, action, actionParams, { signal, timeoutMs });
          return { id: req.id, ok: true, result };
        }
        case BROWSER_RPC_METHODS.takeover: {
          if (foreign) return { id: req.id, ok: true, result: unknownStatus(viewId) };
          const reason: TakeoverReason = params.reason === 'user_input' || params.reason === 'devtools' ? params.reason : 'explicit';
          this.opts.cdp.takeOver(viewId, reason);
          const status = this.opts.cdp.takeoverStatus(viewId);
          return { id: req.id, ok: true, result: status };
        }
        case BROWSER_RPC_METHODS.reauthorize: {
          if (foreign) return { id: req.id, ok: true, result: unknownStatus(viewId) };
          const status = this.opts.cdp.reauthorize(viewId);
          return { id: req.id, ok: true, result: status };
        }
        case BROWSER_RPC_METHODS.takeoverStatus: {
          if (foreign) return { id: req.id, ok: true, result: unknownStatus(viewId) };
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
      const res = await this.dispatch(req, attached.hubId, ac.signal);
      if (!this.disposed && this.peers.has(attached)) {
        attached.peer.sendRpcResponse(res);
      }
    } finally {
      attached.inflight.delete(req.id);
    }
  }

  /** A view's takeover event, to the hub whose window holds it only (the
   * view is still tracked when it closes); none for a view of no hub. */
  private broadcastTakeoverEvent(ev: CdpTakeoverEvent): void {
    const hubId = this.opts.hubOf(ev.viewId);
    if (hubId === undefined) return;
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
      if (attached.hubId !== hubId) continue;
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
