import { existsSync, statSync } from 'node:fs';
import { join, normalize, resolve } from 'node:path';
import type { Server, ServerWebSocket } from 'bun';
import { createCloudApp, errorResponse } from '../src/app';
import { DEFAULT_VAPID_SUBJECT, NAME } from '../src/brand';
import { randomString } from '../src/core/crypto';
import { setHubOnlinePresence } from '../src/core/directory';
import { deliverPushJob, generateVapidKeyPair } from '../src/core/push';
import { redeemSignalingTicket } from '../src/core/signaling';
import { routeSignalMessage, sendSignalJson, type SignalingPeerAttachment, type SignalSocketSink } from '../src/core/signalingProtocol';
import { hasActiveAdmin } from '../src/core/users';
import { applyLocalMigrations, pruneExpiredRecords } from '../src/db/migrations';
import { BunSqliteAdapter } from '../src/db/sqlite';
import { CloudError, type CloudConfig, type CloudServiceContext, type FetchLike, type PushRelayPayload } from '../src/types';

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
  /** Directory containing built SPA assets (defaults to `cloud/web/dist` if present). */
  webDistDir?: string | null;
  /** Optional config overrides. */
  config?: Partial<CloudConfig>;
  /** Injectable clock for deterministic testing. */
  now?: () => number;
  /** Custom fetch for OIDC / Web Push delivery (defaults to local capture sink for push, real fetch for loopback OIDC). */
  fetchImpl?: FetchLike;
  /** Enable local-only /_debug/pushes helper (default false). */
  enableDebugEndpoints?: boolean;
}

export interface LocalCloudServerHandle {
  server: Server<SignalingPeerAttachment>;
  url: string;
  wsUrl: string;
  db: BunSqliteAdapter;
  ctx: CloudServiceContext;
  appSecret: string;
  bootstrapSecret: string | undefined;
  capturedPushes: CapturedPushRequest[];
  pendingPushJobs: Promise<void>[];
  flushPushQueue(): Promise<void>;
  close(): Promise<void>;
}

interface HubRoom {
  hub: ServerWebSocket<SignalingPeerAttachment> | null;
  clients: Map<string, ServerWebSocket<SignalingPeerAttachment>>;
}

const DEFAULT_LOCAL_CORS_ORIGINS = ['http://127.0.0.1:5175', 'http://127.0.0.1:5174', 'http://localhost:5175', 'http://localhost:5174'];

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

function isApiPath(pathname: string): boolean {
  return pathname === '/health' || pathname === '/api' || pathname.startsWith('/api/') || pathname === '/v1' || pathname.startsWith('/v1/');
}

const PORTAL_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; object-src 'none'";

