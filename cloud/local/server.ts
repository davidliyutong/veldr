import type { Server, ServerWebSocket } from 'bun';
import { DEFAULT_VAPID_SUBJECT, DEVICE_VERIFY_URL, NAME } from '../src/brand';
import { setHubOnlinePresence } from '../src/core/directory';
import { deliverPushJob, generateVapidKeyPair } from '../src/core/push';
import { errorResponse, handleCloudHttpRequest } from '../src/core/router';
import { redeemSignalingTicket } from '../src/core/signaling';
import { routeSignalMessage, sendSignalJson, type SignalingPeerAttachment, type SignalSocketSink } from '../src/core/signalingProtocol';
import { applyLocalMigrations } from '../src/db/migrations';
import { BunSqliteAdapter } from '../src/db/sqlite';
import {
  CloudError,
  type CloudConfig,
  type CloudServiceContext,
  type FetchLike,
  type OtpEmailMessage,
  type PushRelayPayload,
} from '../src/types';

export interface CapturedPushRequest {
  url: string;
  headers: Record<string, string>;
  body: Uint8Array;
  receivedAt: number;
}

export interface LocalCloudServerOptions {
  /** Loopback bind address (defaults to 127.0.0.1). */
  hostname?: string;
  /** Port to listen on (0 picks an ephemeral free port). */
  port?: number;
  /** SQLite file path or ':memory:' (default). */
  dbPath?: string;
  /** Optional config overrides. */
  config?: Partial<CloudConfig>;
  /** Injectable clock for deterministic testing. */
  now?: () => number;
  /** Custom fetch for OIDC / Web Push delivery (defaults to local capture sink). */
  fetchImpl?: FetchLike;
  /** Enable local-only /_debug/last-otp helper for standalone CLI debugging (default false). */
  enableDebugEndpoints?: boolean;
  /** Print OTP codes to stdout when running as a standalone local dev server. */
  logOtpToConsole?: boolean;
}

export interface LocalCloudServerHandle {
  server: Server<SignalingPeerAttachment>;
  url: string;
  wsUrl: string;
  db: BunSqliteAdapter;
  ctx: CloudServiceContext;
  capturedEmails: OtpEmailMessage[];
  capturedPushes: CapturedPushRequest[];
  pendingPushJobs: Promise<void>[];
  flushPushQueue(): Promise<void>;
  close(): Promise<void>;
}

interface HubRoom {
  hub: ServerWebSocket<SignalingPeerAttachment> | null;
  clients: Map<string, ServerWebSocket<SignalingPeerAttachment>>;
}

function wrapBunWs(ws: ServerWebSocket<SignalingPeerAttachment>): SignalSocketSink {
  return {
    attachment: ws.data,
    send(data: string) {
      ws.send(data);
    },
    close(code?: number, reason?: string) {
      ws.close(code, reason);
    },
  };
}

/**
 * Starts the local debug signaling, account, directory, pairing, lease, and push
 * relay server on Bun against local SQLite (`bun:sqlite`).
 *
 * Uses the exact same `src/core/` logic and HTTP/WS protocols as the Cloudflare
 * Worker so everything can be verified locally before Worker deployment.
 */
