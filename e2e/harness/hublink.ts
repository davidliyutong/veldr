// The harness uses the same direct commands as the CLI, then connects as a paired device.
import { callSocketOwner } from '../../backend/kernel/hublink/socket-client.ts';
import type { PairedDevice as PairedDeviceInfo } from '../../packages/hub-contract/src/remote.ts';
export type { PairedDeviceInfo };
import {
  bridgeRequest,
  bytesStream,
  channelClient,
  classifyHttpStreamKind,
  HublinkStreamPort,
  type ChannelClient,
  type ChannelHead,
  type RequestHead,
} from '../../backend/shared/proto/hublink/bridge';
import {
  connectSocket,
  generateX25519KeyPair,
  HUBLINK_API_VERSION,
  HUBLINK_PROTO_VERSION,
  openClientSession,
  type HublinkSession,
  type X25519KeyPair,
} from '../../backend/shared/proto/hublink/index';
import { paths } from './paths';

export { generateX25519KeyPair, type ChannelClient, type HublinkSession, type X25519KeyPair };

const APP_HOST = `${paths.slug}.localhost`;
const APP_ORIGIN = `https://${APP_HOST}`;

const CLIENT_CAPS = ['forward.stream', 'pairing.request', 'vault.proof'] as const;

/** Registers a device pubkey directly via `client.sock` (`socket-owner`). */
export async function pairOnSocket(
  socketPath: string,
  opts: { pubkey: string; name: string; deviceClass?: 'desktop' | 'mobile' },
): Promise<{ hubId: string; pubkey: string; device: PairedDeviceInfo }> {
  const res = await callSocketOwner(socketPath, {
    op: 'pair',
    pubkey: opts.pubkey,
    name: opts.name,
    deviceClass: opts.deviceClass ?? 'desktop',
  });
  if (!res.ok) throw new Error(`pair via client.sock failed (${res.error}): ${res.message}`);
  return { hubId: res.hubId, pubkey: res.pubkey, device: res.device };
}

/** Lists paired devices via `client.sock` (`socket-owner`). */
export async function listDevicesOnSocket(socketPath: string): Promise<{ hubId: string; pubkey: string; devices: PairedDeviceInfo[] }> {
  const res = await callSocketOwner(socketPath, { op: 'devices', action: 'list' });
  if (!res.ok) throw new Error(`devices list via client.sock failed (${res.error}): ${res.message}`);
  return { hubId: res.hubId, pubkey: res.pubkey, devices: res.devices };
}

/** Revokes a paired device via `client.sock` (`socket-owner`). */
export async function revokeDeviceOnSocket(socketPath: string, id: string): Promise<{ revoked: string; disconnected: number }> {
  const res = await callSocketOwner(socketPath, { op: 'devices', action: 'revoke', id });
  if (!res.ok) throw new Error(`devices revoke via client.sock failed (${res.error}): ${res.message}`);
  return { revoked: res.revoked, disconnected: res.disconnected };
}

/** Authenticated Noise IK hublink client speaking HTTP requests and WebSocket
 * channels to a headless Hub over its `client.sock`. */
export class HublinkClient {
  readonly session: HublinkSession;

  private constructor(session: HublinkSession) {
    this.session = session;
  }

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
      const encoded = body instanceof Uint8Array ? body : new TextEncoder().encode(typeof body === 'string' ? body : JSON.stringify(body));
      bodyStream = bytesStream(encoded);
      if (!(body instanceof Uint8Array) && (!extraHeaders || !Object.keys(extraHeaders).some((k) => k.toLowerCase() === 'content-type'))) {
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
    const kind = classifyHttpStreamKind(head.method, target.pathname);
    const stream = this.session.openStream({ kind, payload: openPayload });
    const port = new HublinkStreamPort('client', stream);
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
    const port = new HublinkStreamPort('client', stream);
    return channelClient(port, on);
  }

  close(reason = 'e2e close'): void {
    this.session.close(reason);
  }
}
