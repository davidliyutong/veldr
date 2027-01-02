// Each remote window routes UI settings to the built-in hub and backend
// requests to the selected hub. Both expect the application's own origin.
import {
  isPort,
  openHublinkChannel as openBridgeChannel,
  openHublinkChannelPort,
  pipePort,
  refuseChannel,
  sendHublinkRequest as sendBridgeRequest,
  type ChannelHead,
  type Port,
} from '../../backend/shared/proto/hublink/bridge';
import { badPath, requestPath, windowPath } from './paths';
import {
  HUBLINK_API_VERSION,
  SAVE_PRECONDITIONS_CAPABILITY,
  SAVE_RECREATE_CAPABILITY,
  type HublinkSession,
} from '../../backend/shared/proto/hublink/index';
import type { HubConnectionState } from '@workspace/desktop-contract';
import { APP_HOST, APP_ORIGIN, remoteHubOrigin } from './origin';

export const SUPPORTED_API_MIN = HUBLINK_API_VERSION;
export const SUPPORTED_API_MAX = HUBLINK_API_VERSION;

function appRequest(req: Request, u: URL) {
  const headers: [string, string][] = [];
  req.headers.forEach((value, key) => {
    const name = key.toLowerCase();
    if (name !== 'origin' && name !== 'host') headers.push([key, value]);
  });
  headers.push(['host', APP_HOST]);
  return {
    method: req.method,
    url: new URL(u.pathname + u.search, APP_ORIGIN).href,
    headers,
    body: req.method === 'GET' || req.method === 'HEAD' ? null : req.body,
    signal: req.signal,
  };
}

/** Sends an HTTP Request over an authenticated hublink session using bridge framing. */
export async function sendHublinkRequest(session: HublinkSession, req: Request): Promise<Response> {
  const u = new URL(req.url);
  // Older hubs silently discard these preconditions. Check the actual
  // sending session before opening a stream. Index baselines live inside
  // the body, so protect that whole endpoint without buffering the draft.
  const fileSave = /^\/api\/m\/[^/]+\/p\/files\/write\/?$/.test(u.pathname);
  const guarded = /^\/api\/m\/[^/]+\/p\/git\/writeIndex\/?$/.test(u.pathname) || (fileSave && u.searchParams.has('sha256'));
  if (
    req.method === 'POST' &&
    ((guarded && !session.caps.includes(SAVE_PRECONDITIONS_CAPABILITY)) ||
      (fileSave && u.searchParams.has('recreate') && !session.caps.includes(SAVE_RECREATE_CAPABILITY)))
  ) {
    return Response.json({ error: 'hub_outdated' }, { status: 400 });
  }
  return sendBridgeRequest(session, appRequest(req, u), { browser: true });
}

/** Main-process channels supply their own WebSocket upgrade headers. */
export function openHublinkChannel(session: HublinkSession, path: string, on: Parameters<typeof openBridgeChannel>[2]) {
  return openBridgeChannel(
    session,
    {
      url: new URL(path, APP_ORIGIN).href,
      headers: [
        ['host', APP_HOST],
        ['origin', APP_ORIGIN],
        ['upgrade', 'websocket'],
        ['connection', 'Upgrade'],
      ],
    },
    on,
  );
}

export interface LocalHubEndpoint {
  request(req: Request, origin?: string): Promise<Response>;
  connect(head: ChannelHead, end: unknown): Promise<void>;
}

export type RemoteSessionSnapshot<Session = HublinkSession> = (
  | { readonly state: 'connected'; readonly session: Session }
  | { readonly state: Exclude<HubConnectionState, 'connected'>; readonly session?: never }
) & {
  readonly error?: string;
  readonly errorCode?: string;
  readonly stderr?: string;
};

export interface RemoteSessionProvider<Session = HublinkSession> {
  /** Current state & session for `hubId`. */
  snapshot(hubId: string): RemoteSessionSnapshot<Session>;
  /** Ensures a connection attempt is in flight or returns the active session if connected. */
  ensureConnected?(hubId: string): Promise<RemoteSessionSnapshot<Session>>;
}

export interface RemoteRouterOptions {
  readonly hubId: string;
  readonly localHub: LocalHubEndpoint;
  readonly remote: RemoteSessionProvider;
  /** Converts an opaque Electron/Node MessagePort end to a bridge `Port` (for remote WS channels). */
  readonly portOf: (end: unknown) => Port;
  /** Supported backend API version window (PLAN.md §6.4). */
  readonly apiRange?: { readonly min: number; readonly max: number };
}

function rewriteChannelHeadToAppOrigin(head: ChannelHead): ChannelHead {
  const u = new URL(head.url);
  const headers: [string, string][] = head.headers.filter(([k]) => {
    const lower = k.toLowerCase();
    return lower !== 'host' && lower !== 'origin';
  });
  headers.push(['host', APP_HOST], ['origin', APP_ORIGIN]);
  return { url: new URL(u.pathname + u.search, APP_ORIGIN).href, headers };
}

type BackendConnection = { session: HublinkSession } | { status: number; error: string; message: string; stderr?: string };

/** Only the reserved UI namespace belongs to the local hub. The selected
 * backend owns everything else, including routes new to this desktop. */
export class RemoteWindowRouter {
  readonly hubId: string;
  readonly expectedOrigin: string;
  private readonly apiRange: { min: number; max: number };

