import { base64UrlEncode, randomBytes, utf8Encode } from '../src/core/crypto';
import { buildPairingPopMessage } from '../src/core/pairing';
import { startLocalCloudServer } from './server';

export interface DebugFlowSummary {
  accountId: string;
  hubId: string;
  deviceId: string;
  pairingSessionId: string;
  leaseId: string;
  routingId: string;
  sdpOfferRelayed: boolean;
  sdpAnswerRelayed: boolean;
  iceRelayedCount: number;
  leaseRenewedCount: number;
  pushDelivered: boolean;
  pushDeduplicated: boolean;
  revokedClosedCode: number;
  revokedTicketRejected: boolean;
  revokedLeaseRejected: boolean;
  revokedPushRejected: boolean;
}

class WsMessageQueue {
  private readonly ws: WebSocket;
  private readonly buffer: Array<Record<string, unknown>> = [];
  private readonly waiters: Array<(msg: Record<string, unknown>) => void> = [];
  private closedResolve!: (ev: { code: number; reason: string }) => void;
  readonly closed: Promise<{ code: number; reason: string }>;
  readonly opened: Promise<void>;

  constructor(url: string) {
    this.ws = new WebSocket(url);
    this.closed = new Promise((resolve) => {
      this.closedResolve = resolve;
    });
    this.opened = new Promise((resolve, reject) => {
      this.ws.addEventListener('open', () => resolve(), { once: true });
      this.ws.addEventListener('error', (err) => reject(err), { once: true });
    });
    this.ws.addEventListener('message', (ev) => {
      const parsed = JSON.parse(String(ev.data)) as Record<string, unknown>;
      const waiter = this.waiters.shift();
      if (waiter) {
        waiter(parsed);
      } else {
        this.buffer.push(parsed);
      }
    });
    this.ws.addEventListener('close', (ev) => {
      this.closedResolve({ code: ev.code, reason: ev.reason });
    });
  }

  send(msg: Record<string, unknown>): void {
    this.ws.send(JSON.stringify(msg));
  }

  next(timeoutMs = 3000): Promise<Record<string, unknown>> {
    if (this.buffer.length > 0) {
      return Promise.resolve(this.buffer.shift()!);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.indexOf(onMsg);
        if (idx >= 0) this.waiters.splice(idx, 1);
        reject(new Error('Timed out waiting for WebSocket signaling message'));
      }, timeoutMs);
      const onMsg = (msg: Record<string, unknown>) => {
        clearTimeout(timer);
        resolve(msg);
      };
      this.waiters.push(onMsg);
    });
  }

  async nextOfType(type: string, timeoutMs = 3000): Promise<Record<string, unknown>> {
    const deadline = Date.now() + timeoutMs;
    while (true) {
      const remaining = Math.max(1, deadline - Date.now());
      const msg = await this.next(remaining);
      if (msg.type === type) return msg;
    }
  }

  close(): void {
    try {
      this.ws.close(1000, 'done');
    } catch {
      // ignore
    }
  }
}

