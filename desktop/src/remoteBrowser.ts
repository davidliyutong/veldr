// The browser control channels of paired remote hubs (docs/features/48):
// once the app's hublink session to a hub is up (RemoteHubManager's
// onConnected), it opens one channel to that hub's BROWSER_CONTROL_PATH over
// the session and attaches it to DesktopBrowserBridge as that hub, which
// then reaches only the browser views of that hub's windows. The hub sends
// its `read_browser` / `browser_act` / takeover calls on it, the app answers
// them and pushes its takeover events (DesktopControlMessage of
// backend/hosts/desktop/control.ts, whose desktopControlOverChannel is the
// hub's side).
//
// Only a hub whose hello offers BROWSER_CONTROL_CAPABILITY gets one (an
// earlier hub has no such route). One channel per hub, owned by its
// session: it closes, and the hub is detached, when the session goes
// (disconnect, revocation, removal) or the hub closes it (a refusal: a user
// below operate). Nothing is retried until the next session.
import type { DesktopControlMessage, DesktopRpcRequest } from '../../backend/hosts/desktop/control';
import type { ChannelClient } from '../../backend/kernel/hublink/bridge';
import type { HublinkSession } from '../../backend/shared/proto/hublink/index';
import type { DesktopBrowserBridge } from './hubBridge';
import { openHublinkChannel } from './remoteRouter';

/** The hub's route a paired desktop attaches its browser to (backend/features/collab/hub.ts). */
export const BROWSER_CONTROL_PATH = '/api/p/collab/desktop';
/** The hello capability of a hub that serves it (backend/kernel/hublink/server.ts). */
export const BROWSER_CONTROL_CAPABILITY = 'browser.control';

/** The largest call the app takes from a hub: calls carry a view id, an
 * action and its few parameters. */
export const MAX_CONTROL_CALL = 64 * 1024;

type OpenChannel = (session: HublinkSession, path: string, on: Parameters<typeof openHublinkChannel>[2]) => ChannelClient;

export interface RemoteBrowserLinksOptions {
  readonly bridge: Pick<DesktopBrowserBridge, 'attachHublinkPeer'>;
  /** Opens a channel over a session (tests: an in-memory hub's). */
  readonly open?: OpenChannel;
}

interface Link {
  readonly session: HublinkSession;
  readonly channel: ChannelClient;
  readonly detach: () => void;
}

/** A hub's call, when it is one. */
export function parseControlCall(data: string | Uint8Array): DesktopRpcRequest | undefined {
  if (typeof data !== 'string' || data.length > MAX_CONTROL_CALL) return undefined;
  let msg: unknown;
  try {
    msg = JSON.parse(data);
  } catch {
    return undefined;
  }
  if (typeof msg !== 'object' || msg === null || (msg as { t?: unknown }).t !== 'rpc') return undefined;
  const req = (msg as { req?: unknown }).req;
  if (typeof req !== 'object' || req === null) return undefined;
  const { id, method, params } = req as Record<string, unknown>;
  if (typeof id !== 'string' || !id || id.length > 128 || typeof method !== 'string' || method.length > 64) return undefined;
  const p = typeof params === 'object' && params !== null && !Array.isArray(params) ? (params as Record<string, unknown>) : {};
  return { id, method, params: p };
}

export class RemoteBrowserLinks {
  private readonly links = new Map<string, Link>();
  private readonly open: OpenChannel;
  private disposed = false;

  constructor(private readonly opts: RemoteBrowserLinksOptions) {
    this.open = opts.open ?? openHublinkChannel;
  }

  /** The hub's session is up: its control channel opens on it (replacing one
   * of an earlier session). */
  connect(hubId: string, session: HublinkSession): void {
    if (this.disposed) return;
    if (this.links.get(hubId)?.session === session) return;
    this.disconnect(hubId);
    if (!session.caps.includes(BROWSER_CONTROL_CAPABILITY)) return;
    const calls = new Set<(req: DesktopRpcRequest) => void>();
    const closes = new Set<() => void>();
    let closed = false;
    const channel = this.open(session, BROWSER_CONTROL_PATH, {
      message: (data) => {
        const req = parseControlCall(data);
        if (req) for (const fn of [...calls]) fn(req);
      },
      close: () => {
        if (closed) return;
        closed = true;
        for (const fn of [...closes]) fn();
        if (this.links.get(hubId)?.channel === channel) this.links.delete(hubId);
      },
    });
    const send = (msg: DesktopControlMessage) => {
      if (!closed) channel.send(JSON.stringify(msg));
    };
    const detach = this.opts.bridge.attachHublinkPeer(
      {
        onRpc(fn) {
          calls.add(fn);
          return () => calls.delete(fn);
        },
        sendRpcResponse: (res) => send({ t: 'rpc_res', res }),
        sendRpcEvent: (event) => send({ t: 'rpc_event', event }),
        onClose(fn) {
          closes.add(fn);
          return () => closes.delete(fn);
        },
      },
      hubId,
    );
    if (closed) {
      // Refused before the bridge listened.
      detach();
      return;
    }
    this.links.set(hubId, { session, channel, detach });
  }

  /** The hub's session went (or the hub was removed): its channel closes. */
  disconnect(hubId: string): void {
    const link = this.links.get(hubId);
    if (!link) return;
    this.links.delete(hubId);
    link.detach();
    link.channel.close(1000, 'disconnected');
  }

  /** Whether hubId's control channel is open (tests and diagnostics). */
  has(hubId: string): boolean {
    return this.links.has(hubId);
  }

  dispose(): void {
    this.disposed = true;
    for (const hubId of [...this.links.keys()]) this.disconnect(hubId);
  }
}
