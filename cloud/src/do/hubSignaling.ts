import { getHubPresenceGeneration, setHubOfflineIfGeneration, setHubOnlineWithGeneration } from '../core/directory';
import { routeSignalMessage, sendSignalJson, type SignalingPeerAttachment, type SignalSocketSink } from '../core/signalingProtocol';
import type { SqlDatabase } from '../db/adapter';
import { D1SqlAdapter } from '../db/d1';
import type { DeviceClass, SignalingRole } from '../types';

export const DO_HEADER_HUB_ID = 'x-internal-hub-id';
export const DO_HEADER_ROLE = 'x-internal-role';
export const DO_HEADER_PEER_ID = 'x-internal-peer-id';
export const DO_HEADER_DEVICE_ID = 'x-internal-device-id';
export const DO_HEADER_DEVICE_CLASS = 'x-internal-device-class';
export const DO_HEADER_LEASE_ID = 'x-internal-lease-id';

export const DEFAULT_PRESENCE_CHECK_INTERVAL_MS = 5 * 60 * 1000;

const STORAGE_KEY_PRESENCE = 'hub_presence';

interface PersistedHubPresence {
  hubId: string;
  generation: number;
  online: boolean;
}

export interface HibernatableWebSocket extends WebSocket {
  serializeAttachment(value: unknown): void;
  deserializeAttachment(): unknown;
}

export interface SignalingDOStorage {
  get<T = unknown>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
  delete?(key: string): Promise<boolean>;
  getAlarm?(): Promise<number | null>;
  setAlarm(scheduledTime: number | Date): Promise<void>;
  deleteAlarm(): Promise<void>;
}

export interface SignalingDOState {
  readonly storage: SignalingDOStorage;
  acceptWebSocket(ws: WebSocket, tags?: string[]): void;
  getWebSockets(tag?: string): WebSocket[];
}

export interface HubSignalingDOEnv {
  DB: D1Database;
}

export interface WebSocketPairFactory {
  (): [WebSocket, WebSocket];
}

function defaultCreateWebSocketPair(): [WebSocket, WebSocket] {
  const pair = new WebSocketPair();
  return [pair[0], pair[1]];
}

function toSink(ws: WebSocket): SignalSocketSink | null {
  const hws = ws as HibernatableWebSocket;
  const att = hws.deserializeAttachment?.() as SignalingPeerAttachment | null | undefined;
  if (!att || typeof att !== 'object' || !att.peerId || !att.role) return null;
  return {
    attachment: att,
    send(data: string) {
      ws.send(data);
    },
    close(code?: number, reason?: string) {
      try {
        ws.close(code, reason);
      } catch {
        // Socket may already be closed.
      }
    },
  };
}

/**
 * Per-Hub Hibernatable Durable Object (`HUB_SIGNALING`).
 *
 * Owns the Hub's online presence in D1 (`hub_directory.online` + monotonic
 * `generation`) and relays SDP offers/answers and ICE candidates between
 * authorized single-use ticket holders and the Hub. All connection state is
 * persisted via Cloudflare's Hibernatable WebSocket API (`acceptWebSocket`
 * tags + `serializeAttachment` / `deserializeAttachment`) and DO storage +
 * periodic alarms, so the object can hibernate with zero in-memory state and
 * seamlessly resume when messages, closes, or fallback alarms arrive.
 */
export class HubSignalingDO {
  private readonly ctx: SignalingDOState;
  private readonly db: SqlDatabase;
  private readonly createPair: WebSocketPairFactory;
  private readonly now: () => number;
  private readonly presenceCheckIntervalMs: number;
  private readonly closedSockets = new WeakSet<WebSocket>();
  private presenceQueue: Promise<void> = Promise.resolve();

  constructor(
    ctx: SignalingDOState,
    env: HubSignalingDOEnv,
    options?: {
      createPair?: WebSocketPairFactory;
      now?: () => number;
      presenceCheckIntervalMs?: number;
    },
  ) {
    this.ctx = ctx;
    this.db = new D1SqlAdapter(env.DB);
    this.createPair = options?.createPair ?? defaultCreateWebSocketPair;
    this.now = options?.now ?? (() => Date.now());
    this.presenceCheckIntervalMs = options?.presenceCheckIntervalMs ?? DEFAULT_PRESENCE_CHECK_INTERVAL_MS;
  }

