// @state cloud-presence | Registered hub and signaling generation | reconnect, close, disconnect or alarm | reconcile socket attachments with the durable generation | retire replaced sockets and cancel the final alarm | Signaling object and Cloud directory
// @state-input cloud-directory | Reclaiming presence must advance the current account's directory generation
import { claimHubPresence, setHubOfflineIfGeneration } from '../core/directory';
import type { RedeemedSignalingPeer } from '../core/signaling';
import { routeSignalMessage, sendSignalJson, type SignalingPeerAttachment, type SignalSocketSink } from '../core/signalingProtocol';
import type { SqlDatabase } from '../db/adapter';
import { D1SqlAdapter } from '../db/d1';
import type { DeviceClass, SignalingRole } from '../types';

export const DO_HEADER_HUB_ID = 'x-internal-hub-id';
export const DO_HEADER_ACCOUNT_ID = 'x-internal-account-id';
export const DO_HEADER_ROLE = 'x-internal-role';
export const DO_HEADER_PEER_ID = 'x-internal-peer-id';
export const DO_HEADER_DEVICE_ID = 'x-internal-device-id';
export const DO_HEADER_DEVICE_CLASS = 'x-internal-device-class';
export const DO_HEADER_LEASE_ID = 'x-internal-lease-id';

/** Start with fresh headers. Only the redeemed ticket can set the peer. */
export function signalingUpgrade(peer: RedeemedSignalingPeer) {
  const headers = new Headers({
    Upgrade: 'websocket',
    [DO_HEADER_ACCOUNT_ID]: peer.accountId,
    [DO_HEADER_HUB_ID]: peer.hubId,
    [DO_HEADER_ROLE]: peer.role,
    [DO_HEADER_PEER_ID]: peer.peerId,
  });
  if (peer.deviceId) headers.set(DO_HEADER_DEVICE_ID, peer.deviceId);
  if (peer.deviceClass) headers.set(DO_HEADER_DEVICE_CLASS, peer.deviceClass);
  if (peer.leaseId) headers.set(DO_HEADER_LEASE_ID, peer.leaseId);
  return new Request('https://hub-signaling.internal/connect', { headers });
}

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

  private isOpen(ws: WebSocket): boolean {
    return !this.closedSockets.has(ws) && (typeof ws.readyState !== 'number' || ws.readyState === 1);
  }

  private openSocket(ws: WebSocket): SignalSocketSink | null {
    return this.isOpen(ws) ? toSink(ws) : null;
  }

  private currentHub(sink: SignalSocketSink, stored: PersistedHubPresence | undefined): boolean {
    const a = sink.attachment;
    return a.role === 'hub' && (!stored || (stored.online && a.hubId === stored.hubId && (a.generation ?? 0) === stored.generation));
  }

  private getActiveHubSinks(stored: PersistedHubPresence | undefined, exclude?: WebSocket): SignalSocketSink[] {
    const out: SignalSocketSink[] = [];
    for (const ws of this.ctx.getWebSockets('role:hub')) {
      if (ws === exclude) continue;
      const sink = this.openSocket(ws);
      if (sink && this.currentHub(sink, stored)) out.push(sink);
    }
    return out;
  }

  private getHubSink(stored: PersistedHubPresence | undefined): SignalSocketSink | null {
    let best: SignalSocketSink | null = null;
    for (const sink of this.getActiveHubSinks(stored)) {
      if (!best || (sink.attachment.generation ?? 0) >= (best.attachment.generation ?? 0)) {
        best = sink;
      }
    }
    return best;
  }

  private getClientSink(peerId: string): SignalSocketSink | null {
    const matches = this.ctx.getWebSockets(`peer:${peerId}`);
    for (const ws of matches) {
      const sink = this.openSocket(ws);
      if (sink && sink.attachment.role === 'client') return sink;
    }
    return null;
  }

  private getAllClientSinks(): SignalSocketSink[] {
    const out: SignalSocketSink[] = [];
    for (const ws of this.ctx.getWebSockets('role:client')) {
      const sink = this.openSocket(ws);
      if (sink) out.push(sink);
    }
    return out;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === 'GET' && url.pathname === '/status') {
      const stored = await this.ctx.storage.get<PersistedHubPresence>(STORAGE_KEY_PRESENCE);
      const hubOnline = this.getHubSink(stored) !== null;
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
      const revokedCount = await this.disconnectDevice(body.deviceId);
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
        const accountId = request.headers.get(DO_HEADER_ACCOUNT_ID);
        if (!accountId) return Response.json({ error: 'invalid_peer_metadata' }, { status: 400 });
        const opened = await this.runSerializedPresence(async () => {
          const connectNow = this.now();
          const stored = await this.ctx.storage.get<PersistedHubPresence>(STORAGE_KEY_PRESENCE);
          const baseGen = stored && Number.isSafeInteger(stored.generation) && stored.generation >= 0 ? stored.generation : 0;
          const nextGen = await claimHubPresence(this.db, hubId, accountId, baseGen, connectNow);
          if (nextGen === undefined) return;
          await this.ctx.storage.put<PersistedHubPresence>(STORAGE_KEY_PRESENCE, {
            hubId,
            generation: nextGen,
            online: true,
          });
          await this.ctx.storage.setAlarm(connectNow + this.presenceCheckIntervalMs);

          // Supersede any stale hub connection cleanly before registering the new one.
          // Record it in closedSockets immediately so a lingering CLOSING socket can
          // never keep the hub ghost-online or intercept routed messages.
          for (const existing of this.ctx.getWebSockets('role:hub')) {
            this.closedSockets.add(existing);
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
        if (!opened) return Response.json({ error: 'hub_unpublished' }, { status: 403 });
        const { client, server, connectedAt } = opened;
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

      const stored = await this.ctx.storage.get<PersistedHubPresence>(STORAGE_KEY_PRESENCE);
      const hubSink = this.getHubSink(stored);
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
        this.closedSockets.add(ws);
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

  async disconnectDevice(deviceId: string): Promise<number> {
    const stored = await this.ctx.storage.get<PersistedHubPresence>(STORAGE_KEY_PRESENCE);
    const now = this.now();
    const targets = this.ctx.getWebSockets(`device:${deviceId}`);
    const hubSink = this.getHubSink(stored);
    let count = 0;

    for (const ws of targets) {
      const sink = toSink(ws);
      this.closedSockets.add(ws);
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
    // A queued message can outlive its connection and even the DO instance.
    // Check the persisted generation in the same order as reconnects and closes.
    await this.runSerializedPresence(async () => {
      const stored = await this.ctx.storage.get<PersistedHubPresence>(STORAGE_KEY_PRESENCE);
      if (!this.isOpen(ws)) return;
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

      if (sender.attachment.role === 'hub' && !this.currentHub(sender, stored)) return;
      routeSignalMessage({
        sender,
        raw: message,
        getHubSocket: () => this.getHubSink(stored),
        getClientSocket: (peerId) => this.getClientSink(peerId),
        now: this.now(),
      });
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
      const stored = await this.ctx.storage.get<PersistedHubPresence>(STORAGE_KEY_PRESENCE);
      const activeHubs = this.getActiveHubSinks(stored);
      if (activeHubs.length > 0) {
        // Hub signaling socket is still live (even after >1h without heartbeats):
        // keep it online and reschedule the next periodic fallback check.
        await this.ctx.storage.setAlarm(now + this.presenceCheckIntervalMs);
        return;
      }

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
        const stored = await this.ctx.storage.get<PersistedHubPresence>(STORAGE_KEY_PRESENCE);
        const generation = sink.attachment.generation ?? 0;

        // Only stay online if another live hub socket of at least the current
        // generation is still active (never count lingering superseded sockets).
        const remainingHubs = this.getActiveHubSinks(stored, ws);
        if (remainingHubs.length > 0) return;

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
    const stored = await this.ctx.storage.get<PersistedHubPresence>(STORAGE_KEY_PRESENCE);
    const hubSink = this.getHubSink(stored);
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