export async function startLocalCloudServer(options: LocalCloudServerOptions = {}): Promise<LocalCloudServerHandle> {
  const db = new BunSqliteAdapter(options.dbPath ?? ':memory:');
  await applyLocalMigrations(db);

  const nowFn = options.now ?? (() => Date.now());
  const vapid = options.config?.vapid ?? (await generateVapidKeyPair(DEFAULT_VAPID_SUBJECT));

  const capturedEmails: OtpEmailMessage[] = [];
  const capturedPushes: CapturedPushRequest[] = [];
  const pendingPushJobs: Promise<void>[] = [];
  const rooms = new Map<string, HubRoom>();

  const getRoom = (hubId: string): HubRoom => {
    let room = rooms.get(hubId);
    if (!room) {
      room = { hub: null, clients: new Map() };
      rooms.set(hubId, room);
    }
    return room;
  };

  const defaultLocalFetch: FetchLike = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const headers: Record<string, string> = {};
    if (init?.headers) {
      if (init.headers instanceof Headers) {
        init.headers.forEach((v, k) => {
          headers[k.toLowerCase()] = v;
        });
      } else if (Array.isArray(init.headers)) {
        for (const [k, v] of init.headers) {
          headers[k.toLowerCase()] = v;
        }
      } else {
        for (const [k, v] of Object.entries(init.headers)) {
          headers[k.toLowerCase()] = String(v);
        }
      }
    }
    let bodyBytes = new Uint8Array(0);
    if (init?.body instanceof Uint8Array) {
      bodyBytes = new Uint8Array(init.body);
    } else if (init?.body instanceof ArrayBuffer) {
      bodyBytes = new Uint8Array(init.body);
    } else if (typeof init?.body === 'string') {
      bodyBytes = new TextEncoder().encode(init.body);
    }
    capturedPushes.push({ url, headers, body: bodyBytes, receivedAt: nowFn() });
    return new Response(null, { status: 201 });
  };

  const config: CloudConfig = {
    otpPepper: 'local-debug-otp-pepper',
    turnSharedSecret: 'local-debug-turn-secret',
    turnUrls: ['turn:127.0.0.1:3478?transport=udp', 'turns:127.0.0.1:5349?transport=tcp'],
    turnHmacAlgorithm: 'SHA-1',
    deviceVerifyUrl: DEVICE_VERIFY_URL,
    secureCookies: true,
    allowInsecurePushEndpoints: false,
    ...options.config,
    vapid,
  };

  const ctx: CloudServiceContext = {
    db,
    config,
    now: nowFn,
    fetchImpl: options.fetchImpl ?? defaultLocalFetch,
    sendOtpEmail: async (msg) => {
      capturedEmails.push(msg);
      if (options.logOtpToConsole) {
        console.log(`[${NAME}-cloud:local] OTP for ${msg.email}: ${msg.code}`);
      }
    },
    pushQueue: {
      async enqueue(payload: PushRelayPayload) {
        const job = deliverPushJob(ctx, payload).then(
          () => undefined,
          () => undefined,
        );
        pendingPushJobs.push(job);
        await job;
      },
    },
    signalingNotifier: {
      async revokeDevice(deviceId: string, hubIds: string[]) {
        const now = nowFn();
        for (const hubId of hubIds) {
          const room = rooms.get(hubId);
          if (!room) continue;
          for (const [peerId, ws] of room.clients.entries()) {
            if (ws.data.deviceId !== deviceId) continue;
            sendSignalJson(ws, { type: 'revoked', reason: 'device_revoked' });
            ws.close(4003, 'device_revoked');
            room.clients.delete(peerId);
            if (room.hub) {
              sendSignalJson(room.hub, {
                type: 'peer_left',
                hubId,
                peerId,
                deviceId,
                reason: 'device_revoked',
                ts: now,
              });
            }
          }
        }
      },
      async getHubStatus(hubId: string) {
        const room = rooms.get(hubId);
        return {
          hubOnline: Boolean(room?.hub),
          clientCount: room?.clients.size ?? 0,
        };
      },
    },
  };

  const hostname = options.hostname ?? '127.0.0.1';
  const port = options.port ?? 0;

  const server = Bun.serve<SignalingPeerAttachment>({
    hostname,
    port,
    async fetch(request, srv) {
      const url = new URL(request.url);
      const path = url.pathname.replace(/\/+$/, '') || '/';

      // Local-only standalone CLI debug helper (never exposed in Worker).
      if (options.enableDebugEndpoints && request.method === 'GET' && path === '/_debug/last-otp') {
        const email = (url.searchParams.get('email') ?? '').trim().toLowerCase();
        const found = [...capturedEmails].reverse().find((e) => e.email === email);
        if (!found) {
          return new Response(JSON.stringify({ error: 'otp_not_found' }), {
            status: 404,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify(found), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      if (options.enableDebugEndpoints && request.method === 'GET' && path === '/_debug/pushes') {
        return new Response(
          JSON.stringify({
            count: capturedPushes.length,
            pushes: capturedPushes.map((p) => ({
              url: p.url,
              headers: p.headers,
              bodyLength: p.body.byteLength,
              receivedAt: p.receivedAt,
            })),
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      // Signaling WebSocket upgrade: /v1/signal/:hubId
      const signalMatch = /^\/v1\/signal\/([A-Za-z0-9_-]+)$/.exec(path);
      if (request.method === 'GET' && signalMatch) {
        try {
          const upgrade = request.headers.get('upgrade');
          if (!upgrade || upgrade.toLowerCase() !== 'websocket') {
            throw new CloudError(426, 'upgrade_required', 'WebSocket upgrade required');
          }
          const hubId = signalMatch[1]!;
          const ticket = url.searchParams.get('ticket') || request.headers.get('x-signaling-ticket') || '';
          const peer = await redeemSignalingTicket(ctx, { hubId, ticket });
          const attachment: SignalingPeerAttachment = {
            hubId: peer.hubId,
            role: peer.role,
            peerId: peer.peerId,
            deviceId: peer.deviceId,
            deviceClass: peer.deviceClass,
            leaseId: peer.leaseId,
            connectedAt: nowFn(),
          };
          const ok = srv.upgrade(request, { data: attachment });
          if (!ok) {
            throw new CloudError(500, 'upgrade_failed', 'WebSocket upgrade failed');
          }
          return undefined;
        } catch (err) {
          return errorResponse(request, ctx, err);
        }
      }

      return handleCloudHttpRequest(request, ctx);
    },
    websocket: {
      open(ws) {
        const now = nowFn();
        const att = ws.data;
        const room = getRoom(att.hubId);

        if (att.role === 'hub') {
          if (room.hub && room.hub !== ws) {
            room.hub.close(4001, 'superseded');
          }
          room.hub = ws;
          void setHubOnlinePresence(db, att.hubId, true, now);
          sendSignalJson(ws, {
            type: 'welcome',
            hubId: att.hubId,
            role: 'hub',
            peerId: att.peerId,
            deviceId: null,
            hubOnline: true,
            ts: now,
          });
          for (const clientWs of room.clients.values()) {
            sendSignalJson(clientWs, { type: 'presence', hubId: att.hubId, online: true, ts: now });
            sendSignalJson(ws, {
              type: 'peer_joined',
              hubId: att.hubId,
              peerId: clientWs.data.peerId,
              deviceId: clientWs.data.deviceId,
              deviceClass: clientWs.data.deviceClass,
              leaseId: clientWs.data.leaseId,
              ts: now,
            });
          }
        } else {
          room.clients.set(att.peerId, ws);
          sendSignalJson(ws, {
            type: 'welcome',
            hubId: att.hubId,
            role: 'client',
            peerId: att.peerId,
            deviceId: att.deviceId,
            hubOnline: room.hub !== null,
            ts: now,
          });
          if (room.hub) {
            sendSignalJson(room.hub, {
              type: 'peer_joined',
              hubId: att.hubId,
              peerId: att.peerId,
              deviceId: att.deviceId,
              deviceClass: att.deviceClass,
              leaseId: att.leaseId,
              ts: now,
            });
          }
        }
      },
      message(ws, message) {
        const room = getRoom(ws.data.hubId);
        routeSignalMessage({
          sender: wrapBunWs(ws),
          raw: message,
          getHubSocket: () => (room.hub ? wrapBunWs(room.hub) : null),
          getClientSocket: (peerId) => {
            const c = room.clients.get(peerId);
            return c ? wrapBunWs(c) : null;
          },
          now: nowFn(),
        });
      },
      close(ws, _code, reason) {
        const now = nowFn();
        const att = ws.data;
        const room = rooms.get(att.hubId);
        if (!room) return;

        if (att.role === 'hub') {
          if (room.hub === ws) {
            room.hub = null;
            void setHubOnlinePresence(db, att.hubId, false, now);
            for (const clientWs of room.clients.values()) {
              sendSignalJson(clientWs, { type: 'presence', hubId: att.hubId, online: false, ts: now });
            }
          }
        } else if (room.clients.get(att.peerId) === ws) {
          room.clients.delete(att.peerId);
          if (room.hub) {
            sendSignalJson(room.hub, {
              type: 'peer_left',
              hubId: att.hubId,
              peerId: att.peerId,
              deviceId: att.deviceId,
              reason: reason || 'closed',
              ts: now,
            });
          }
        }

        if (!room.hub && room.clients.size === 0) {
          rooms.delete(att.hubId);
        }
      },
    },
  });

  const url = `http://${server.hostname}:${server.port}`;
  const wsUrl = `ws://${server.hostname}:${server.port}`;

  return {
    server,
    url,
    wsUrl,
    db,
    ctx,
    capturedEmails,
    capturedPushes,
    pendingPushJobs,
    async flushPushQueue() {
      await Promise.allSettled(pendingPushJobs);
    },
    async close() {
      for (const room of rooms.values()) {
        room.hub?.close(1001, 'server_shutdown');
        for (const c of room.clients.values()) c.close(1001, 'server_shutdown');
      }
      rooms.clear();
      server.stop(true);
      await Promise.allSettled(pendingPushJobs);
      db.close();
    },
  };
}

if (import.meta.main) {
  const port = Number(process.env.PORT ?? 8787);
  const dbPath = process.env.CLOUD_DB_PATH ?? ':memory:';
  const handle = await startLocalCloudServer({
    hostname: '127.0.0.1',
    port,
    dbPath,
    enableDebugEndpoints: true,
    logOtpToConsole: true,
  });
  console.log(`[${NAME}-cloud:local] listening on ${handle.url} (ws: ${handle.wsUrl}, db: ${dbPath})`);

  const shutdown = async () => {
    await handle.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
