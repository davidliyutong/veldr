import { createCloudApp, errorResponse } from './app';
import { DEFAULT_VAPID_SUBJECT } from './brand';
import { setHubOnlinePresence } from './core/directory';
import { deliverPushJob } from './core/push';
import { DEFAULT_CLOUDFLARE_STUN_URL, redeemSignalingTicket } from './core/signaling';
import { D1SqlAdapter } from './db/adapter';
import { pruneExpiredRecords } from './db/retention';
import {
  DO_HEADER_DEVICE_CLASS,
  DO_HEADER_DEVICE_ID,
  DO_HEADER_HUB_ID,
  DO_HEADER_LEASE_ID,
  DO_HEADER_PEER_ID,
  DO_HEADER_ROLE,
  HubSignalingDO,
} from './do/hubSignaling';
import { CloudError, type CloudConfig, type CloudServiceContext, type FetchLike, type PushRelayPayload, type VapidConfig } from './types';

export { HubSignalingDO };

export interface WorkerEnv {
  DB: D1Database;
  HUB_SIGNALING: DurableObjectNamespace;
  PUSH_QUEUE?: Queue<PushRelayPayload>;
  ASSETS?: Fetcher;
  APP_SECRET: string;
  BOOTSTRAP_SECRET?: string;
  PUBLIC_URL?: string;
  COOKIE_DOMAIN?: string;
  CORS_ALLOWED_ORIGINS?: string;
  TURN_SHARED_SECRET?: string;
  TURN_URLS?: string;
  TURN_HMAC_ALG?: 'SHA-1' | 'SHA-256';
  STUN_URLS?: string;
  CF_TURN_KEY_ID?: string;
  CF_TURN_API_TOKEN?: string;
  VAPID_SUBJECT?: string;
  VAPID_PUBLIC_KEY?: string;
  VAPID_PRIVATE_KEY_JWK?: string;
}

export interface WorkerTestOverrides {
  now?: () => number;
  fetchImpl?: FetchLike;
  waitUntil?: (p: Promise<unknown>) => void;
}

const workerApp = createCloudApp();

function parseVapidConfig(env: WorkerEnv): VapidConfig | undefined {
  if (!env.VAPID_PUBLIC_KEY || !env.VAPID_PRIVATE_KEY_JWK) return undefined;
  return {
    subject: env.VAPID_SUBJECT || DEFAULT_VAPID_SUBJECT,
    publicKey: env.VAPID_PUBLIC_KEY,
    privateKeyJwk: JSON.parse(env.VAPID_PRIVATE_KEY_JWK) as JsonWebKey,
  };
}

export function buildWorkerConfig(env: WorkerEnv): CloudConfig {
  const turnUrls = (env.TURN_URLS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const rawStun = env.STUN_URLS?.trim();
  const stunUrls =
    rawStun === undefined
      ? [DEFAULT_CLOUDFLARE_STUN_URL]
      : rawStun.toLowerCase() === 'none' || rawStun === ''
        ? []
        : rawStun
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean);
  const allowedOrigins = (env.CORS_ALLOWED_ORIGINS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  return {
    appSecret: env.APP_SECRET || '',
    bootstrapSecret: env.BOOTSTRAP_SECRET || undefined,
    publicUrl: env.PUBLIC_URL || undefined,
    stunUrls,
    turnSharedSecret: env.TURN_SHARED_SECRET || undefined,
    turnUrls,
    turnHmacAlgorithm: env.TURN_HMAC_ALG === 'SHA-256' ? 'SHA-256' : 'SHA-1',
    cfTurnKeyId: env.CF_TURN_KEY_ID?.trim() || undefined,
    cfTurnApiToken: env.CF_TURN_API_TOKEN?.trim() || undefined,
    cookieDomain: env.COOKIE_DOMAIN || undefined,
    allowedOrigins: allowedOrigins.length > 0 ? allowedOrigins : undefined,
    vapid: parseVapidConfig(env),
    allowInsecurePushEndpoints: false,
    allowLoopbackOidc: false,
  };
}

/**
 * Workers-safe `fetch` wrapper that emulates `redirect: 'error'` via
 * `redirect: 'manual'` + explicit 3xx rejection. Earlier Workers compatibility
 * dates throw `TypeError` on `redirect: 'error'`, which would break Cloudflare
 * Realtime TURN, OIDC, and Web Push outbound requests before leaving the edge.
 */
export function createWorkerFetch(baseFetch: FetchLike = (input, init) => fetch(input, init)): FetchLike {
  return async (input, init) => {
    if (init?.redirect !== 'error') {
      return baseFetch(input, init);
    }
    const res = await baseFetch(input, { ...init, redirect: 'manual' });
    if (res.status >= 300 && res.status < 400) {
      throw new TypeError(`Unexpected HTTP redirect (${res.status}) while redirect mode is 'error'`);
    }
    return res;
  };
}

export function buildWorkerServiceContext(env: WorkerEnv, overrides?: WorkerTestOverrides): CloudServiceContext {
  const fetchImpl: FetchLike = overrides?.fetchImpl ?? createWorkerFetch();
  const db = new D1SqlAdapter(env.DB);
  const config = buildWorkerConfig(env);

  const serviceCtx: CloudServiceContext = {
    db,
    config,
    now: overrides?.now ?? (() => Date.now()),
    fetchImpl,
    pushQueue: {
      async enqueue(payload: PushRelayPayload) {
        if (env.PUSH_QUEUE) {
          await env.PUSH_QUEUE.send(payload);
          return;
        }
        // Fallback for self-hosted Workers deployments without Cloudflare Queues enabled.
        const delivery = deliverPushJob(serviceCtx, payload).then(
          () => undefined,
          () => undefined,
        );
        if (overrides?.waitUntil) {
          overrides.waitUntil(delivery);
        } else {
          await delivery;
        }
      },
    },
    signalingNotifier: {
      async revokeDevice(deviceId: string, hubIds: string[]) {
        await Promise.all(
          hubIds.map(async (hubId) => {
            const stub = env.HUB_SIGNALING.get(env.HUB_SIGNALING.idFromName(hubId));
            await stub.fetch('https://hub-signaling.internal/revoke-device', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ deviceId }),
            });
          }),
        );
      },
      async revokeHub(hubId: string, reason = 'account_disabled') {
        const stub = env.HUB_SIGNALING.get(env.HUB_SIGNALING.idFromName(hubId));
        await stub.fetch('https://hub-signaling.internal/revoke-hub', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ reason }),
        });
      },
      async getHubStatus(hubId: string) {
        const stub = env.HUB_SIGNALING.get(env.HUB_SIGNALING.idFromName(hubId));
        const res = await stub.fetch('https://hub-signaling.internal/status', { method: 'GET' });
        if (!res.ok) return { hubOnline: false, clientCount: 0 };
        const json = (await res.json()) as { hubOnline?: boolean; clientCount?: number };
        return { hubOnline: Boolean(json.hubOnline), clientCount: Number(json.clientCount ?? 0) };
      },
    },
  };

  return serviceCtx;
}