  constructor(private readonly opts: RemoteRouterOptions) {
    this.hubId = opts.hubId;
    this.expectedOrigin = remoteHubOrigin(opts.hubId);
    this.apiRange = opts.apiRange ?? { min: SUPPORTED_API_MIN, max: SUPPORTED_API_MAX };
  }

  /** Handles an intercepted HTTPS request from this remote Hub's window session. */
  async request(req: Request, initiatorOrigin?: string): Promise<Response> {
    if (initiatorOrigin !== undefined && initiatorOrigin !== this.expectedOrigin) {
      return Response.json({ error: 'origin_not_allowed', message: 'origin not allowed' }, { status: 403 });
    }
    let u: URL;
    try {
      u = new URL(req.url);
    } catch {
      return Response.json({ error: 'bad_request', message: 'invalid request URL' }, { status: 400 });
    }
    const owner = requestPath(req);
    if (!owner || u.origin !== this.expectedOrigin) return badPath();
    if (owner === 'file' || owner === 'navigation') return Response.json({ error: 'not_found' }, { status: 404 });
    if (owner === 'ui') {
      const { url, ...init } = appRequest(req, u);
      const localReq = new Request(url, { ...init, ...(init.body ? { duplex: 'half' } : {}) });
      const localOrigin = initiatorOrigin !== undefined ? APP_ORIGIN : undefined;
      return await this.opts.localHub.request(localReq, localOrigin);
    }
    return await this.dispatchBackendRequest(req);
  }

  private portOf(end: unknown): Port {
    return isPort(end) ? end : this.opts.portOf(end);
  }

  /** Routes a WebSocket channel request from this remote Hub's window. */
  async connectChannel(head: ChannelHead, end: unknown): Promise<void> {
    let pathname: string;
    try {
      const url = new URL(head.url);
      if (url.origin !== this.expectedOrigin) throw new Error('origin');
      pathname = url.pathname;
    } catch {
      refuseChannel(this.portOf(end), 'bad_request');
      return;
    }
    const owner = windowPath('GET', pathname, true);
    if (!owner) {
      refuseChannel(this.portOf(end), 'bad_request');
      return;
    }
    if (owner === 'ui') {
      await this.opts.localHub.connect(rewriteChannelHeadToAppOrigin(head), end);
      return;
    }
    await this.dispatchBackendChannel(head, end);
  }

  /** HTTP and WebSocket opens share the same reconnect policy and failure codes. */
  private async backendConnection(): Promise<BackendConnection> {
    const remote = this.opts.remote;
    let snap = remote.snapshot(this.hubId);
    if (remote.ensureConnected && (snap.state === 'disconnected' || snap.state === 'connecting')) {
      snap = await remote.ensureConnected(this.hubId);
    }
    if (snap.state === 'connected' && snap.session.api >= this.apiRange.min && snap.session.api <= this.apiRange.max) {
      return { session: snap.session };
    }
    switch (snap.state) {
      case 'connected': // Outside the supported API range.
      case 'upgrade_required':
        return {
          status: 426,
          error: 'upgrade_required',
          message: snap.error ?? 'Desktop app and remote Hub API versions are incompatible. Please upgrade.',
        };
      case 'unsupported_address':
        return { status: 426, error: 'unsupported_address', message: snap.error ?? 'Update desktop app to connect to this Hub.' };
      case 'revoked':
        return { status: 401, error: 'device_revoked', message: snap.error ?? 'This device has been revoked by the remote Hub.' };
      case 'key_mismatch':
        return { status: 502, error: 'key_mismatch', message: snap.error ?? 'Remote Hub public key does not match the pinned key.' };
      default:
        return {
          status: 503,
          error: 'hub_disconnected',
          message: snap.error ?? 'Remote Hub is not connected.',
          ...(snap.stderr ? { stderr: snap.stderr } : {}),
        };
    }
  }

  async dispatchBackendRequest(req: Request): Promise<Response> {
    const link = await this.backendConnection();
    if ('status' in link) {
      const { status, ...body } = link;
      return Response.json(body, { status });
    }
    try {
      return await sendHublinkRequest(link.session, req);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return Response.json({ error: 'unavailable', message: msg }, { status: 502 });
    }
  }

  /** Opens a backend WebSocket channel over the remote Hub's hublink session. */
  async dispatchBackendChannel(head: ChannelHead, end: unknown): Promise<void> {
    const port = this.portOf(end);
    const link = await this.backendConnection();
    if ('status' in link) {
      refuseChannel(port, link.error);
      return;
    }
    try {
      pipePort(port, openHublinkChannelPort(link.session, rewriteChannelHeadToAppOrigin(head)));
    } catch (err) {
      refuseChannel(port, err instanceof Error ? err.message : 'channel_failed');
    }
  }

  /** The shell's own channel to this hub at path; rejects while it is out of reach. */
  async channel(path: string, on: Parameters<typeof openBridgeChannel>[2]) {
    const link = await this.backendConnection();
    if ('status' in link) throw new Error(link.error);
    return openHublinkChannel(link.session, path, on);
  }

  /** Endpoint view for `VscodeHost.getHub(hubId)`: isolated VS Code views
   * tunnel strictly through the remote Hub's hublink session. */
  asVscodeHubEndpoint(): { request(req: Request, origin: string | undefined): Promise<Response> } {
    return {
      request: (req) => this.dispatchBackendRequest(req),
    };
  }
}
