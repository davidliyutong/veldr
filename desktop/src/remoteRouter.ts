// Ownership-driven request & WebSocket dispatcher for remote Hub windows
// (PLAN.md §6.1, §6.2) plus the client-side hublink L1 stream bridge:
//
//   - Consults `backend/kernel/ownership.ts` (`routeOwner`, `wsEndpointOwner`):
//       * Every `ui`-owned API route/WS (`/api/ui/*`, `/api/keybindings`,
//         `/api/web-apps`, `/api/ui/ws`, `/api/p/ai/speech/ws`) ALWAYS routes
//         to the local built-in Hub (`client: 'desktop'`). The UI's static
//         files never reach the router: the shell serves them itself at the
//         window's origin (protocol.ts serveRemoteHub, uiAssets.ts).
//       * Every `backend`-owned route, WebSocket channel, and code-server proxy
//         routes over the window's remote hublink session speaking the desktop
//         bridge framing (`AUX_JSON=0, AUX_TEXT=1, AUX_BYTES=2, AUX_CHUNK=3`).
//   - Checks negotiated `api` version compatibility and surfaces `upgrade_required`
//     (426) or `device_revoked` (401) cleanly when out of window or revoked.
//   - Also provides `RemoteHubEndpoint` for `VscodeHost` so isolated-origin
//     VS Code panes for a remote Hub tunnel over that Hub's hublink session.
import {
  bytes as asBytes,
  channelClient,
  MAX_MESSAGE,
  pipePort,
  refuseChannel,
  request as bridgeRequest,
  type ChannelClient,
  type ChannelHead,
  type Port,
  type RequestHead,
} from '../../backend/hosts/desktop/bridge';
import { routeOwner, wsEndpointOwner, type Owner } from '../../backend/kernel/ownership';
import {
  CancelCode,
  HUBLINK_API_VERSION,
  type HublinkSession,
  type MuxStream,
  type StreamKind,
} from '../../backend/shared/proto/hublink/index';
import type { HubConnectionState } from '../../web/src/host/contract';
import { APP_HOST, APP_ORIGIN, remoteHubOrigin } from './origin';

export const AUX_JSON = 0;
export const AUX_TEXT = 1;
export const AUX_BYTES = 2;
export const AUX_CHUNK = 3;

export const SUPPORTED_API_MIN = HUBLINK_API_VERSION;
export const SUPPORTED_API_MAX = HUBLINK_API_VERSION;

const OVERSIZE_JSON = Buffer.from(JSON.stringify({ t: 'oversize' }), 'utf8');

/** Adapts a client-side hublink L1 `MuxStream` to the desktop bridge `Port`
 * interface, matching `backend/kernel/hublink/bridge.ts` frame tags exactly. */
export class HublinkStreamPort implements Port {
  private readonly stream: MuxStream;
  private readonly maxMessage: number;
  private onMessage?: (data: unknown) => void;
  private onClose?: () => void;
  private readonly pending: unknown[] = [];
  private localClosed = false;
  private remoteClosed = false;
  private closeDelivered = false;
  private _closeReason = '';

  constructor(stream: MuxStream, maxMessage: number = MAX_MESSAGE) {
    this.stream = stream;
    this.maxMessage = maxMessage;
    stream.onMessage((payload, aux) => this.deliver(aux, payload));
    stream.onEnd(() => this.remoteClose());
    stream.onCancel((_code, reason) => {
      if (reason) this._closeReason = reason;
      this.remoteClose();
    });
  }

  get closeReason(): string {
    return this._closeReason;
  }