async function handleSignalingUpgrade(request: Request, env: WorkerEnv, serviceCtx: CloudServiceContext, hubId: string): Promise<Response> {
  const upgrade = request.headers.get('upgrade');
  if (!upgrade || upgrade.toLowerCase() !== 'websocket') {
    throw new CloudError(426, 'upgrade_required', 'WebSocket upgrade required');
  }

  const url = new URL(request.url);
  const ticket = url.searchParams.get('ticket') || request.headers.get('x-signaling-ticket') || '';
  const peer = await redeemSignalingTicket(serviceCtx, { hubId, ticket });

  if (peer.role === 'hub') {
    await setHubOnlinePresence(serviceCtx.db, hubId, true, serviceCtx.now());
  }

  const stub = env.HUB_SIGNALING.get(env.HUB_SIGNALING.idFromName(hubId));
  const internalHeaders = new Headers();
  internalHeaders.set('Upgrade', 'websocket');
  internalHeaders.set(DO_HEADER_HUB_ID, peer.hubId);
  internalHeaders.set(DO_HEADER_ROLE, peer.role);
  internalHeaders.set(DO_HEADER_PEER_ID, peer.peerId);
  if (peer.deviceId) internalHeaders.set(DO_HEADER_DEVICE_ID, peer.deviceId);
  if (peer.deviceClass) internalHeaders.set(DO_HEADER_DEVICE_CLASS, peer.deviceClass);
  if (peer.leaseId) internalHeaders.set(DO_HEADER_LEASE_ID, peer.leaseId);

  return stub.fetch(
    new Request('https://hub-signaling.internal/connect', {
      method: 'GET',
      headers: internalHeaders,
    }),
  );
}

function isWorkerApiPath(pathname: string): boolean {
  return pathname === '/health' || pathname === '/api' || pathname.startsWith('/api/') || pathname === '/v1' || pathname.startsWith('/v1/');
}

export async function handleWorkerFetch(
  request: Request,
  env: WorkerEnv,
  overrides?: WorkerTestOverrides,
  executionCtx?: ExecutionContext,
): Promise<Response> {
  const waitUntil = overrides?.waitUntil ?? (executionCtx ? (p: Promise<unknown>) => executionCtx.waitUntil(p) : undefined);
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, '') || '/';

  if (env.ASSETS && !isWorkerApiPath(path)) {
    return env.ASSETS.fetch(request);
  }

  const serviceCtx = buildWorkerServiceContext(env, { ...overrides, waitUntil });
  try {
    const signalMatch = /^\/v1\/signal\/([A-Za-z0-9_-]+)$/.exec(path);
    if (request.method === 'GET' && signalMatch) {
      return await handleSignalingUpgrade(request, env, serviceCtx, signalMatch[1]!);
    }
    return await workerApp.fetch(request, { ctx: serviceCtx, waitUntil }, executionCtx);
  } catch (err) {
    return errorResponse(request, serviceCtx, err);
  }
}

export async function handleWorkerPushQueue(
  batch: MessageBatch<PushRelayPayload>,
  env: WorkerEnv,
  overrides?: WorkerTestOverrides,
): Promise<void> {
  const serviceCtx = buildWorkerServiceContext(env, overrides);
  for (const msg of batch.messages) {
    try {
      const outcome = await deliverPushJob(serviceCtx, msg.body);
      if (outcome.retryable) {
        msg.retry();
      } else {
        msg.ack();
      }
    } catch {
      msg.retry();
    }
  }
}

export async function handleWorkerScheduled(env: WorkerEnv, overrides?: WorkerTestOverrides): Promise<void> {
  const db = new D1SqlAdapter(env.DB);
  const now = overrides?.now ? overrides.now() : Date.now();
  await pruneExpiredRecords(db, now);
}

export default {
  async fetch(request: Request, env: WorkerEnv, ctx: ExecutionContext): Promise<Response> {
    return handleWorkerFetch(request, env, undefined, ctx);
  },

  async queue(batch: MessageBatch<PushRelayPayload>, env: WorkerEnv, _ctx: ExecutionContext): Promise<void> {
    await handleWorkerPushQueue(batch, env);
  },

  async scheduled(_event: ScheduledEvent, env: WorkerEnv, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(handleWorkerScheduled(env));
  },
};
