// Hublink client for E2E harnesses over a headless Hub's `client.sock`
// (PLAN.md §2.2, §6.2, §6.3, §6.5):
//
//   - Direct local `socket-owner` calls (`pair`, `devices list`, `devices revoke`)
//     on `client.sock` without DIAL_RELAY_MAGIC.
//   - Authenticated Noise_IK_25519_ChaChaPoly_BLAKE2s hublink sessions over
//     `client.sock` (relayed mode, sending DIAL_RELAY_MAGIC) supporting HTTP
//     requests (`fetch` / `api`) and WebSocket channels (`openChannel`), using
//     the exact bridge frame tags (`AUX_JSON=0, AUX_TEXT=1, AUX_BYTES=2,
//     AUX_CHUNK=3`) of `backend/kernel/hublink/bridge.ts` and
//     `desktop/src/remoteRouter.ts`.
//
// Zero TCP ports are used anywhere.

import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import {
  bytes as asBytes,
  channelClient,
  MAX_MESSAGE,
  request as bridgeRequest,
  type ChannelClient,
  type ChannelHead,
  type Port,
  type RequestHead,
} from '../../backend/hosts/desktop/bridge';
import {
  connectSocket,
  generateX25519KeyPair,
  HUBLINK_API_VERSION,
  HUBLINK_PROTO_VERSION,
  openClientSession,
  type HublinkSession,
  type MuxStream,
  type StreamKind,
  type X25519KeyPair,
} from '../../backend/shared/proto/hublink/index';
import { paths } from './paths';

export { generateX25519KeyPair, type ChannelClient, type HublinkSession, type X25519KeyPair };

const APP_HOST = `${paths.slug}.localhost`;
const APP_ORIGIN = `https://${APP_HOST}`;

const AUX_JSON = 0;
const AUX_TEXT = 1;
const AUX_BYTES = 2;
const AUX_CHUNK = 3;

const CLIENT_CAPS = ['forward.stream', 'pairing.request', 'vault.proof'] as const;
const OVERSIZE_JSON = Buffer.from(JSON.stringify({ t: 'oversize' }), 'utf8');

export interface PairedDeviceInfo {
  readonly id: string;
  readonly pubkey: string;
  readonly name: string;
  readonly user: string;
  readonly deviceClass: 'desktop' | 'mobile';
  readonly createdAt: number;
  readonly lastSeen: number | null;
}

export type SocketOwnerResponse =
  | {
      readonly ok: true;
      readonly hubId: string;
      readonly pubkey: string;
      readonly device?: PairedDeviceInfo;
      readonly devices?: PairedDeviceInfo[];
      readonly revoked?: string;
      readonly disconnected?: number;
    }
  | {
      readonly ok: false;
      readonly error: string;
      readonly message: string;
    };

/** Locates `client.sock` for an isolated Hub instance when the Hub's ready
 * event did not carry an explicit `socket` path (fallback for pre-W1 binaries).
 * Mirrors `backend/shared/host/hostdirs.ts` (`runDir`). */
export function findClientSocket(homeDir: string, nodeInstance: string): string {
  const baseName = nodeInstance ? `.${paths.slug}-${nodeInstance}` : `.${paths.slug}`;
  const base = join(homeDir, baseName);

  // 1. /run/user/<uid>/<slug>-<inst>-<hash8>/client.sock (Linux systemd-logind)
  if (process.platform !== 'win32' && typeof process.getuid === 'function') {
    const uid = process.getuid();
    const userRun = `/run/user/${uid}`;
    try {
      const fi = lstatSync(userRun);
      if (fi.isDirectory() && (fi.mode & 0o077) === 0 && fi.uid === uid) {
        let realBase = base;
        try {
          realBase = join(realpathSync(homeDir), baseName);
        } catch {
          // keep base as-is
        }
        const hash8 = createHash('sha256').update(realBase).digest('hex').slice(0, 8);
        const stripped = baseName.startsWith('.') ? baseName.slice(1) : baseName;
        const candidate = join(userRun, `${stripped}-${hash8}`, 'client.sock');
        if (existsSync(candidate)) return candidate;
      }
    } catch {
      // no /run/user/<uid>
    }
  }

  // 2. <base>/run-<hostid>/client.sock (macOS & containers without /run/user)
  try {
    for (const entry of readdirSync(base)) {
      if (!entry.startsWith('run-')) continue;
      const candidate = join(base, entry, 'client.sock');
      if (existsSync(candidate)) return candidate;
    }
  } catch {
    // base not created yet
  }

  // 3. Long-path /tmp fallback: /tmp/.<slug>-<uid>-<hostid>-<hash20>/client.sock
  if (process.platform !== 'win32' && typeof process.getuid === 'function') {
    const uid = process.getuid();
    let realBase = base;
    try {
      realBase = join(realpathSync(homeDir), baseName);
    } catch {
      // keep base as-is
    }
    const hash20 = createHash('sha256').update(realBase).digest('hex').slice(0, 20);
    const prefix = `.${paths.slug}-${uid}-`;
    try {
      for (const entry of readdirSync('/tmp')) {
        if (!entry.startsWith(prefix) || !entry.endsWith(`-${hash20}`)) continue;
        const candidate = join('/tmp', entry, 'client.sock');
        if (existsSync(candidate)) return candidate;
      }
    } catch {
      // ignore
    }
  }

  throw new Error(`client.sock not found for instance ${nodeInstance} under ${homeDir}`);
}

