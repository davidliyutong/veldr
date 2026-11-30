import { API_HOST, NAME } from '../brand';
import {
  CloudError,
  type CloudServiceContext,
  type DeviceClass,
  type EndpointCandidate,
  type SignalingRole,
  type SigningAlgorithm,
} from '../types';
import {
  authenticateRequest,
  formatClearSessionCookie,
  pollDeviceCodeLogin,
  resolveDeviceCodeLogin,
  revokeAllAccountSessions,
  revokeSession,
  sendEmailOtp,
  startDeviceCodeLogin,
  verifyEmailOtp,
} from './auth';
import { listDevices, registerDevice, revokeDevice } from './devices';
import { getHubById, heartbeatHub, listOwnedHubs, listPublishedDirectoryHubs, registerHub, setHubPublished } from './directory';
import { issueSessionLease, renewSessionLease, revokeSessionLease, verifySessionLease } from './leases';
import { completeOidcCallback, startOidcAuth } from './oidc';
import { claimPairingSession, confirmPairingSession, createPairingSession, getPairingSession } from './pairing';
import { enqueuePushRelay, listPushSubscriptions, registerPushSubscription, unregisterPushSubscription } from './push';
import { issueSignalingTicket, issueTurnCredentialsForAccount } from './signaling';

const MAX_JSON_BODY_BYTES = 64 * 1024;

const SECURITY_HEADERS: Record<string, string> = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store',
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
};

function buildHeaders(
  request: Request,
  ctx: CloudServiceContext,
  extra?: { setCookies?: string[]; headers?: Record<string, string> },
): Headers {
  const headers = new Headers(SECURITY_HEADERS);
  headers.set('Content-Type', 'application/json; charset=utf-8');

  const origin = request.headers.get('origin');
  if (origin && ctx.config.allowedOrigins?.includes(origin)) {
    headers.set('Access-Control-Allow-Origin', origin);
    headers.set('Access-Control-Allow-Credentials', 'true');
    headers.set('Vary', 'Origin');
  }

  if (extra?.headers) {
    for (const [k, v] of Object.entries(extra.headers)) {
      headers.set(k, v);
    }
  }
  if (extra?.setCookies) {
    for (const cookie of extra.setCookies) {
      headers.append('Set-Cookie', cookie);
    }
  }
  return headers;
}

export function jsonResponse(
  request: Request,
  ctx: CloudServiceContext,
  status: number,
  body: unknown,
  extra?: { setCookies?: string[]; headers?: Record<string, string> },
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: buildHeaders(request, ctx, extra),
  });
}

export function errorResponse(request: Request, ctx: CloudServiceContext, err: unknown): Response {
  if (err instanceof CloudError) {
    const extraHeaders: Record<string, string> = {};
    if (err.status === 429 && typeof err.details?.retryAfterSec === 'number') {
      extraHeaders['Retry-After'] = String(err.details.retryAfterSec);
    }
    return jsonResponse(
      request,
      ctx,
      err.status,
      {
        error: err.code,
        message: err.message,
        ...(err.details ?? {}),
      },
      { headers: extraHeaders },
    );
  }
  return jsonResponse(request, ctx, 500, {
    error: 'internal_error',
    message: 'Internal server error',
  });
}

async function readJsonObject(request: Request): Promise<Record<string, unknown>> {
  const contentLength = request.headers.get('content-length');
  if (contentLength && Number(contentLength) > MAX_JSON_BODY_BYTES) {
    throw new CloudError(413, 'payload_too_large', 'Request body exceeds 64 KiB limit');
  }
  const text = await request.text();
  if (text.length > MAX_JSON_BODY_BYTES) {
    throw new CloudError(413, 'payload_too_large', 'Request body exceeds 64 KiB limit');
  }
  if (!text.trim()) return {};
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('not an object');
    }
    return parsed as Record<string, unknown>;
  } catch {
    throw new CloudError(400, 'invalid_json', 'Request body must be a valid JSON object');
  }
}

function callerKeyFromRequest(request: Request): string {
  const cfIp = request.headers.get('cf-connecting-ip');
  if (cfIp) return cfIp.trim();
  const xff = request.headers.get('x-forwarded-for');
  if (xff) return xff.split(',')[0]!.trim();
  return request.headers.get('x-client-ip')?.trim() || 'local';
}

