import { existsSync, statSync } from 'node:fs';
import { join, normalize, resolve } from 'node:path';
import type { Server, ServerWebSocket } from 'bun';
import { createCloudApp, errorResponse } from '../src/app';
import { DEFAULT_VAPID_SUBJECT, NAME } from '../src/brand';
import { randomString } from '../src/core/crypto';
import { deliverPushJob, generateVapidKeyPair } from '../src/core/push';
import { redeemSignalingTicket } from '../src/core/signaling';
import { hasActiveAdmin } from '../src/core/users';
import { applyLocalMigrations, pruneExpiredRecords } from '../src/db/migrations';
import { BunSqliteAdapter, createD1Shim } from '../src/db/sqlite';
import {
  DO_HEADER_DEVICE_CLASS,
  DO_HEADER_DEVICE_ID,
  DO_HEADER_HUB_ID,
  DO_HEADER_LEASE_ID,
  DO_HEADER_PEER_ID,
  DO_HEADER_ROLE,
  HubSignalingDO,
  type SignalingDOState,
  type SignalingDOStorage,
} from '../src/do/hubSignaling';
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

interface LocalSignalWsData {
  hubId: string;
  serverWs: BunBridgedWebSocket;
}

export interface LocalCloudServerHandle {
  server: Server<LocalSignalWsData>;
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

const DEFAULT_LOCAL_CORS_ORIGINS = ['http://127.0.0.1:5175', 'http://127.0.0.1:5174', 'http://localhost:5175', 'http://localhost:5174'];
const MAX_TIMEOUT_MS = 2_147_483_647;

/**
 * Bridges a Bun `ServerWebSocket` onto the Hibernatable WebSocket interface
 * expected by `HubSignalingDO`, so local dev and tests execute the exact same
 * Durable Object code path (presence generation, alarm fallback, relay, kicks)
 * as the deployed Cloudflare Worker.
 */
class BunBridgedWebSocket {
  private bunWs: ServerWebSocket<LocalSignalWsData> | null = null;
  private pendingSends: string[] = [];
  private pendingClose: { code?: number; reason?: string } | null = null;
  private serializedAttachment: string | null = null;
  closed = false;
  closedByServer = false;
  onRemove?: () => void;

  attach(bunWs: ServerWebSocket<LocalSignalWsData>): void {
    this.bunWs = bunWs;
    for (const msg of this.pendingSends) {
      try {
        bunWs.send(msg);
      } catch {
        break;
      }
    }
    this.pendingSends = [];
    if (this.pendingClose) {
      const { code, reason } = this.pendingClose;
      this.pendingClose = null;
      try {
        bunWs.close(code, reason);
      } catch {
        // Socket may already be closing.
      }
    }
  }

  send(data: string | ArrayBuffer): void {
    if (this.closed) throw new Error('socket_closed');
    const text = typeof data === 'string' ? data : new TextDecoder().decode(new Uint8Array(data));
    if (this.bunWs) {
      this.bunWs.send(text);
    } else {
      this.pendingSends.push(text);
    }
  }

  close(code?: number, reason?: string): void {
    if (this.closed) return;
    this.closed = true;
    this.closedByServer = true;
    this.onRemove?.();
    if (this.bunWs) {
      try {
        this.bunWs.close(code, reason);
      } catch {
        // Socket may already be closed.
      }
    } else {
      this.pendingClose = { code, reason };
    }
  }

  markPeerClosed(): void {
    if (this.closed) return;
    this.closed = true;
    this.onRemove?.();
  }

  serializeAttachment(value: unknown): void {
    this.serializedAttachment = JSON.stringify(value);
  }

  deserializeAttachment(): unknown {
    return this.serializedAttachment ? JSON.parse(this.serializedAttachment) : null;
  }
}

class LocalDurableObjectState implements SignalingDOState {
  private readonly entries: Array<{ ws: BunBridgedWebSocket; tags: Set<string> }> = [];
  private readonly store = new Map<string, string>();
  private alarmTime: number | null = null;
  private alarmTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly nowFn: () => number;
  private onAlarmFire: (() => void) | null = null;

  readonly storage: SignalingDOStorage;