  post(msg: unknown): void {
    if (this.localClosed || this.remoteClosed) return;
    if (typeof msg === 'string') {
      if (msg.length > this.maxMessage) {
        this.stream.trySend(OVERSIZE_JSON, { aux: AUX_JSON });
        return;
      }
      const buf = Buffer.from(msg, 'utf8');
      if (buf.byteLength > this.maxMessage) {
        this.stream.trySend(OVERSIZE_JSON, { aux: AUX_JSON });
        return;
      }
      this.stream.trySend(buf, { aux: AUX_TEXT });
      return;
    }
    if (msg instanceof Uint8Array || msg instanceof ArrayBuffer || ArrayBuffer.isView(msg)) {
      const b = asBytes(msg);
      if (b.byteLength > this.maxMessage) {
        this.stream.trySend(OVERSIZE_JSON, { aux: AUX_JSON });
        return;
      }
      this.stream.trySend(b, { aux: AUX_BYTES });
      return;
    }
    if (typeof msg === 'object' && msg !== null && (msg as { t?: unknown }).t === 'chunk') {
      const b = asBytes((msg as { data?: unknown }).data);
      if (b.byteLength > this.maxMessage) {
        this.close();
        return;
      }
      this.stream.trySend(b, { aux: AUX_CHUNK });
      return;
    }
    const json = Buffer.from(JSON.stringify(msg), 'utf8');
    if (json.byteLength > this.maxMessage) {
      this.close();
      return;
    }
    this.stream.trySend(json, { aux: AUX_JSON });
  }

  listen(message: (data: unknown) => void, closed: () => void): void {
    this.onMessage = message;
    this.onClose = closed;
    while (this.pending.length > 0 && !this.localClosed) {
      message(this.pending.shift());
    }
    if ((this.remoteClosed || this.localClosed) && !this.closeDelivered) {
      this.closeDelivered = true;
      queueMicrotask(closed);
    }
  }

  private deliver(aux: number, payload: Uint8Array): void {
    if (this.localClosed || this.remoteClosed) return;
    let msg: unknown;
    switch (aux) {
      case AUX_TEXT:
        msg = Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength).toString('utf8');
        break;
      case AUX_BYTES:
        msg = payload.slice();
        break;
      case AUX_CHUNK:
        msg = { t: 'chunk', data: payload.slice() };
        break;
      case AUX_JSON:
        try {
          msg = JSON.parse(Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength).toString('utf8'));
        } catch {
          return;
        }
        break;
      default:
        return;
    }
    if (this.onMessage) this.onMessage(msg);
    else this.pending.push(msg);
  }

  private remoteClose(): void {
    if (this.remoteClosed) return;
    this.remoteClosed = true;
    if (!this.localClosed) {
      this.localClosed = true;
      this.stream.end();
    }
    if (this.onClose && !this.closeDelivered) {
      this.closeDelivered = true;
      this.onClose();
    }
  }

  close(): void {
    if (this.localClosed) return;
    this.localClosed = true;
    this.pending.length = 0;
    this.stream.end();
    if (this.onClose && !this.closeDelivered) {
      this.closeDelivered = true;
      queueMicrotask(this.onClose);
    }
  }
}

/** Selects the hublink L1 stream kind (and therefore lane pair) for an HTTP
 * request (PLAN.md §6.2): uploads use bulk outbound, downloads use bulk inbound,
 * and control requests use control both ways. */
export function chooseRequestStreamKind(method: string, pathname: string): Extract<StreamKind, 'request' | 'upload' | 'download'> {
  const m = method.toUpperCase();
  if (m === 'POST' && /^\/api\/m\/[^/]+\/(?:upload|p\/files\/(?:upload|write))$/.test(pathname)) return 'upload';
  if (m === 'GET' && /^\/api\/m\/[^/]+\/(?:download|file)$/.test(pathname)) return 'download';
  return 'request';
}