function asString(v: unknown, field: string): string {
  if (typeof v !== 'string' || !v.trim()) {
    throw new CloudError(400, `missing_${field}`, `${field} is required`);
  }
  return v;
}

function asOptionalString(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim().length > 0 ? v : undefined;
}

function asOptionalNumber(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

function extractBearerToken(request: Request): string | null {
  const auth = request.headers.get('authorization');
  if (auth && /^Bearer\s+/i.test(auth)) {
    const token = auth.replace(/^Bearer\s+/i, '').trim();
    if (token) return token;
  }
  return null;
}

/**
 * Complete HTTP API handler shared identically between Cloudflare Worker
 * (`cloud/src/worker.ts`) and local debug server (`cloud/local/server.ts`).
 */
export async function handleCloudHttpRequest(request: Request, ctx: CloudServiceContext): Promise<Response> {
  try {
    const url = new URL(request.url);
    const method = request.method.toUpperCase();
    const path = url.pathname.replace(/\/+$/, '') || '/';

    // CORS preflight
    if (method === 'OPTIONS') {
      const origin = request.headers.get('origin');
      const headers = buildHeaders(request, ctx);
      if (origin && ctx.config.allowedOrigins?.includes(origin)) {
        headers.set('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
        headers.set('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Signaling-Ticket');
        headers.set('Access-Control-Max-Age', '600');
      }
      return new Response(null, { status: 204, headers });
    }

    // Health check
    if (method === 'GET' && path === '/health') {
      return jsonResponse(request, ctx, 200, { ok: true, service: `${NAME}-cloud`, apiHost: API_HOST });
    }

    // --- Email OTP auth ---
    if (method === 'POST' && path === '/v1/auth/otp/send') {
      const body = await readJsonObject(request);
      const result = await sendEmailOtp(ctx, {
        email: asString(body.email, 'email'),
        callerKey: callerKeyFromRequest(request),
      });
      return jsonResponse(request, ctx, 200, result);
    }

    if (method === 'POST' && path === '/v1/auth/otp/verify') {
      const body = await readJsonObject(request);
      const result = await verifyEmailOtp(ctx, {
        email: asString(body.email, 'email'),
        code: asString(body.code, 'code'),
        userAgent: request.headers.get('user-agent'),
      });
      return jsonResponse(
        request,
        ctx,
        200,
        { account: result.account, session: result.session, token: result.token },
        { setCookies: [result.setCookie] },
      );
    }

    // --- Headless CLI device-code auth ---
    if (method === 'POST' && path === '/v1/auth/device-code/start') {
      const body = await readJsonObject(request);
      const result = await startDeviceCodeLogin(ctx, {
        clientName: asString(body.clientName, 'clientName'),
        deviceClass: body.deviceClass as DeviceClass | undefined,
        callerKey: callerKeyFromRequest(request),
      });
      return jsonResponse(request, ctx, 200, result);
    }

    if (method === 'POST' && path === '/v1/auth/device-code/approve') {
      const auth = await authenticateRequest(ctx, request);
      const body = await readJsonObject(request);
      const approve = body.approve === undefined ? true : Boolean(body.approve);
      const result = await resolveDeviceCodeLogin(ctx, {
        userCode: asString(body.userCode, 'userCode'),
        accountId: auth.account.id,
        approve,
      });
      return jsonResponse(request, ctx, 200, result);
    }

    if (method === 'POST' && path === '/v1/auth/device-code/poll') {
      const body = await readJsonObject(request);
      const result = await pollDeviceCodeLogin(ctx, {
        deviceCode: asString(body.deviceCode, 'deviceCode'),
        userAgent: request.headers.get('user-agent'),
      });
      return jsonResponse(
        request,
        ctx,
        200,
        { account: result.account, session: result.session, token: result.token },
        { setCookies: [result.setCookie] },
      );
    }

    // --- External OIDC auth ---
    const oidcStartMatch = /^\/v1\/auth\/oidc\/([A-Za-z0-9_-]+)\/start$/.exec(path);
    if ((method === 'GET' || method === 'POST') && oidcStartMatch) {
      const providerId = oidcStartMatch[1]!;
      let linkAccountId: string | null = null;
      if (url.searchParams.get('link') === '1') {
        const auth = await authenticateRequest(ctx, request);
        linkAccountId = auth.account.id;
      }
      const started = await startOidcAuth(ctx, { providerId, linkAccountId });
      if (method === 'GET' && url.searchParams.get('redirect') === '1') {
        const headers = buildHeaders(request, ctx, {
          setCookies: [started.setCookie],
          headers: { Location: started.authorizationUrl },
        });
        headers.delete('Content-Type');
        return new Response(null, { status: 302, headers });
      }
      return jsonResponse(
        request,
        ctx,
        200,
        { authorizationUrl: started.authorizationUrl, state: started.state, expiresAt: started.expiresAt },
        { setCookies: [started.setCookie] },
      );
    }

    const oidcCallbackMatch = /^\/v1\/auth\/oidc\/([A-Za-z0-9_-]+)\/callback$/.exec(path);
    if ((method === 'GET' || method === 'POST') && oidcCallbackMatch) {
      const providerId = oidcCallbackMatch[1]!;
      let code: string;
      let state: string;
      if (method === 'GET') {
        code = url.searchParams.get('code') ?? '';
        state = url.searchParams.get('state') ?? '';
      } else {
        const body = await readJsonObject(request);
        code = asString(body.code, 'code');
        state = asString(body.state, 'state');
      }
      const completed = await completeOidcCallback(ctx, {
        providerId,
        code,
        state,
        cookieHeader: request.headers.get('cookie'),
        userAgent: request.headers.get('user-agent'),
      });
      return jsonResponse(
        request,
        ctx,
        200,
        {
          account: completed.account,
          session: completed.session,
          token: completed.token,
          claims: {
            iss: completed.claims.iss,
            sub: completed.claims.sub,
            email: completed.claims.email ?? null,
          },
        },
        { setCookies: completed.setCookies },
      );
    }

    // --- Session management ---
    if (method === 'GET' && path === '/v1/auth/session') {
      const auth = await authenticateRequest(ctx, request);
      return jsonResponse(request, ctx, 200, auth);
    }

    if (method === 'POST' && path === '/v1/auth/logout') {
      const auth = await authenticateRequest(ctx, request);
      await revokeSession(ctx, auth.session.id, auth.account.id);
      return jsonResponse(request, ctx, 200, { ok: true }, { setCookies: [formatClearSessionCookie(ctx.config)] });
    }

    if (method === 'POST' && path === '/v1/auth/sessions/revoke-all') {
      const auth = await authenticateRequest(ctx, request);
      const revoked = await revokeAllAccountSessions(ctx, auth.account.id);
      return jsonResponse(request, ctx, 200, { ok: true, revoked }, { setCookies: [formatClearSessionCookie(ctx.config)] });
    }

    // --- Devices ---
    if (method === 'POST' && path === '/v1/devices') {
      const auth = await authenticateRequest(ctx, request);
      const body = await readJsonObject(request);
      const device = await registerDevice(ctx, {
        accountId: auth.account.id,
        name: asString(body.name, 'name'),
        pubkey: asString(body.pubkey, 'pubkey'),
        signingPubkey: asOptionalString(body.signingPubkey),
        signingAlg: body.signingAlg as SigningAlgorithm | undefined,
        deviceClass: body.deviceClass as DeviceClass,
        pushPubkey: asOptionalString(body.pushPubkey) ?? null,
      });
      return jsonResponse(request, ctx, 201, { device });
    }

    if (method === 'GET' && path === '/v1/devices') {
      const auth = await authenticateRequest(ctx, request);
      const devices = await listDevices(ctx, auth.account.id);
      return jsonResponse(request, ctx, 200, { devices });
    }

    const deviceRevokeMatch = /^\/v1\/devices\/([A-Za-z0-9_-]+)(?:\/revoke)?$/.exec(path);
    if (deviceRevokeMatch && ((method === 'POST' && path.endsWith('/revoke')) || (method === 'DELETE' && !path.endsWith('/revoke')))) {
      const auth = await authenticateRequest(ctx, request);
      const result = await revokeDevice(ctx, {
        accountId: auth.account.id,
        deviceId: deviceRevokeMatch[1]!,
      });
      return jsonResponse(request, ctx, 200, result);
    }

    // --- Hub Directory ---
    if (method === 'POST' && path === '/v1/hubs') {
      const auth = await authenticateRequest(ctx, request);
      const body = await readJsonObject(request);
      const hub = await registerHub(ctx, {
        accountId: auth.account.id,
        hubId: asOptionalString(body.hubId),
        name: asString(body.name, 'name'),
        hubPubkey: asString(body.hubPubkey, 'hubPubkey'),
        published: typeof body.published === 'boolean' ? body.published : undefined,
        endpoints: body.endpoints as EndpointCandidate[] | undefined,
        version: asOptionalString(body.version) ?? null,
      });
      return jsonResponse(request, ctx, 201, { hub });
    }

    const hubPutMatch = /^\/v1\/hubs\/([A-Za-z0-9_-]+)$/.exec(path);
    if (method === 'PUT' && hubPutMatch) {
      const auth = await authenticateRequest(ctx, request);
      const body = await readJsonObject(request);
      const hub = await registerHub(ctx, {
        accountId: auth.account.id,
        hubId: hubPutMatch[1]!,
        name: asString(body.name, 'name'),
        hubPubkey: asString(body.hubPubkey, 'hubPubkey'),
        published: typeof body.published === 'boolean' ? body.published : undefined,
        endpoints: body.endpoints as EndpointCandidate[] | undefined,
        version: asOptionalString(body.version) ?? null,
      });
      return jsonResponse(request, ctx, 200, { hub });
    }

    if (method === 'GET' && path === '/v1/hubs') {
      const auth = await authenticateRequest(ctx, request);
      const hubs = await listOwnedHubs(ctx, auth.account.id);
      return jsonResponse(request, ctx, 200, { hubs });
    }

    const hubPublishMatch = /^\/v1\/hubs\/([A-Za-z0-9_-]+)\/publish$/.exec(path);
    if (method === 'POST' && hubPublishMatch) {
      const auth = await authenticateRequest(ctx, request);
      const body = await readJsonObject(request);
      if (typeof body.published !== 'boolean') {
        throw new CloudError(400, 'invalid_published', 'published boolean is required');
      }
      const hub = await setHubPublished(ctx, {
        accountId: auth.account.id,
        hubId: hubPublishMatch[1]!,
        published: body.published,
        endpoints: body.endpoints as EndpointCandidate[] | undefined,
        version: body.version === undefined ? undefined : (asOptionalString(body.version) ?? null),
      });
      return jsonResponse(request, ctx, 200, { hub });
    }

    const hubHeartbeatMatch = /^\/v1\/hubs\/([A-Za-z0-9_-]+)\/heartbeat$/.exec(path);
    if (method === 'POST' && hubHeartbeatMatch) {
      const auth = await authenticateRequest(ctx, request);
      const body = await readJsonObject(request);
      const hub = await heartbeatHub(ctx, {
        accountId: auth.account.id,
        hubId: hubHeartbeatMatch[1]!,
        online: typeof body.online === 'boolean' ? body.online : undefined,
        endpoints: body.endpoints as EndpointCandidate[] | undefined,
        version: body.version === undefined ? undefined : (asOptionalString(body.version) ?? null),
      });
      return jsonResponse(request, ctx, 200, { hub });
    }

    const hubStatusMatch = /^\/v1\/hubs\/([A-Za-z0-9_-]+)\/status$/.exec(path);
    if (method === 'GET' && hubStatusMatch) {
      const auth = await authenticateRequest(ctx, request);
      const hub = await getHubById(ctx.db, hubStatusMatch[1]!);
      if (!hub || hub.accountId !== auth.account.id) {
        throw new CloudError(404, 'hub_not_found', 'Hub not found');
      }
      const signaling = ctx.signalingNotifier?.getHubStatus
        ? await ctx.signalingNotifier.getHubStatus(hub.hubId)
        : { hubOnline: hub.online, clientCount: 0 };
      return jsonResponse(request, ctx, 200, { hub, signaling });
    }

    if (method === 'GET' && path === '/v1/directory/hubs') {
      const auth = await authenticateRequest(ctx, request);
      const hubs = await listPublishedDirectoryHubs(ctx, auth.account.id);
      return jsonResponse(request, ctx, 200, { hubs });
    }

    // --- QR Pairing ---
    if (method === 'POST' && path === '/v1/pairing/sessions') {
      const auth = await authenticateRequest(ctx, request);
      const body = await readJsonObject(request);
      const created = await createPairingSession(ctx, {
        accountId: auth.account.id,
        hubId: asString(body.hubId, 'hubId'),
        ttlMs: asOptionalNumber(body.ttlMs),
        directEndpoints: body.directEndpoints as EndpointCandidate[] | undefined,
      });
      return jsonResponse(request, ctx, 201, created);
    }

    const pairGetMatch = /^\/v1\/pairing\/sessions\/([A-Za-z0-9_-]+)$/.exec(path);
    if (method === 'GET' && pairGetMatch) {
      const auth = await authenticateRequest(ctx, request);
      const session = await getPairingSession(ctx, {
        sessionId: pairGetMatch[1]!,
        accountId: auth.account.id,
      });
      return jsonResponse(request, ctx, 200, { session });
    }

    const pairClaimMatch = /^\/v1\/pairing\/sessions\/([A-Za-z0-9_-]+)\/claim$/.exec(path);
    if (method === 'POST' && pairClaimMatch) {
      const auth = await authenticateRequest(ctx, request);
      const body = await readJsonObject(request);
      const session = await claimPairingSession(ctx, {
        sessionId: pairClaimMatch[1]!,
        accountId: auth.account.id,
        credential: asString(body.credential, 'credential'),
        deviceId: asOptionalString(body.deviceId),
        deviceName: asOptionalString(body.deviceName),
        deviceClass: body.deviceClass as DeviceClass | undefined,
        devicePubkey: asOptionalString(body.devicePubkey),
        signingPubkey: asOptionalString(body.signingPubkey),
        signingAlg: body.signingAlg as SigningAlgorithm | undefined,
        pushPubkey: asOptionalString(body.pushPubkey) ?? null,
        popSignature: asString(body.popSignature, 'popSignature'),
      });
      return jsonResponse(request, ctx, 200, { session });
    }

    const pairConfirmMatch = /^\/v1\/pairing\/sessions\/([A-Za-z0-9_-]+)\/confirm$/.exec(path);
    if (method === 'POST' && pairConfirmMatch) {
      const auth = await authenticateRequest(ctx, request);
      const body = await readJsonObject(request);
      const confirmed = await confirmPairingSession(ctx, {
        sessionId: pairConfirmMatch[1]!,
        accountId: auth.account.id,
        confirmedBy: asOptionalString(body.confirmedBy) ?? auth.account.email,
        expectedDevicePubkey: asOptionalString(body.expectedDevicePubkey),
      });
      return jsonResponse(request, ctx, 200, confirmed);
    }

    // --- Short-lived Discovery Session Leases ---
    if (method === 'POST' && path === '/v1/leases') {
      const auth = await authenticateRequest(ctx, request);
      const body = await readJsonObject(request);
      const issued = await issueSessionLease(ctx, {
        accountId: auth.account.id,
        hubId: asString(body.hubId, 'hubId'),
        deviceId: asString(body.deviceId, 'deviceId'),
        ttlMs: asOptionalNumber(body.ttlMs),
        requirePairing: typeof body.requirePairing === 'boolean' ? body.requirePairing : undefined,
      });
      return jsonResponse(request, ctx, 201, issued);
    }

    const leaseRenewMatch = /^\/v1\/leases\/([A-Za-z0-9_-]+)\/renew$/.exec(path);
    if (method === 'POST' && leaseRenewMatch) {
      const body = await readJsonObject(request);
      const leaseToken = asOptionalString(body.leaseToken) ?? extractBearerToken(request);
      if (!leaseToken) {
        throw new CloudError(401, 'missing_lease_token', 'leaseToken is required');
      }
      const renewed = await renewSessionLease(ctx, {
        leaseId: leaseRenewMatch[1]!,
        leaseToken,
        ttlMs: asOptionalNumber(body.ttlMs),
      });
      return jsonResponse(request, ctx, 200, renewed);
    }

    const leaseVerifyMatch = /^\/v1\/leases\/([A-Za-z0-9_-]+)\/verify$/.exec(path);
    if (method === 'POST' && leaseVerifyMatch) {
      const body = await readJsonObject(request);
      const leaseToken = asOptionalString(body.leaseToken) ?? extractBearerToken(request);
      if (!leaseToken) {
        throw new CloudError(401, 'missing_lease_token', 'leaseToken is required');
      }
      const lease = await verifySessionLease(ctx, {
        leaseId: leaseVerifyMatch[1]!,
        leaseToken,
      });
      return jsonResponse(request, ctx, 200, { valid: true, lease });
    }

    const leaseRevokeMatch = /^\/v1\/leases\/([A-Za-z0-9_-]+)\/revoke$/.exec(path);
    if (method === 'POST' && leaseRevokeMatch) {
      const auth = await authenticateRequest(ctx, request);
      await revokeSessionLease(ctx, {
        leaseId: leaseRevokeMatch[1]!,
        accountId: auth.account.id,
      });
      return jsonResponse(request, ctx, 200, { ok: true });
    }

    // --- Signaling Tickets & TURN Credentials ---
    if (method === 'POST' && path === '/v1/signal/tickets') {
      const auth = await authenticateRequest(ctx, request);
      const body = await readJsonObject(request);
      const issued = await issueSignalingTicket(ctx, {
        accountId: auth.account.id,
        hubId: asString(body.hubId, 'hubId'),
        role: asString(body.role, 'role') as SignalingRole,
        deviceId: asOptionalString(body.deviceId) ?? null,
        requirePairing: typeof body.requirePairing === 'boolean' ? body.requirePairing : undefined,
        leaseTtlMs: asOptionalNumber(body.leaseTtlMs),
      });
      return jsonResponse(request, ctx, 201, issued);
    }

    if (method === 'POST' && path === '/v1/turn/credentials') {
      const auth = await authenticateRequest(ctx, request);
      const body = await readJsonObject(request);
      const turn = await issueTurnCredentialsForAccount(ctx, {
        accountId: auth.account.id,
        hubId: asString(body.hubId, 'hubId'),
        deviceId: asOptionalString(body.deviceId) ?? null,
        ttlSeconds: asOptionalNumber(body.ttlSeconds),
      });
      return jsonResponse(request, ctx, 200, { turn });
    }

    // --- Push Subscriptions & Opaque Push Relay ---
    if (method === 'POST' && path === '/v1/push/subscriptions') {
      const auth = await authenticateRequest(ctx, request);
      const body = await readJsonObject(request);
      const keys = body.keys as { p256dh?: unknown; auth?: unknown } | undefined;
      if (!keys || typeof keys !== 'object') {
        throw new CloudError(400, 'invalid_push_keys', 'keys { p256dh, auth } is required');
      }
      const subscription = await registerPushSubscription(ctx, {
        accountId: auth.account.id,
        deviceId: asString(body.deviceId, 'deviceId'),
        hubId: asOptionalString(body.hubId) ?? null,
        endpoint: asString(body.endpoint, 'endpoint'),
        keys: {
          p256dh: asString(keys.p256dh, 'p256dh'),
          auth: asString(keys.auth, 'auth'),
        },
      });
      return jsonResponse(request, ctx, 201, { subscription });
    }

    if (method === 'GET' && path === '/v1/push/subscriptions') {
      const auth = await authenticateRequest(ctx, request);
      const deviceId = url.searchParams.get('deviceId') ?? undefined;
      const subscriptions = await listPushSubscriptions(ctx, auth.account.id, deviceId);
      return jsonResponse(request, ctx, 200, { subscriptions });
    }

    const pushDeleteMatch = /^\/v1\/push\/subscriptions\/([A-Za-z0-9_-]+)$/.exec(path);
    if (method === 'DELETE' && pushDeleteMatch) {
      const auth = await authenticateRequest(ctx, request);
      await unregisterPushSubscription(ctx, {
        accountId: auth.account.id,
        routingId: pushDeleteMatch[1]!,
      });
      return jsonResponse(request, ctx, 200, { ok: true });
    }

    if (method === 'POST' && path === '/v1/push/relay') {
      const auth = await authenticateRequest(ctx, request);
      const body = await readJsonObject(request);
      const result = await enqueuePushRelay(ctx, {
        accountId: auth.account.id,
        rawPayload: body,
      });
      return jsonResponse(request, ctx, 202, result);
    }

    return jsonResponse(request, ctx, 404, { error: 'not_found', message: 'Route not found' });
  } catch (err) {
    return errorResponse(request, ctx, err);
  }
}