  constructor(nowFn: () => number) {
    this.nowFn = nowFn;
    this.storage = {
      get: async <T = unknown>(key: string): Promise<T | undefined> => {
        const raw = this.store.get(key);
        return raw === undefined ? undefined : (JSON.parse(raw) as T);
      },
      put: async <T>(key: string, value: T): Promise<void> => {
        this.store.set(key, JSON.stringify(value));
      },
      delete: async (key: string): Promise<boolean> => {
        return this.store.delete(key);
      },
      getAlarm: async (): Promise<number | null> => {
        return this.alarmTime;
      },
      setAlarm: async (scheduledTime: number | Date): Promise<void> => {
        this.clearTimer();
        const ts = scheduledTime instanceof Date ? scheduledTime.getTime() : scheduledTime;
        this.alarmTime = ts;
        const delayMs = Math.min(MAX_TIMEOUT_MS, Math.max(0, ts - this.nowFn()));
        this.alarmTimer = setTimeout(() => {
          this.alarmTimer = null;
          this.alarmTime = null;
          this.onAlarmFire?.();
        }, delayMs);
        if (typeof this.alarmTimer === 'object' && 'unref' in this.alarmTimer) {
          this.alarmTimer.unref();
        }
      },
      deleteAlarm: async (): Promise<void> => {
        this.clearTimer();
        this.alarmTime = null;
      },
    };
  }

  setAlarmHandler(handler: () => void): void {
    this.onAlarmFire = handler;
  }

  clearTimer(): void {
    if (this.alarmTimer !== null) {
      clearTimeout(this.alarmTimer);
      this.alarmTimer = null;
    }
  }

  acceptWebSocket(ws: WebSocket, tags: string[] = []): void {
    const bridged = ws as unknown as BunBridgedWebSocket;
    const entry = { ws: bridged, tags: new Set(tags) };
    this.entries.push(entry);
    bridged.onRemove = () => {
      const idx = this.entries.indexOf(entry);
      if (idx >= 0) this.entries.splice(idx, 1);
    };
  }