/** Sends a single `socket-owner` JSON command directly to `client.sock`
 * (without DIAL_RELAY_MAGIC) and returns the parsed JSON response. */
export async function callSocketOwner(socketPath: string, req: Record<string, unknown>, timeoutMs = 10_000): Promise<SocketOwnerResponse> {
  const transport = await connectSocket(socketPath, { relayed: false, timeoutMs });
  return new Promise<SocketOwnerResponse>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      transport.close('timeout');
      reject(new Error(`socket-owner command timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    (timer as { unref?: () => void }).unref?.();

    const done = (err: Error | null, res?: SocketOwnerResponse) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      transport.close('done');
      if (err) reject(err);
      else resolve(res!);
    };

    transport.onClose((reason) => done(new Error(`client.sock closed before reply: ${reason}`)));
    transport.lanes.control.onMessage((msg) => {
      try {
        const parsed = JSON.parse(Buffer.from(msg.buffer, msg.byteOffset, msg.byteLength).toString('utf8')) as SocketOwnerResponse;
        if (typeof parsed !== 'object' || parsed === null || typeof parsed.ok !== 'boolean') {
          done(new Error('invalid socket-owner reply'));
          return;
        }
        done(null, parsed);
      } catch (e) {
        done(e instanceof Error ? e : new Error(String(e)));
      }
    });

    const bytes = Buffer.from(JSON.stringify(req), 'utf8');
    transport.lanes.control.send(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
  });
}

/** Registers a device pubkey directly via `client.sock` (`socket-owner`). */
export async function pairOnSocket(
  socketPath: string,
  opts: { pubkey: string; name: string; user?: string; deviceClass?: 'desktop' | 'mobile' },
): Promise<{ hubId: string; pubkey: string; device: PairedDeviceInfo }> {
  const res = await callSocketOwner(socketPath, {
    op: 'pair',
    pubkey: opts.pubkey,
    name: opts.name,
    ...(opts.user ? { user: opts.user } : {}),
    deviceClass: opts.deviceClass ?? 'desktop',
  });
  if (!res.ok) throw new Error(`pair via client.sock failed (${res.error}): ${res.message}`);
  if (!res.device) throw new Error('pair via client.sock returned no device record');
  return { hubId: res.hubId, pubkey: res.pubkey, device: res.device };
}

/** Lists paired devices via `client.sock` (`socket-owner`). */
export async function listDevicesOnSocket(socketPath: string): Promise<{ hubId: string; pubkey: string; devices: PairedDeviceInfo[] }> {
  const res = await callSocketOwner(socketPath, { op: 'devices', action: 'list' });
  if (!res.ok) throw new Error(`devices list via client.sock failed (${res.error}): ${res.message}`);
  return { hubId: res.hubId, pubkey: res.pubkey, devices: res.devices ?? [] };
}

/** Revokes a paired device via `client.sock` (`socket-owner`). */
export async function revokeDeviceOnSocket(socketPath: string, id: string): Promise<{ revoked: string; disconnected: number }> {
  const res = await callSocketOwner(socketPath, { op: 'devices', action: 'revoke', id });
  if (!res.ok) throw new Error(`devices revoke via client.sock failed (${res.error}): ${res.message}`);
  return { revoked: res.revoked ?? id, disconnected: res.disconnected ?? 0 };
}

/** Adapts a client-side hublink L1 `MuxStream` to the desktop bridge `Port` interface. */
class HublinkStreamPort implements Port {
  private readonly stream: MuxStream;
  private readonly maxMessage: number;
  private onMessage?: (data: unknown) => void;
  private onClose?: () => void;
  private readonly pending: unknown[] = [];
  private localClosed = false;
  private remoteClosed = false;
  private closeDelivered = false;

  constructor(stream: MuxStream, maxMessage: number = MAX_MESSAGE) {
    this.stream = stream;
    this.maxMessage = maxMessage;
    stream.onMessage((payload, aux) => this.deliver(aux, payload));
    stream.onEnd(() => this.remoteClose());
    stream.onCancel(() => this.remoteClose());
  }

  post(msg: unknown): void {
    if (this.localClosed || this.remoteClosed) return;
    if (typeof msg === 'string') {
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

function chooseRequestStreamKind(method: string, pathname: string): Extract<StreamKind, 'request' | 'upload' | 'download'> {
  const m = method.toUpperCase();
  if (m === 'POST' && /^\/api\/m\/[^/]+\/(?:upload|p\/files\/(?:upload|write))$/.test(pathname)) return 'upload';
  if (m === 'GET' && /^\/api\/m\/[^/]+\/(?:download|file)$/.test(pathname)) return 'download';
  return 'request';
}

/** Authenticated Noise IK hublink client speaking HTTP requests and WebSocket
 * channels to a headless Hub over its `client.sock`. */
export class HublinkClient {
  private constructor(readonly session: HublinkSession) {}

  static async connect(
    socketPath: string,
    opts: { keyPair: X25519KeyPair; serverPubkeyHex: string; build?: string; handshakeTimeoutMs?: number },
  ): Promise<HublinkClient> {
    const transport = await connectSocket(socketPath, { relayed: true, timeoutMs: opts.handshakeTimeoutMs ?? 15_000 });
    try {
      const session = await openClientSession(transport, {
        hello: {
          proto: { min: HUBLINK_PROTO_VERSION, max: HUBLINK_PROTO_VERSION },
          api: { min: HUBLINK_API_VERSION, max: HUBLINK_API_VERSION },
          caps: [...CLIENT_CAPS],
          build: opts.build ?? 'e2e',
        },
        staticKeyPair: opts.keyPair,
        serverStaticPubKey: new Uint8Array(Buffer.from(opts.serverPubkeyHex, 'hex')),
        handshakeTimeoutMs: opts.handshakeTimeoutMs ?? 15_000,
      });
      if (session.mode !== 'normal') {
        session.close('not_paired');
        throw new Error(`hublink session entered mode=${session.mode}; device is not paired`);
      }
      return new HublinkClient(session);
    } catch (err) {
      transport.close('connect failed');
      throw err;
    }
  }

  get closed(): boolean {
    return this.session.mux.closed;
  }

  /** Sends an HTTP request over the hublink session and returns a Fetch Response. */
  async fetch(method: string, path: string, body?: unknown, extraHeaders?: Record<string, string>): Promise<Response> {
    const target = new URL(path, APP_ORIGIN);
    const headers: [string, string][] = [['host', APP_HOST]];
    let bodyStream: ReadableStream<Uint8Array> | null = null;
    if (body !== undefined && method.toUpperCase() !== 'GET' && method.toUpperCase() !== 'HEAD') {
      const text = typeof body === 'string' ? body : JSON.stringify(body);
      const encoded = new TextEncoder().encode(text);
      bodyStream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoded);
          controller.close();
        },
      });
      if (!extraHeaders || !Object.keys(extraHeaders).some((k) => k.toLowerCase() === 'content-type')) {
        headers.push(['content-type', 'application/json']);
      }
    }
    if (extraHeaders) {
      for (const [k, v] of Object.entries(extraHeaders)) {
        const lower = k.toLowerCase();
        if (lower === 'host' || lower === 'origin') continue;
        headers.push([k, v]);
      }
    }
    const head: RequestHead = {
      method: method.toUpperCase(),
      url: target.href,
      headers,
      body: bodyStream !== null,
    };
    const openPayload = Buffer.from(JSON.stringify({ t: 'request', head }), 'utf8');
    const kind = chooseRequestStreamKind(head.method, target.pathname);
    const stream = this.session.openStream({ kind, payload: openPayload });
    const port = new HublinkStreamPort(stream);
    return await bridgeRequest(port, head, bodyStream);
  }

  /** Sends a JSON API request and parses the response; throws on non-2xx. */
  async api<T = unknown>(method: string, path: string, body?: unknown, extraHeaders?: Record<string, string>): Promise<T> {
    const res = await this.fetch(method, path, body, extraHeaders);
    const text = await res.text();
    if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${text}`);
    return (text ? JSON.parse(text) : undefined) as T;
  }

  /** Opens a WebSocket channel (e.g. `/api/v1/term`, `/ws`) over the hublink session. */
  openChannel(
    path: string,
    on: { open?(): void; message(data: string | Uint8Array): void; close?(code: number, reason: string): void },
  ): ChannelClient {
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
    const stream = this.session.openStream({ kind: 'channel', payload: openPayload });
    const port = new HublinkStreamPort(stream);
    return channelClient(port, on);
  }

  close(reason = 'e2e close'): void {
    this.session.close(reason);
  }
}