  private runSerializedPresence<T>(task: () => Promise<T>): Promise<T> {
    const next = this.presenceQueue.then(task, task);
    this.presenceQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private getHubSink(): SignalSocketSink | null {
    const hubs = this.ctx.getWebSockets('role:hub');
    for (let i = hubs.length - 1; i >= 0; i--) {
      const sink = toSink(hubs[i]!);
      if (sink) return sink;
    }
    return null;
  }

  private getClientSink(peerId: string): SignalSocketSink | null {
    const matches = this.ctx.getWebSockets(`peer:${peerId}`);
    for (const ws of matches) {
      const sink = toSink(ws);
      if (sink && sink.attachment.role === 'client') return sink;
    }
    return null;
  }

  private getAllClientSinks(): SignalSocketSink[] {
    const out: SignalSocketSink[] = [];
    for (const ws of this.ctx.getWebSockets('role:client')) {
      const sink = toSink(ws);
      if (sink) out.push(sink);
    }
    return out;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === 'GET' && url.pathname === '/status') {
      const hubOnline = this.getHubSink() !== null;
      const clients = this.getAllClientSinks().map((s) => ({
        peerId: s.attachment.peerId,
        deviceId: s.attachment.deviceId,
        deviceClass: s.attachment.deviceClass,
        leaseId: s.attachment.leaseId,
        connectedAt: s.attachment.connectedAt,
      }));
      return new Response(JSON.stringify({ hubOnline, clientCount: clients.length, clients }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (request.method === 'POST' && url.pathname === '/revoke-device') {
      const body = (await request.json()) as { deviceId?: string };
      if (!body.deviceId) {
        return new Response(JSON.stringify({ error: 'missing_device_id' }), { status: 400 });
      }
      const revokedCount = this.disconnectDevice(body.deviceId);
      return new Response(JSON.stringify({ ok: true, revokedSockets: revokedCount }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (request.method === 'POST' && url.pathname === '/revoke-hub') {
      const body = (await request.json().catch(() => ({}))) as { reason?: string };
      const reason = typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim() : 'account_disabled';
      const revokedCount = await this.disconnectAll(reason);
      return new Response(JSON.stringify({ ok: true, revokedSockets: revokedCount }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (request.method === 'GET' && url.pathname === '/connect') {
      const upgrade = request.headers.get('upgrade');
      if (!upgrade || upgrade.toLowerCase() !== 'websocket') {
        return new Response(JSON.stringify({ error: 'upgrade_required' }), { status: 426 });
      }

      const hubId = request.headers.get(DO_HEADER_HUB_ID);
      const role = request.headers.get(DO_HEADER_ROLE) as SignalingRole | null;
      const peerId = request.headers.get(DO_HEADER_PEER_ID);
      const deviceId = request.headers.get(DO_HEADER_DEVICE_ID) || null;
      const deviceClass = (request.headers.get(DO_HEADER_DEVICE_CLASS) as DeviceClass | null) || null;
      const leaseId = request.headers.get(DO_HEADER_LEASE_ID) || null;

      if (!hubId || !peerId || (role !== 'hub' && role !== 'client')) {
        return new Response(JSON.stringify({ error: 'invalid_peer_metadata' }), { status: 400 });
      }

      const tags = [`role:${role}`, `peer:${peerId}`];
      if (deviceId) tags.push(`device:${deviceId}`);

      if (role === 'hub') {
        const { client, server, connectedAt } = await this.runSerializedPresence(async () => {
          const connectNow = this.now();
          const stored = await this.ctx.storage.get<PersistedHubPresence>(STORAGE_KEY_PRESENCE);
          const baseGen =
            stored && typeof stored.generation === 'number' && Number.isFinite(stored.generation) && stored.generation >= 0
              ? stored.generation
              : await getHubPresenceGeneration(this.db, hubId);
          const nextGen = baseGen + 1;

          await setHubOnlineWithGeneration(this.db, hubId, nextGen, connectNow);
          await this.ctx.storage.put<PersistedHubPresence>(STORAGE_KEY_PRESENCE, {
            hubId,
            generation: nextGen,
            online: true,
          });
          await this.ctx.storage.setAlarm(connectNow + this.presenceCheckIntervalMs);

          // Supersede any stale hub connection cleanly before registering the new one.
          for (const existing of this.ctx.getWebSockets('role:hub')) {
            try {
              existing.close(4001, 'superseded');
            } catch {
              // ignore
            }
          }

          const [pairClient, pairServer] = this.createPair();
          const attachment: SignalingPeerAttachment = {
            hubId,
            role,
            peerId,
            deviceId,
            deviceClass,
            leaseId,
            connectedAt: connectNow,
            generation: nextGen,
          };
          this.ctx.acceptWebSocket(pairServer, tags);
          (pairServer as HibernatableWebSocket).serializeAttachment(attachment);

          return { client: pairClient, server: pairServer, connectedAt: connectNow };
        });

        sendSignalJson(server, {
          type: 'welcome',
          hubId,
          role,
          peerId,
          deviceId,
          hubOnline: true,
          ts: connectedAt,
        });

        // Inform connected clients that the Hub is online and tell the Hub about waiting clients.
        for (const clientSink of this.getAllClientSinks()) {
          sendSignalJson(clientSink, { type: 'presence', hubId, online: true, ts: connectedAt });
          sendSignalJson(server, {
            type: 'peer_joined',
            hubId,
            peerId: clientSink.attachment.peerId,
            deviceId: clientSink.attachment.deviceId,
            deviceClass: clientSink.attachment.deviceClass,
            leaseId: clientSink.attachment.leaseId,
            ts: connectedAt,
          });
        }

        const init = { status: 101, webSocket: client } as ResponseInit & { webSocket: WebSocket };
        return new Response(null, init);
      }

      const now = this.now();
      const [client, server] = this.createPair();
      const attachment: SignalingPeerAttachment = {
        hubId,
        role,
        peerId,
        deviceId,
        deviceClass,
        leaseId,
        connectedAt: now,
      };

      this.ctx.acceptWebSocket(server, tags);
      (server as HibernatableWebSocket).serializeAttachment(attachment);

      const hubSink = this.getHubSink();
      sendSignalJson(server, {
        type: 'welcome',
        hubId,
        role,
        peerId,
        deviceId,
        hubOnline: hubSink !== null,
        ts: now,
      });

      if (hubSink) {
        sendSignalJson(hubSink, {
          type: 'peer_joined',
          hubId,
          peerId,
          deviceId,
          deviceClass,
          leaseId,
          ts: now,
        });
      }

      const init = { status: 101, webSocket: client } as ResponseInit & { webSocket: WebSocket };
      return new Response(null, init);
    }

    return new Response(JSON.stringify({ error: 'not_found' }), { status: 404 });
  }

  async disconnectAll(reason = 'account_disabled'): Promise<number> {
    return this.runSerializedPresence(async () => {
      const sockets = this.ctx.getWebSockets();
      let count = 0;
      let fallbackHub: { hubId: string; generation: number } | null = null;
      for (const ws of sockets) {
        const sink = toSink(ws);
        if (sink?.attachment.role === 'hub' && sink.attachment.hubId) {
          fallbackHub = { hubId: sink.attachment.hubId, generation: sink.attachment.generation ?? 0 };
        }
        sendSignalJson(ws, { type: 'revoked', reason });
        try {
          ws.close(4003, reason);
        } catch {
          // ignore
        }
        count++;
      }
      const now = this.now();
      const stored = await this.ctx.storage.get<PersistedHubPresence>(STORAGE_KEY_PRESENCE);
      if (stored?.online) {
        await setHubOfflineIfGeneration(this.db, stored.hubId, stored.generation, now);
        await this.ctx.storage.put<PersistedHubPresence>(STORAGE_KEY_PRESENCE, {
          ...stored,
          online: false,
        });
      } else if (!stored && fallbackHub) {
        // Pre-upgrade hub socket accepted before STORAGE_KEY_PRESENCE existed (generation 0).
        await setHubOfflineIfGeneration(this.db, fallbackHub.hubId, fallbackHub.generation, now);
        await this.ctx.storage.put<PersistedHubPresence>(STORAGE_KEY_PRESENCE, {
          hubId: fallbackHub.hubId,
          generation: fallbackHub.generation,
          online: false,
        });
      }
      await this.ctx.storage.deleteAlarm();
      return count;
    });
  }

  disconnectDevice(deviceId: string): number {
    const now = this.now();
    const targets = this.ctx.getWebSockets(`device:${deviceId}`);
    const hubSink = this.getHubSink();
    let count = 0;

    for (const ws of targets) {
      const sink = toSink(ws);
      sendSignalJson(ws, { type: 'revoked', reason: 'device_revoked' });
      try {
        ws.close(4003, 'device_revoked');
      } catch {
        // ignore
      }
      if (sink && hubSink) {
        sendSignalJson(hubSink, {
          type: 'peer_left',
          hubId: sink.attachment.hubId,
          peerId: sink.attachment.peerId,
          deviceId: sink.attachment.deviceId,
          reason: 'device_revoked',
          ts: now,
        });
      }
      count++;
    }
    // Always notify the Hub even if the client's signaling WS already closed while P2P WebRTC stayed open.
    if (hubSink) {
      sendSignalJson(hubSink, { type: 'revoked', deviceId, reason: 'device_revoked' });
    }
    return count;
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const sender = toSink(ws);
    if (!sender) {
      sendSignalJson(ws, { type: 'error', code: 'uninitialized_peer', message: 'Peer metadata missing' });
      try {
        ws.close(4002, 'uninitialized_peer');
      } catch {
        // ignore
      }
      return;
    }

    routeSignalMessage({
      sender,
      raw: message,
      getHubSocket: () => this.getHubSink(),
      getClientSocket: (peerId) => this.getClientSink(peerId),
      now: this.now(),
    });
  }

  async webSocketClose(ws: WebSocket, _code: number, reason: string, _wasClean: boolean): Promise<void> {
    await this.handleSocketGone(ws, reason || 'closed');
  }

  async webSocketError(ws: WebSocket, _error: unknown): Promise<void> {
    await this.handleSocketGone(ws, 'error');
  }

  async alarm(): Promise<void> {
    await this.runSerializedPresence(async () => {
      const now = this.now();
      const activeHubs = this.ctx.getWebSockets('role:hub');
      if (activeHubs.length > 0) {
        // Hub signaling socket is still live (even after >1h without heartbeats):
        // keep it online and reschedule the next periodic fallback check.
        await this.ctx.storage.setAlarm(now + this.presenceCheckIntervalMs);
        return;
      }

      const stored = await this.ctx.storage.get<PersistedHubPresence>(STORAGE_KEY_PRESENCE);
      if (!stored || !stored.online) return;

      await setHubOfflineIfGeneration(this.db, stored.hubId, stored.generation, now);
      await this.ctx.storage.put<PersistedHubPresence>(STORAGE_KEY_PRESENCE, {
        ...stored,
        online: false,
      });

      for (const clientSink of this.getAllClientSinks()) {
        sendSignalJson(clientSink, {
          type: 'presence',
          hubId: stored.hubId,
          online: false,
          ts: now,
        });
      }
    });
  }

  private async handleSocketGone(ws: WebSocket, reason: string): Promise<void> {
    if (this.closedSockets.has(ws)) return;
    this.closedSockets.add(ws);

    const sink = toSink(ws);
    if (!sink) return;

    if (sink.attachment.role === 'hub') {
      await this.runSerializedPresence(async () => {
        const now = this.now();
        // Only go offline if no newer hub socket is still active.
        const remainingHubs = this.ctx.getWebSockets('role:hub').filter((other) => other !== ws);
        if (remainingHubs.length > 0) return;

        const stored = await this.ctx.storage.get<PersistedHubPresence>(STORAGE_KEY_PRESENCE);
        const generation = sink.attachment.generation ?? 0;

        // If a newer connection generation was already issued (e.g. immediate reconnect),
        // do not clobber its online state or cancel its alarm.
        if (stored && stored.generation !== generation) {
          return;
        }

        await setHubOfflineIfGeneration(this.db, sink.attachment.hubId, generation, now);
        await this.ctx.storage.put<PersistedHubPresence>(STORAGE_KEY_PRESENCE, {
          hubId: sink.attachment.hubId,
          generation,
          online: false,
        });
        await this.ctx.storage.deleteAlarm();

        for (const clientSink of this.getAllClientSinks()) {
          sendSignalJson(clientSink, {
            type: 'presence',
            hubId: sink.attachment.hubId,
            online: false,
            ts: now,
          });
        }
      });
      return;
    }

    const now = this.now();
    const hubSink = this.getHubSink();
    if (hubSink) {
      sendSignalJson(hubSink, {
        type: 'peer_left',
        hubId: sink.attachment.hubId,
        peerId: sink.attachment.peerId,
        deviceId: sink.attachment.deviceId,
        reason,
        ts: now,
      });
    }
  }
}