  getWebSockets(tag?: string): WebSocket[] {
    return this.entries.filter((e) => !e.ws.closed && (!tag || e.tags.has(tag))).map((e) => e.ws as unknown as WebSocket);
  }
}

interface LocalHubDOEntry {
  state: LocalDurableObjectState;
  doInstance: HubSignalingDO;
  connectLock: Promise<void>;
  onPairCreated: ((ws: BunBridgedWebSocket) => void) | null;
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
 * the exact same Hono app (`src/app.ts`) and `HubSignalingDO` as the
 * Cloudflare Worker, plus optional static serving of `cloud/web/dist`.
 */
export async function startLocalCloudServer(options: LocalCloudServerOptions = {}): Promise<LocalCloudServerHandle> {
  const db = new BunSqliteAdapter(options.dbPath ?? ':memory:');
  await applyLocalMigrations(db);
  const d1 = createD1Shim(db);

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
  const pendingDoTasks = new Set<Promise<void>>();
  const hubDOs = new Map<string, LocalHubDOEntry>();
  let closing = false;

  const trackDoTask = (task: Promise<unknown>): void => {
    const wrapped = task
      .then(
        () => undefined,
        (err) => {
          if (!closing) {
            console.error(`[${NAME}-cloud:local] signaling DO task failed:`, err);
          }
        },
      )
      .finally(() => {
        pendingDoTasks.delete(wrapped);
      });
    pendingDoTasks.add(wrapped);
  };

  const getHubDO = (hubId: string): LocalHubDOEntry => {
    let entry = hubDOs.get(hubId);
    if (!entry) {
      const state = new LocalDurableObjectState(nowFn);
      const created: LocalHubDOEntry = {
        state,
        doInstance: null as unknown as HubSignalingDO,
        connectLock: Promise.resolve(),
        onPairCreated: null,
      };
      created.doInstance = new HubSignalingDO(
        state,
        { DB: d1 },
        {
          now: nowFn,
          createPair: () => {
            const client = new BunBridgedWebSocket();
            const serverWs = new BunBridgedWebSocket();
            created.onPairCreated?.(serverWs);
            return [client as unknown as WebSocket, serverWs as unknown as WebSocket];
          },
        },
      );
      state.setAlarmHandler(() => {
        if (!closing) {
          trackDoTask(created.doInstance.alarm());
        }
      });
      hubDOs.set(hubId, created);
      entry = created;
    }
    return entry;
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
        await Promise.all(
          hubIds.map(async (hubId) => {
            const entry = hubDOs.get(hubId);
            if (!entry) return;
            await entry.doInstance.fetch(
              new Request('https://hub-signaling.internal/revoke-device', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ deviceId }),
              }),
            );
          }),
        );
      },
      async revokeHub(hubId: string, reason = 'account_disabled') {
        const entry = hubDOs.get(hubId);
        if (!entry) return;
        await entry.doInstance.fetch(
          new Request('https://hub-signaling.internal/revoke-hub', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ reason }),
          }),
        );
      },
      async getHubStatus(hubId: string) {
        const entry = hubDOs.get(hubId);
        if (!entry) return { hubOnline: false, clientCount: 0 };
        const res = await entry.doInstance.fetch(new Request('https://hub-signaling.internal/status', { method: 'GET' }));
        if (!res.ok) return { hubOnline: false, clientCount: 0 };
        const json = (await res.json()) as { hubOnline?: boolean; clientCount?: number };
        return { hubOnline: Boolean(json.hubOnline), clientCount: Number(json.clientCount ?? 0) };
      },
    },
  };

  const app = createCloudApp();
  const webDistDir = options.webDistDir === null ? null : resolve(options.webDistDir ?? new URL('../web/dist', import.meta.url).pathname);
  const hostname = options.hostname ?? '127.0.0.1';
  const port = options.port ?? 0;

  const server = Bun.serve<LocalSignalWsData>({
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

      // Signaling WebSocket upgrade: /v1/signal/:hubId -> HubSignalingDO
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

          const internalHeaders = new Headers();
          internalHeaders.set('Upgrade', 'websocket');
          internalHeaders.set(DO_HEADER_HUB_ID, peer.hubId);
          internalHeaders.set(DO_HEADER_ROLE, peer.role);
          internalHeaders.set(DO_HEADER_PEER_ID, peer.peerId);
          if (peer.deviceId) internalHeaders.set(DO_HEADER_DEVICE_ID, peer.deviceId);
          if (peer.deviceClass) internalHeaders.set(DO_HEADER_DEVICE_CLASS, peer.deviceClass);
          if (peer.leaseId) internalHeaders.set(DO_HEADER_LEASE_ID, peer.leaseId);

          const entry = getHubDO(peer.hubId);
          const prevLock = entry.connectLock;
          let releaseLock!: () => void;
          entry.connectLock = new Promise<void>((resolveLock) => {
            releaseLock = resolveLock;
          });
          await prevLock;

          let serverWs: BunBridgedWebSocket | null = null;
          let doRes: Response;
          entry.onPairCreated = (ws) => {
            serverWs = ws;
          };
          try {
            doRes = await entry.doInstance.fetch(
              new Request('https://hub-signaling.internal/connect', {
                method: 'GET',
                headers: internalHeaders,
              }),
            );
          } finally {
            entry.onPairCreated = null;
            releaseLock();
          }

          if (doRes.status !== 101 || !serverWs) {
            return doRes;
          }

          const acceptedServerWs: BunBridgedWebSocket = serverWs;
          const ok = srv.upgrade(request, { data: { hubId: peer.hubId, serverWs: acceptedServerWs } });
          if (!ok) {
            acceptedServerWs.markPeerClosed();
            await entry.doInstance.webSocketClose(acceptedServerWs as unknown as WebSocket, 1011, 'upgrade_failed', false);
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
        ws.data.serverWs.attach(ws);
      },
      message(ws, message) {
        const entry = hubDOs.get(ws.data.hubId);
        if (!entry) return;
        const payload: string | ArrayBuffer =
          typeof message === 'string' ? message : message.buffer.slice(message.byteOffset, message.byteOffset + message.byteLength);
        trackDoTask(entry.doInstance.webSocketMessage(ws.data.serverWs as unknown as WebSocket, payload));
      },
      close(ws, code, reason) {
        const { hubId, serverWs } = ws.data;
        if (serverWs.closedByServer) return;
        serverWs.markPeerClosed();
        if (closing) return;
        const entry = hubDOs.get(hubId);
        if (!entry) return;
        trackDoTask(entry.doInstance.webSocketClose(serverWs as unknown as WebSocket, code, reason, code === 1000));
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
      closing = true;
      for (const entry of hubDOs.values()) {
        entry.state.clearTimer();
        for (const ws of entry.state.getWebSockets()) {
          ws.close(1001, 'server_shutdown');
        }
      }
      hubDOs.clear();
      server.stop(true);
      await Promise.allSettled([...pendingPushJobs, ...pendingDoTasks]);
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