/** Sends an HTTP Request over an authenticated hublink session using bridge framing. */
export async function sendHublinkRequest(session: HublinkSession, req: Request): Promise<Response> {
  const u = new URL(req.url);
  const headers: [string, string][] = [];
  req.headers.forEach((v, k) => {
    const lower = k.toLowerCase();
    if (lower === 'origin' || lower === 'host') return;
    headers.push([k, v]);
  });
  headers.push(['host', APP_HOST]);
  const targetUrl = new URL(u.pathname + u.search, APP_ORIGIN).href;
  const hasBody = req.body !== null && req.method !== 'GET' && req.method !== 'HEAD';
  const head: RequestHead = { method: req.method, url: targetUrl, headers, body: hasBody };
  const openPayload = Buffer.from(JSON.stringify({ t: 'request', head }), 'utf8');
  const kind = chooseRequestStreamKind(req.method, u.pathname);
  const stream = session.openStream({ kind, payload: openPayload });
  const port = new HublinkStreamPort(stream);
  return await bridgeRequest(port, head, hasBody ? req.body : null, req.signal);
}

/** Pipes a frame's WebSocket `Port` onto a hublink `channel` stream (`control` -> `events`). */
export function connectHublinkChannel(session: HublinkSession, head: ChannelHead, framePort: Port): void {
  const u = new URL(head.url);
  const cleanHeaders: [string, string][] = head.headers.filter(([k]) => k.toLowerCase() !== 'host' && k.toLowerCase() !== 'origin');
  cleanHeaders.push(['host', APP_HOST], ['origin', APP_ORIGIN]);
  const normalized: ChannelHead = {
    url: new URL(u.pathname + u.search, APP_ORIGIN).href,
    headers: cleanHeaders,
  };
  const openPayload = Buffer.from(JSON.stringify({ t: 'channel', head: normalized }), 'utf8');
  const stream = session.openStream({ kind: 'channel', payload: openPayload });
  const streamPort = new HublinkStreamPort(stream);
  pipePort(framePort, streamPort);
}

/** Opens a main-process-owned WebSocket channel over an established hublink session
 * (used for multi-hub background notifications on `/ws`). */
export function openHublinkChannel(session: HublinkSession, path: string, on: Parameters<typeof channelClient>[1]): ChannelClient {
  const head: ChannelHead = {
    url: new URL(path, APP_ORIGIN).href,
    headers: [
      ['host', APP_HOST],
      ['origin', APP_ORIGIN],
      ['upgrade', 'websocket'],
      ['connection', 'Upgrade'],
    ],
  };
  const openPayload = Buffer.from(JSON.stringify({ t: 'channel', head }), 'utf8');
  const stream = session.openStream({ kind: 'channel', payload: openPayload });
  const port = new HublinkStreamPort(stream);
  return channelClient(port, on);
}

/** Opens a `forward` stream on the `bulk` lane for `(machineId, port)` (PLAN.md §6.7). */
export function openHublinkForwardStream(session: HublinkSession, m: string, port: number): MuxStream {
  const payload = Buffer.from(JSON.stringify({ t: 'forward', m, port }), 'utf8');
  return session.openStream({ kind: 'forward', payload });
}

export interface PairRequestSubmitReply {
  readonly ok: true;
  readonly hubId: string;
  readonly request: {
    readonly id: string;
    readonly pubkey: string;
    readonly deviceName: string;
    readonly deviceClass: 'desktop' | 'mobile';
    readonly remote?: string;
    readonly createdAt: number;
    readonly expiresAt: number;
  };
}

export interface PairRequestSubmitError {
  readonly ok: false;
  readonly error: string;
  readonly message: string;
}

