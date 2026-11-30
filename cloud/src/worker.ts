import { DEFAULT_VAPID_SUBJECT, DEVICE_VERIFY_URL } from './brand';
import { setHubOnlinePresence } from './core/directory';
import { deliverPushJob } from './core/push';
import { errorResponse, handleCloudHttpRequest } from './core/router';
import { redeemSignalingTicket } from './core/signaling';
import { D1SqlAdapter } from './db/adapter';
import {
  DO_HEADER_DEVICE_CLASS,
  DO_HEADER_DEVICE_ID,
  DO_HEADER_HUB_ID,
  DO_HEADER_LEASE_ID,
  DO_HEADER_PEER_ID,
  DO_HEADER_ROLE,
  HubSignalingDO,
} from './do/hubSignaling';
import {
  CloudError,
  type CloudConfig,
  type CloudServiceContext,
  type FetchLike,
  type OidcProviderConfig,
  type OtpEmailMessage,
  type PushRelayPayload,
  type VapidConfig,
} from './types';

export { HubSignalingDO };

export interface WorkerEnv {
  DB: D1Database;
  HUB_SIGNALING: DurableObjectNamespace;
  PUSH_QUEUE: Queue<PushRelayPayload>;
  OTP_PEPPER: string;
  TURN_SHARED_SECRET: string;
  TURN_URLS?: string;
  TURN_HMAC_ALG?: 'SHA-1' | 'SHA-256';
  DEVICE_VERIFY_URL?: string;
  COOKIE_DOMAIN?: string;
  CORS_ALLOWED_ORIGINS?: string;
  OIDC_PROVIDERS_JSON?: string;
  VAPID_SUBJECT?: string;
  VAPID_PUBLIC_KEY?: string;
  VAPID_PRIVATE_KEY_JWK?: string;
  EMAIL_WEBHOOK_URL?: string;
  EMAIL_WEBHOOK_TOKEN?: string;
}

export interface WorkerTestOverrides {
  now?: () => number;
  fetchImpl?: FetchLike;
  sendOtpEmail?: (msg: OtpEmailMessage) => Promise<void>;
}

function parseOidcProviders(raw?: string): Record<string, OidcProviderConfig> | undefined {
  if (!raw?.trim()) return undefined;
  const parsed = JSON.parse(raw) as Record<string, OidcProviderConfig>;
  return parsed;
}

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
  const allowedOrigins = (env.CORS_ALLOWED_ORIGINS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  return {
    otpPepper: env.OTP_PEPPER,
    turnSharedSecret: env.TURN_SHARED_SECRET,
    turnUrls,
    turnHmacAlgorithm: env.TURN_HMAC_ALG === 'SHA-256' ? 'SHA-256' : 'SHA-1',
    deviceVerifyUrl: env.DEVICE_VERIFY_URL || DEVICE_VERIFY_URL,
    secureCookies: true,
    cookieDomain: env.COOKIE_DOMAIN || undefined,
    allowedOrigins: allowedOrigins.length > 0 ? allowedOrigins : undefined,
    oidcProviders: parseOidcProviders(env.OIDC_PROVIDERS_JSON),
    vapid: parseVapidConfig(env),
    allowInsecurePushEndpoints: false,
  };
}

function createEmailSender(env: WorkerEnv, fetchImpl: FetchLike): (msg: OtpEmailMessage) => Promise<void> {
  return async (msg) => {
    if (!env.EMAIL_WEBHOOK_URL) {
      throw new CloudError(500, 'email_delivery_not_configured', 'OTP email delivery webhook is not configured');
    }
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (env.EMAIL_WEBHOOK_TOKEN) {
      headers.Authorization = `Bearer ${env.EMAIL_WEBHOOK_TOKEN}`;
    }
    const res = await fetchImpl(env.EMAIL_WEBHOOK_URL, {
      method: 'POST',
      headers,
      body: JSON.stringify(msg),
    });
    if (!res.ok) {
      throw new CloudError(502, 'email_delivery_failed', `OTP email delivery failed (${res.status})`);
    }
  };
}

export function buildWorkerServiceContext(env: WorkerEnv, overrides?: WorkerTestOverrides): CloudServiceContext {
  const fetchImpl: FetchLike = overrides?.fetchImpl ?? ((input, init) => fetch(input, init));
  const db = new D1SqlAdapter(env.DB);
  const config = buildWorkerConfig(env);

  return {
    db,
    config,
    now: overrides?.now ?? (() => Date.now()),
    fetchImpl,
    sendOtpEmail: overrides?.sendOtpEmail ?? createEmailSender(env, fetchImpl),
    pushQueue: {
      async enqueue(payload: PushRelayPayload) {
        await env.PUSH_QUEUE.send(payload);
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
      async getHubStatus(hubId: string) {
        const stub = env.HUB_SIGNALING.get(env.HUB_SIGNALING.idFromName(hubId));
        const res = await stub.fetch('https://hub-signaling.internal/status', { method: 'GET' });
        if (!res.ok) return { hubOnline: false, clientCount: 0 };
        const json = (await res.json()) as { hubOnline?: boolean; clientCount?: number };
        return { hubOnline: Boolean(json.hubOnline), clientCount: Number(json.clientCount ?? 0) };
      },
    },
  };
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

export async function handleWorkerFetch(request: Request, env: WorkerEnv, overrides?: WorkerTestOverrides): Promise<Response> {
  const serviceCtx = buildWorkerServiceContext(env, overrides);
  try {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';
    const signalMatch = /^\/v1\/signal\/([A-Za-z0-9_-]+)$/.exec(path);
    if (request.method === 'GET' && signalMatch) {
      return await handleSignalingUpgrade(request, env, serviceCtx, signalMatch[1]!);
    }
    return await handleCloudHttpRequest(request, serviceCtx);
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

export default {
  async fetch(request: Request, env: WorkerEnv, _ctx: ExecutionContext): Promise<Response> {
    return handleWorkerFetch(request, env);
  },

  async queue(batch: MessageBatch<PushRelayPayload>, env: WorkerEnv, _ctx: ExecutionContext): Promise<void> {
    await handleWorkerPushQueue(batch, env);
  },
};