function applyPortalSecurityHeaders(headers: Headers, isHttps: boolean): void {
  headers.set('Content-Security-Policy', PORTAL_CSP);
  headers.set('X-Frame-Options', 'DENY');
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Referrer-Policy', 'no-referrer');
  if (isHttps) {
    headers.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
}

function serveStaticSpa(webDistDir: string, pathname: string, isHttps: boolean): Response | null {
  if (!existsSync(webDistDir)) return null;
  const rel = normalize(pathname)
    .replace(/^(\.\.[/\\])+/, '')
    .replace(/^\/+/, '');
  const candidate = resolve(webDistDir, rel || 'index.html');
  if (candidate.startsWith(webDistDir) && existsSync(candidate) && statSync(candidate).isFile()) {
    const file = Bun.file(candidate);
    const headers = new Headers();
    applyPortalSecurityHeaders(headers, isHttps);
    if (pathname.startsWith('/assets/')) {
      headers.set('Cache-Control', 'public, max-age=31536000, immutable');
    } else if (rel === '' || rel === 'index.html') {
      headers.set('Cache-Control', 'no-cache');
    }
    return new Response(file, { headers });
  }

  // SPA fallback to index.html for client-side routes.
  const indexPath = join(webDistDir, 'index.html');
  if (existsSync(indexPath) && statSync(indexPath).isFile()) {
    const headers = new Headers({ 'Cache-Control': 'no-cache' });
    applyPortalSecurityHeaders(headers, isHttps);
    return new Response(Bun.file(indexPath), { headers });
  }
  return null;
}

/**
 * Starts the local Veldr Cloud server on Bun + SQLite (`bun:sqlite`) running
 * the exact same Hono app (`src/app.ts`) and signaling protocol as the
 * Cloudflare Worker, plus optional static serving of `cloud/web/dist`.
 */
export async function startLocalCloudServer(options: LocalCloudServerOptions = {}): Promise<LocalCloudServerHandle> {
  const db = new BunSqliteAdapter(options.dbPath ?? ':memory:');
  await applyLocalMigrations(db);

  const nowFn = options.now ?? (() => Date.now());
  const vapid = options.config?.vapid ?? (await generateVapidKeyPair(DEFAULT_VAPID_SUBJECT));

  const appSecret = options.config?.appSecret || process.env.APP_SECRET || randomString(48);
  const adminExists = await hasActiveAdmin(db);
  const bootstrapSecret = options.config?.bootstrapSecret ?? process.env.BOOTSTRAP_SECRET ?? (adminExists ? undefined : randomString(24));

  const envCors = (process.env.CORS_ALLOWED_ORIGINS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const mergedAllowedOrigins = Array.from(new Set([...DEFAULT_LOCAL_CORS_ORIGINS, ...envCors, ...(options.config?.allowedOrigins ?? [])]));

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
    // Allow real loopback requests (e.g. local mock OIDC server on 127.0.0.1 / localhost).
    try {
      const parsed = new URL(url);
      if (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost') {
        return fetch(input, init);
      }
    } catch {
      // fall through to local push capture sink
    }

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
    turnSharedSecret: process.env.TURN_SHARED_SECRET || 'local-debug-turn-secret',
    turnUrls: ['turn:127.0.0.1:3478?transport=udp', 'turns:127.0.0.1:5349?transport=tcp'],
    turnHmacAlgorithm: 'SHA-1',
    secureCookies: false,
    allowInsecurePushEndpoints: false,
    allowLoopbackOidc: true,
    ...options.config,
    appSecret: options.config?.appSecret ?? appSecret,
    bootstrapSecret: options.config?.bootstrapSecret ?? bootstrapSecret,
    allowedOrigins: mergedAllowedOrigins,
    vapid,
  };

  const ctx: CloudServiceContext = {
    db,
    config,
    now: nowFn,
    fetchImpl: options.fetchImpl ?? defaultLocalFetch,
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
          // Always notify the Hub even if the client's signaling WS already closed while P2P WebRTC stayed open.
          if (room.hub) {
            sendSignalJson(room.hub, { type: 'revoked', deviceId, reason: 'device_revoked' });
          }
        }
      },
      async revokeHub(hubId: string, reason = 'account_disabled') {
        const room = rooms.get(hubId);
        if (!room) return;
        if (room.hub) {
          sendSignalJson(room.hub, { type: 'revoked', reason });
          room.hub.close(4003, reason);
          room.hub = null;
        }
        for (const [peerId, ws] of room.clients.entries()) {
          sendSignalJson(ws, { type: 'revoked', reason });
          ws.close(4003, reason);
          room.clients.delete(peerId);
        }
        rooms.delete(hubId);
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

  const app = createCloudApp();
  const webDistDir = options.webDistDir === null ? null : resolve(options.webDistDir ?? new URL('../web/dist', import.meta.url).pathname);
  const hostname = options.hostname ?? '127.0.0.1';
  const port = options.port ?? 0;

  const server = Bun.serve<SignalingPeerAttachment>({
    hostname,
    port,
    async fetch(request, srv) {
      const url = new URL(request.url);
      const path = url.pathname.replace(/\/+$/, '') || '/';

      if (options.enableDebugEndpoints && request.method === 'GET' && path === '/_debug/pushes') {
        return Response.json({
          count: capturedPushes.length,
          pushes: capturedPushes.map((p) => ({
            url: p.url,
            headers: p.headers,
            bodyLength: p.body.byteLength,
            receivedAt: p.receivedAt,
          })),
        });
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

      // Serve portal SPA static files for non-API GET/HEAD paths when cloud/web/dist exists.
      if (webDistDir && (request.method === 'GET' || request.method === 'HEAD') && !isApiPath(path)) {
        const staticRes = serveStaticSpa(webDistDir, url.pathname, url.protocol === 'https:');
        if (staticRes) return staticRes;
      }

      return app.fetch(request, {
        ctx,
        waitUntil: (p) => {
          void p.catch((err) => console.error(`[${NAME}-cloud:local] background task failed:`, err));
        },
      });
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
    appSecret,
    bootstrapSecret,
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
    hostname: process.env.HOST ?? '127.0.0.1',
    port,
    dbPath,
    enableDebugEndpoints: true,
  });
  console.log(`[${NAME}-cloud:local] listening on ${handle.url} (ws: ${handle.wsUrl}, db: ${dbPath})`);
  if (!(await hasActiveAdmin(handle.db)) && handle.bootstrapSecret) {
    console.log(`\n  No admin yet. Open ${handle.url}/setup with BOOTSTRAP_SECRET:\n\n      ${handle.bootstrapSecret}\n`);
  }

  const pruneTimer = setInterval(() => {
    void pruneExpiredRecords(handle.db, Date.now()).catch((err) => {
      console.error(`[${NAME}-cloud:local] retention sweep failed:`, err);
    });
  }, 15 * 60_000);
  pruneTimer.unref();

  const shutdown = async () => {
    clearInterval(pruneTimer);
    await handle.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