/** Submits a P6 non-owner pairing request over a `mode === 'pairing'` hublink session. */
export function submitHublinkPairRequest(
  session: HublinkSession,
  req: { deviceName: string; deviceClass?: 'desktop' | 'mobile'; remote?: string },
  timeoutMs = 10_000,
): Promise<PairRequestSubmitReply | PairRequestSubmitError> {
  const payload = Buffer.from(
    JSON.stringify({
      t: 'pair_request',
      deviceName: req.deviceName,
      deviceClass: req.deviceClass ?? 'desktop',
      ...(req.remote ? { remote: req.remote } : {}),
    }),
    'utf8',
  );
  const stream = session.openStream({ kind: 'request', payload, fin: true });
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      stream.cancel(CancelCode.CANCELLED, 'timeout');
      reject(new Error(`pair request timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    (timer as { unref?: () => void }).unref?.();

    const finish = (err: Error | null, res?: PairRequestSubmitReply | PairRequestSubmitError) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(res!);
    };

    stream.onMessage((msg) => {
      try {
        const parsed = JSON.parse(Buffer.from(msg.buffer, msg.byteOffset, msg.byteLength).toString('utf8')) as
          PairRequestSubmitReply | PairRequestSubmitError;
        finish(null, parsed);
      } catch (e) {
        finish(e instanceof Error ? e : new Error(String(e)));
      }
    });
    stream.onCancel((code, reason) => finish(new Error(`pair request cancelled (${code}): ${reason}`)));
    stream.onEnd(() => finish(new Error('pair request ended without reply')));
  });
}

// ---- Ownership-driven request & WebSocket dispatcher ----

export interface LocalHubEndpoint {
  request(req: Request, origin?: string): Promise<Response>;
  connect(head: ChannelHead, end: unknown): Promise<void>;
}

export interface RemoteSessionSnapshot {
  readonly state: HubConnectionState;
  readonly session?: HublinkSession;
  readonly error?: string;
  readonly errorCode?: string;
  readonly stderr?: string;
}

export interface RemoteSessionProvider {
  /** Current state & session for `hubId`. */
  snapshot(hubId: string): RemoteSessionSnapshot;
  /** Ensures a connection attempt is in flight or returns the active session if connected. */
  ensureConnected?(hubId: string): Promise<RemoteSessionSnapshot>;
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

/** Classifies an HTTP request using `backend/kernel/ownership.ts`. */
export function classifyHttpOwner(method: string, pathname: string): Owner | undefined {
  return routeOwner(method, pathname);
}

/** Classifies a WebSocket upgrade path using `backend/kernel/ownership.ts`. */
export function classifyWsOwner(pathname: string): Owner | undefined {
  return wsEndpointOwner(pathname);
}

function rewriteRequestToLocalOrigin(req: Request, u: URL): Request {
  const headers = new Headers();
  req.headers.forEach((v, k) => {
    const lower = k.toLowerCase();
    if (lower === 'host' || lower === 'origin') return;
    headers.append(k, v);
  });
  headers.set('host', APP_HOST);
  const target = new URL(u.pathname + u.search, APP_ORIGIN);
  const init: RequestInit & { duplex?: 'half' } = {
    method: req.method,
    headers,
    signal: req.signal,
  };
  if (req.body !== null && req.method !== 'GET' && req.method !== 'HEAD') {
    init.body = req.body;
    init.duplex = 'half';
  }
  return new Request(target, init);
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

function isApiCompatible(session: HublinkSession, range: { min: number; max: number }): boolean {
  return session.api >= range.min && session.api <= range.max;
}

function unavailableResponse(snap: RemoteSessionSnapshot, apiOutOfWindow = false): Response {
  if (apiOutOfWindow || snap.state === 'upgrade_required') {
    return Response.json(
      {
        error: 'upgrade_required',
        message: snap.error ?? 'Desktop app and remote Hub API versions are incompatible; please upgrade.',
      },
      { status: 426 },
    );
  }
  if (snap.state === 'revoked') {
    return Response.json(
      { error: 'device_revoked', message: snap.error ?? 'This device has been revoked by the remote Hub.' },
      { status: 401 },
    );
  }
  if (snap.state === 'key_mismatch') {
    return Response.json(
      { error: 'key_mismatch', message: snap.error ?? 'Remote Hub public key does not match the pinned key.' },
      { status: 502 },
    );
  }
  if (snap.state === 'unsupported_address') {
    return Response.json(
      { error: 'unsupported_address', message: snap.error ?? 'Update desktop app to connect to this Hub.' },
      { status: 426 },
    );
  }
  return Response.json(
    {
      error: 'hub_disconnected',
      message: snap.error ?? 'Remote Hub is not connected.',
      ...(snap.stderr ? { stderr: snap.stderr } : {}),
    },
    { status: 503 },
  );
}

/** Dispatches every HTTP request and WebSocket channel of a remote window
 * (`https://<hubId>.hub.<slug>.localhost`) but the UI's static files
 * according to `ownership.ts`: `ui` -> local built-in Hub (`client:
 * 'desktop'`), `backend` -> remote hublink, a path no route takes -> 404. */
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
    const owner = classifyHttpOwner(req.method, u.pathname);
    if (!owner) {
      return Response.json({ error: 'not_found', message: 'route not found' }, { status: 404 });
    }
    if (owner === 'ui') {
      const localReq = rewriteRequestToLocalOrigin(req, u);
      const localOrigin = initiatorOrigin !== undefined ? APP_ORIGIN : undefined;
      return await this.opts.localHub.request(localReq, localOrigin);
    }
    return await this.dispatchBackendRequest(req);
  }

  /** Routes a WebSocket channel request from this remote Hub's window. */
  async connectChannel(head: ChannelHead, end: unknown): Promise<void> {
    let pathname: string;
    try {
      pathname = new URL(head.url).pathname;
    } catch {
      refuseChannel(this.opts.portOf(end), 'bad_request');
      return;
    }
    const owner = classifyWsOwner(pathname);
    if (!owner) {
      refuseChannel(this.opts.portOf(end), 'not_found');
      return;
    }
    if (owner === 'ui') {
      await this.opts.localHub.connect(rewriteChannelHeadToAppOrigin(head), end);
      return;
    }
    await this.dispatchBackendChannel(head, end);
  }

  /** Sends a backend HTTP request over the remote Hub's hublink session. */
  async dispatchBackendRequest(req: Request): Promise<Response> {
    let snap = this.opts.remote.snapshot(this.hubId);
    if (!snap.session && this.opts.remote.ensureConnected && (snap.state === 'disconnected' || snap.state === 'connecting')) {
      snap = await this.opts.remote.ensureConnected(this.hubId);
    }
    const session = snap.session;
    if (!session || snap.state !== 'connected') {
      return unavailableResponse(snap);
    }
    if (!isApiCompatible(session, this.apiRange)) {
      return unavailableResponse(snap, true);
    }
    try {
      return await sendHublinkRequest(session, req);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return Response.json({ error: 'unavailable', message: msg }, { status: 502 });
    }
  }

  /** Opens a backend WebSocket channel over the remote Hub's hublink session. */
  async dispatchBackendChannel(head: ChannelHead, end: unknown): Promise<void> {
    const port = this.opts.portOf(end);
    let snap = this.opts.remote.snapshot(this.hubId);
    if (!snap.session && this.opts.remote.ensureConnected && (snap.state === 'disconnected' || snap.state === 'connecting')) {
      snap = await this.opts.remote.ensureConnected(this.hubId);
    }
    const session = snap.session;
    if (!session || snap.state !== 'connected') {
      const reason =
        snap.state === 'upgrade_required'
          ? 'upgrade_required'
          : snap.state === 'revoked'
            ? 'device_revoked'
            : snap.state === 'key_mismatch'
              ? 'key_mismatch'
              : 'hub_disconnected';
      refuseChannel(port, reason);
      return;
    }
    if (!isApiCompatible(session, this.apiRange)) {
      refuseChannel(port, 'upgrade_required');
      return;
    }
    try {
      connectHublinkChannel(session, head, port);
    } catch (err) {
      refuseChannel(port, err instanceof Error ? err.message : 'channel_failed');
    }
  }

  /** Endpoint view for `VscodeHost.getHub(hubId)`: isolated VS Code views
   * tunnel strictly through the remote Hub's hublink session. */
  asVscodeHubEndpoint(): { request(req: Request, origin: string | undefined): Promise<Response> } {
    return {
      request: (req) => this.dispatchBackendRequest(req),
    };
  }
}