async function apiJson<T = Record<string, unknown>>(
  baseUrl: string,
  path: string,
  init: { method?: string; token?: string; cookie?: string; body?: unknown } = {},
): Promise<{ status: number; headers: Headers; data: T }> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (init.token) headers.Authorization = `Bearer ${init.token}`;
  if (init.cookie) headers.Cookie = init.cookie;
  if (init.body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${baseUrl}${path}`, {
    method: init.method ?? 'GET',
    headers,
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
  if (res.status === 204) {
    return { status: res.status, headers: res.headers, data: {} as T };
  }
  const data = (await res.json()) as T;
  return { status: res.status, headers: res.headers, data };
}

function assert(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Error(`Debug flow assertion failed: ${message}`);
}

/**
 * Exercises the full Veldr Cloud lifecycle against a local server:
 * 1. First-run bootstrap admin setup + password login + device-code CLI login
 * 2. Hub registration & opt-in publishing to directory
 * 3. QR pairing with Ed25519 Proof-of-Possession + operator confirmation
 * 4. Push subscription + opaque HPKE ciphertext relay + eventId deduplication
 * 5. One-time signaling tickets + TURN credentials + WebSocket SDP/ICE exchange
 * 6. Short-lived 5-minute discovery lease renewal
 * 7. Cloud device revocation immediately stopping WS, tickets, renewals, and push
 */
export async function runLocalDebugFlow(options: {
  baseUrl: string;
  wsBaseUrl: string;
  bootstrapSecret: string;
}): Promise<DebugFlowSummary> {
  const username = 'debugadmin';
  const password = 'debug-password-1234';
  const email = 'debug-admin@example.com';

  // 1a. Verify /api/info & bootstrap first admin
  const infoBefore = await apiJson<{ setup_required: boolean }>(options.baseUrl, '/api/info');
  assert(infoBefore.status === 200 && infoBefore.data.setup_required === true, 'Expected setup_required=true before setup');

  const setupRes = await apiJson<{ user: { id: string; role: string } }>(options.baseUrl, '/api/setup', {
    method: 'POST',
    body: { secret: options.bootstrapSecret, username, password, email },
  });
  assert(setupRes.status === 201 && setupRes.data.user.role === 'admin', `Setup failed (${setupRes.status})`);

  // 1b. Password login (verifying HttpOnly cookie session)
  const loginRes = await apiJson<{ user: { id: string }; mfa_required: boolean }>(options.baseUrl, '/api/auth/login', {
    method: 'POST',
    body: { username: email, password },
  });
  assert(loginRes.status === 200 && !loginRes.data.mfa_required, `Login failed (${loginRes.status})`);
  const setCookie = loginRes.headers.get('set-cookie') ?? '';
  assert(setCookie.includes('HttpOnly') && setCookie.includes('SameSite=Lax'), 'Expected HttpOnly SameSite=Lax session cookie');
  const webCookie = setCookie.split(';')[0]!;
  const accountId = loginRes.data.user.id;

  // 1c. Headless CLI/Hub device-code login
  const dcStart = await apiJson<{ device_code: string; user_code: string; verification_url: string }>(
    options.baseUrl,
    '/api/device-code/start',
    {
      method: 'POST',
      body: { client_name: 'debug-cli', device_class: 'desktop' },
    },
  );
  assert(dcStart.status === 200 && dcStart.data.verification_url.endsWith('/device'), `Device-code start failed (${dcStart.status})`);

  const dcInfo = await apiJson<{ status: string }>(options.baseUrl, `/api/device-code/${dcStart.data.user_code}`, {
    cookie: webCookie,
  });
  assert(dcInfo.status === 200 && dcInfo.data.status === 'pending', `Device-code info failed (${dcInfo.status})`);

  const dcApprove = await apiJson(options.baseUrl, `/api/device-code/${dcStart.data.user_code}/approve`, {
    method: 'POST',
    cookie: webCookie,
  });
  assert(dcApprove.status === 204, `Device-code approve failed (${dcApprove.status})`);

  const dcPoll = await apiJson<{ token: string; user: { id: string } }>(options.baseUrl, '/api/device-code/poll', {
    method: 'POST',
    body: { device_code: dcStart.data.device_code },
  });
  assert(dcPoll.status === 200 && dcPoll.data.token && dcPoll.data.user.id === accountId, `Device-code poll failed (${dcPoll.status})`);
  const cliToken = dcPoll.data.token;

  // 2. Register Hub (default unpublished) -> opt-in publish -> verify discovery
  const hubPubkey = base64UrlEncode(randomBytes(32));
  const regHub = await apiJson<{ hub: { hubId: string; published: boolean } }>(options.baseUrl, '/v1/hubs', {
    method: 'POST',
    token: cliToken,
    body: { name: 'Debug Workstation Hub', hubPubkey, version: '0.2.0-debug' },
  });
  assert(regHub.status === 201 && !regHub.data.hub.published, 'Hub should default to unpublished');
  const hubId = regHub.data.hub.hubId;

  const pubHub = await apiJson<{ hub: { published: boolean } }>(options.baseUrl, `/v1/hubs/${hubId}/publish`, {
    method: 'POST',
    token: cliToken,
    body: {
      published: true,
      endpoints: [{ kind: 'rtc', priority: 10 }],
    },
  });
  assert(pubHub.status === 200 && pubHub.data.hub.published, 'Hub publish failed');

  const dirRes = await apiJson<{ hubs: Array<{ hubId: string }> }>(options.baseUrl, '/v1/directory/hubs', {
    cookie: webCookie,
  });
  assert(dirRes.status === 200 && dirRes.data.hubs.some((h) => h.hubId === hubId), 'Published Hub missing from directory');

  // 3. QR Pairing with Ed25519 Proof-of-Possession + Operator Confirmation
  const createPair = await apiJson<{
    session: { id: string };
    credential: string;
    qrPayload: { sessionId: string; hubId: string; hubPubkey: string; credential: string; challenge: string };
  }>(options.baseUrl, '/v1/pairing/sessions', {
    method: 'POST',
    token: cliToken,
    body: { hubId },
  });
  assert(createPair.status === 201, `Create pairing failed (${createPair.status})`);
  const qr = createPair.data.qrPayload;

  const deviceKeyPair = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as unknown as CryptoKeyPair;
  const devicePubkey = base64UrlEncode(new Uint8Array(await crypto.subtle.exportKey('raw', deviceKeyPair.publicKey)));
  const popMsg = buildPairingPopMessage({
    sessionId: qr.sessionId,
    hubId: qr.hubId,
    hubPubkey: qr.hubPubkey,
    devicePubkey,
    challenge: qr.challenge,
  });
  const popSig = base64UrlEncode(new Uint8Array(await crypto.subtle.sign('Ed25519', deviceKeyPair.privateKey, utf8Encode(popMsg))));

  const claimRes = await apiJson(options.baseUrl, `/v1/pairing/sessions/${qr.sessionId}/claim`, {
    method: 'POST',
    cookie: webCookie,
    body: {
      credential: qr.credential,
      deviceName: 'Debug Phone',
      deviceClass: 'mobile',
      devicePubkey,
      signingPubkey: devicePubkey,
      signingAlg: 'Ed25519',
      popSignature: popSig,
    },
  });
  assert(claimRes.status === 200, `Pairing claim failed (${claimRes.status})`);

  const confirmRes = await apiJson<{ pairing: { deviceId: string }; device: { id: string } }>(
    options.baseUrl,
    `/v1/pairing/sessions/${qr.sessionId}/confirm`,
    {
      method: 'POST',
      token: cliToken,
      body: { confirmedBy: 'debug-operator' },
    },
  );
  assert(
    confirmRes.status === 200 && confirmRes.data.device.id === confirmRes.data.pairing.deviceId,
    `Pairing confirm failed (${confirmRes.status})`,
  );
  const deviceId = confirmRes.data.device.id;

  // 4. Push subscription & opaque HPKE ciphertext relay + deduplication
  const pushKeyPair = (await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits'])) as CryptoKeyPair;
  const p256dh = base64UrlEncode(new Uint8Array(await crypto.subtle.exportKey('raw', pushKeyPair.publicKey)));
  const authSecret = base64UrlEncode(randomBytes(16));

  const subRes = await apiJson<{ subscription: { routingId: string } }>(options.baseUrl, '/v1/push/subscriptions', {
    method: 'POST',
    cookie: webCookie,
    body: {
      deviceId,
      hubId,
      endpoint: 'https://push.example.invalid/send/debug-sub-1',
      keys: { p256dh, auth: authSecret },
    },
  });
  assert(subRes.status === 201, `Push subscribe failed (${subRes.status})`);
  const routingId = subRes.data.subscription.routingId;

  const opaqueCiphertext = base64UrlEncode(randomBytes(48));
  const push1 = await apiJson<{ accepted: boolean; deduplicated: boolean }>(options.baseUrl, '/v1/push/relay', {
    method: 'POST',
    token: cliToken,
    body: { routingId, eventId: 'evt-debug-1', ciphertext: opaqueCiphertext },
  });
  assert(push1.status === 202 && push1.data.accepted && !push1.data.deduplicated, 'First push relay should deliver');

  const pushDup = await apiJson<{ accepted: boolean; deduplicated: boolean }>(options.baseUrl, '/v1/push/relay', {
    method: 'POST',
    token: cliToken,
    body: { routingId, eventId: 'evt-debug-1', ciphertext: opaqueCiphertext },
  });
  assert(pushDup.status === 202 && pushDup.data.deduplicated, 'Duplicate eventId should deduplicate');

  // 5. Issue one-time signaling tickets (Hub + Client) & exchange SDP/ICE over WebSocket
  const hubTkt = await apiJson<{ ticket: string; turn: { username: string; credential: string } }>(options.baseUrl, '/v1/signal/tickets', {
    method: 'POST',
    token: cliToken,
    body: { hubId, role: 'hub' },
  });
  assert(hubTkt.status === 201 && hubTkt.data.turn.credential, 'Hub ticket failed');

  const clientTkt = await apiJson<{
    ticket: string;
    lease: { lease: { id: string }; leaseToken: string };
    turn: { username: string; credential: string };
  }>(options.baseUrl, '/v1/signal/tickets', {
    method: 'POST',
    cookie: webCookie,
    body: { hubId, role: 'client', deviceId, requirePairing: true },
  });
  assert(clientTkt.status === 201 && clientTkt.data.lease, 'Client ticket failed');
  const leaseId = clientTkt.data.lease.lease.id;
  const leaseToken = clientTkt.data.lease.leaseToken;

  const hubWs = new WsMessageQueue(`${options.wsBaseUrl}/v1/signal/${hubId}?ticket=${encodeURIComponent(hubTkt.data.ticket)}`);
  await hubWs.opened;
  const hubWelcome = await hubWs.nextOfType('welcome');
  assert(hubWelcome.role === 'hub', 'Hub welcome mismatch');

  const clientWs = new WsMessageQueue(`${options.wsBaseUrl}/v1/signal/${hubId}?ticket=${encodeURIComponent(clientTkt.data.ticket)}`);
  await clientWs.opened;
  const clientWelcome = await clientWs.nextOfType('welcome');
  assert(clientWelcome.hubOnline === true, 'Client should see hubOnline=true');
  const peerJoined = await hubWs.nextOfType('peer_joined');
  const clientPeerId = String(peerJoined.peerId);
  assert(peerJoined.deviceId === deviceId, 'Hub should see authenticated client deviceId');

  // Client -> Hub SDP offer + ICE
  clientWs.send({ type: 'offer', sessionId: 'rtc-1', sdp: 'v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\n' });
  const relayedOffer = await hubWs.nextOfType('offer');
  assert(relayedOffer.fromPeerId === clientPeerId && relayedOffer.sdp === 'v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\n', 'Offer mismatch');

  // Hub -> Client SDP answer + ICE
  hubWs.send({ type: 'answer', sessionId: 'rtc-1', targetPeerId: clientPeerId, sdp: 'v=0\r\no=- 3 4 IN IP4 127.0.0.1\r\n' });
  const relayedAnswer = await clientWs.nextOfType('answer');
  assert(relayedAnswer.sdp === 'v=0\r\no=- 3 4 IN IP4 127.0.0.1\r\n', 'Answer mismatch');

  clientWs.send({ type: 'ice', sessionId: 'rtc-1', candidate: 'candidate:1 1 UDP 2122252543 127.0.0.1 50000 typ host' });
  const iceFromClient = await hubWs.nextOfType('ice');
  assert(String(iceFromClient.candidate).includes('50000'), 'Client ICE relay failed');

  hubWs.send({
    type: 'ice',
    sessionId: 'rtc-1',
    targetPeerId: clientPeerId,
    candidate: 'candidate:2 1 UDP 2122252543 127.0.0.1 50001 typ host',
  });
  const iceFromHub = await clientWs.nextOfType('ice');
  assert(String(iceFromHub.candidate).includes('50001'), 'Hub ICE relay failed');

  // 6. Renew short-lived 5-minute lease
  const renewOk = await apiJson<{ lease: { renewedCount: number } }>(options.baseUrl, `/v1/leases/${leaseId}/renew`, {
    method: 'POST',
    body: { leaseToken },
  });
  assert(renewOk.status === 200 && renewOk.data.lease.renewedCount === 1, 'Lease renewal failed');

  // 7. Cloud revoke device -> immediately closes WS & blocks tickets, lease renewals, and push!
  const revokeRes = await apiJson(options.baseUrl, `/v1/devices/${deviceId}/revoke`, {
    method: 'POST',
    cookie: webCookie,
  });
  assert(revokeRes.status === 200, 'Device revoke failed');

  const closedInfo = await clientWs.closed;
  assert(closedInfo.code === 4003, `Expected revoked client WS close code 4003, got ${closedInfo.code}`);

  const revokedTicket = await apiJson<{ error: string }>(options.baseUrl, '/v1/signal/tickets', {
    method: 'POST',
    cookie: webCookie,
    body: { hubId, role: 'client', deviceId },
  });
  assert(revokedTicket.status === 403 && revokedTicket.data.error === 'device_revoked', 'Revoked device ticket must fail');

  const revokedRenew = await apiJson<{ error: string }>(options.baseUrl, `/v1/leases/${leaseId}/renew`, {
    method: 'POST',
    body: { leaseToken },
  });
  assert(revokedRenew.status === 403 && revokedRenew.data.error === 'device_revoked', 'Revoked device lease renewal must fail');

  const revokedPush = await apiJson<{ error: string }>(options.baseUrl, '/v1/push/relay', {
    method: 'POST',
    token: cliToken,
    body: { routingId, eventId: 'evt-after-revoke', ciphertext: opaqueCiphertext },
  });
  assert(revokedPush.status === 403 && revokedPush.data.error === 'device_revoked', 'Revoked device push must fail');

  hubWs.close();

  return {
    accountId,
    hubId,
    deviceId,
    pairingSessionId: qr.sessionId,
    leaseId,
    routingId,
    sdpOfferRelayed: true,
    sdpAnswerRelayed: true,
    iceRelayedCount: 2,
    leaseRenewedCount: renewOk.data.lease.renewedCount,
    pushDelivered: true,
    pushDeduplicated: pushDup.data.deduplicated,
    revokedClosedCode: closedInfo.code,
    revokedTicketRejected: true,
    revokedLeaseRejected: true,
    revokedPushRejected: true,
  };
}

if (import.meta.main) {
  const urlFlagIdx = process.argv.indexOf('--url');
  const secretFlagIdx = process.argv.indexOf('--bootstrap-secret');
  const externalUrl = urlFlagIdx >= 0 ? process.argv[urlFlagIdx + 1] : undefined;

  if (externalUrl) {
    const bootstrapSecret = (secretFlagIdx >= 0 ? process.argv[secretFlagIdx + 1] : undefined) ?? process.env.BOOTSTRAP_SECRET ?? '';
    if (!bootstrapSecret) {
      throw new Error('Pass --bootstrap-secret <secret> or set BOOTSTRAP_SECRET when targeting an external server');
    }
    const baseUrl = externalUrl.replace(/\/+$/, '');
    const wsBaseUrl = baseUrl.replace(/^http/, 'ws');
    const summary = await runLocalDebugFlow({ baseUrl, wsBaseUrl, bootstrapSecret });
    console.log(JSON.stringify(summary, null, 2));
  } else {
    const handle = await startLocalCloudServer({ port: 0, enableDebugEndpoints: false });
    try {
      const summary = await runLocalDebugFlow({
        baseUrl: handle.url,
        wsBaseUrl: handle.wsUrl,
        bootstrapSecret: handle.bootstrapSecret!,
      });
      console.log(JSON.stringify(summary, null, 2));
    } finally {
      await handle.close();
    }
  }
}
