// Full-stack offline L4 integration test for Scenario 2:
//   Desktop main process and Mobile PWA -> Local Cloud Server (Hono + SQLite + Mock OIDC + Signaling WS)
//   -> Real Hub (composeHub + HubPublisher + HubCloudConnector + HublinkServer)
//   -> Real WebRTC DataChannels (Go/Pion <-> Go/Pion) + Noise IK + L1 Mux + Mobile Ops
//   -> Lock-screen notifications: the phone's push target on the Hub, an agent
//      that blocks (held while the app is shown, told once the phone says its
//      page is hidden), the Hub's HPKE ciphertext through the Cloud's relay to a
//      fake Web Push service on loopback, opened as the phone's Service Worker does
//
// Zero external network access, temporary HOME, free ephemeral loopback ports.
// Needs the rtc helper of this host (native/build.sh release rtc). Run directly with:
//   bun test e2e/cloud-mobile.test.ts
// Set CLOUD_TEST_COTURN to a local turnserver executable to force the desktop through a relay.

import { afterAll, describe, expect, test } from 'bun:test';
import { createSocket } from 'node:dgram';
import { createProxyWebSocketFactory, type OutboundWebSocketLike } from '../backend/shared/lib/outbound.ts';
import { directoryPayload } from '../backend/shared/cloud/clientPair.ts';
import type { CloudWebSocketFactory } from '../backend/shared/cloud/http.ts';
import { RemoteHubManager } from '../desktop/src/hubs/connections.ts';
import { sendHublinkRequest } from '../desktop/src/remoteRouter.ts';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';

import { startLocalCloudServer, type LocalCloudServerHandle } from '../cloud/local/server.ts';
import { startMockOidcServer, type MockOidcServerHandle } from '../cloud/local/mock-oidc.ts';
import { decryptWebPushAes128Gcm } from '../cloud/src/core/push.ts';
import { totpCode } from '../cloud/src/core/totp.ts';

import { composeHub, type Composed } from '../backend/hosts/common/compose.ts';
import { testHublink } from '../backend/kernel/hublink/testing.ts';
import { HubPublisher } from '../backend/kernel/hublink/publisher.ts';
import { auditLog } from '../backend/kernel/audit.ts';
import { RemoteKey } from '../backend/kernel/config/remote.ts';
import type { Peer } from '../backend/kernel/http/env.ts';
import { Guard } from '../backend/kernel/http/guard.ts';
import type {
  RemoteStatus,
  CloudPairingWindow,
  StartCloudPairResult,
  CloudPairStatusResult,
  ConfirmCloudPairResult,
} from '../packages/hub-contract/src/remote.ts';
import { LOCAL_ID } from '../backend/kernel/machines/spec.ts';
import type { Machine } from '../backend/kernel/machines/machine.ts';
import { localPlatform } from '../backend/kernel/machines/transport/local.ts';
import { bareName, machineKey } from '../backend/kernel/machines/transport/builds.ts';
import { payloads as payloadsOf, type Payloads } from '../backend/kernel/payloads.ts';
import { terminalsPlugin } from '../plugins/terminals/hub/index.ts';
import { DEFS_HEADER } from '../packages/hub-contract/src/settings.ts';
import { acceptPlugins, type PluginsDocument } from '../packages/client-core/src/plugins.ts';
import { builtins } from '../backend/hosts/common/builtins.ts';
import { Op } from '../backend/shared/proto/agentproto/index.ts';
import { Conn } from '../backend/shared/proto/hc/index.ts';
import { pairDuplex } from '../backend/shared/proto/yamux.ts';
import { SLUG } from '../backend/shared/lib/brand.ts';
import { discard } from '../backend/shared/lib/log.ts';
import { base64UrlEncode } from '../backend/shared/push/hpke.ts';
import { keyFingerprint } from '../backend/shared/proto/pairing/request.ts';
import { RtcHelperManager, type RtcTransport } from '../backend/shared/proto/hublink-transports/rtc.ts';
import { MIN_MAX_MESSAGE } from '../backend/shared/proto/hublink-transports/transport.ts';

import { CloudApiError, MobileCloudClient, type FetchLike, type IssuedClientSignalingTicket } from '../mobile/src/auth/cloudClient.ts';
import { claimQrPairing, finalizeConfirmedPairing, parseQrPairingPayload, waitForPairingConfirmation } from '../mobile/src/auth/pairing.ts';
import { MobileOpsClient } from '../mobile/src/ops/client.ts';
import { HubOpsLink } from '../mobile/src/ops/hubLink.ts';
import { reportPushTarget } from '../mobile/src/push/hubTarget.ts';
import { subscribeWebPush, type BrowserPushSubscriptionLike } from '../mobile/src/push/subscription.ts';
import { resolvePushNotificationDisplay } from '../mobile/src/push/swHandler.ts';
import { MemoryIndexedDbDriver, MobileNamespaceStore } from '../mobile/src/storage/idb.ts';
import { hubHost, hublinkRequest } from '../mobile/src/transport/bridge.ts';
import { MobileNoiseError, openMobileHublinkSession } from '../mobile/src/transport/hublink.ts';
import { nativeDevFile } from '../backend/shared/lib/nativefile.ts';
import type { Transport as MobileTransport } from '../mobile/src/transport/transport.ts';

const REPO_ROOT = resolve(import.meta.dir, '..');
const DEFAULT_RTC_BIN = join(REPO_ROOT, 'dist', 'native', nativeDevFile('rtc'));
const CLOUD_WEB_DIST = join(REPO_ROOT, 'cloud', 'web', 'dist');

const HUB_HOST = `${SLUG}.localhost`;
const HUB_ORIGIN = `https://${HUB_HOST}`;
const DESKTOP_PEER: Peer = { desktop: true };

// Optional local coturn leg of cloud-mobile.test.ts. Drop direct candidates in
// both directions at the desktop signaling boundary. Neither helper is mocked.

async function localRelay(bin: string, home: string) {
  const socket = createSocket('udp4');
  await new Promise<void>((resolve, reject) => {
    socket.once('error', reject);
    socket.bind(0, '127.0.0.1', resolve);
  });
  const { port } = socket.address();
  await new Promise<void>((resolve) => socket.close(resolve));
  const turnSharedSecret = randomBytes(24).toString('hex');
  const process = Bun.spawn(
    [
      bin,
      '-n',
      '--no-tls',
      '--no-tcp',
      '--no-tcp-relay',
      '--relay-threads=1',
      '--listening-ip=127.0.0.1',
      '--relay-ip=127.0.0.1',
      '--listening-port=' + port,
      '--realm=localhost',
      '--allow-loopback-peers',
      '--denied-peer-ip=0.0.0.0-255.255.255.255',
      '--allowed-peer-ip=127.0.0.1',
      '--use-auth-secret',
      '--static-auth-secret=' + turnSharedSecret,
      '--pidfile=' + join(home, 'turn.pid'),
      '--userdb=' + join(home, 'turn.sqlite'),
      '--log-file=stdout',
    ],
    { cwd: home, stdout: 'ignore', stderr: 'ignore' },
  );
  const counts = { offerer: 0, answerer: 0 };
  const relay = (line: string) => /\btyp relay\b/.test(line);
  const filter = (raw: string, side: keyof typeof counts) => {
    const msg = JSON.parse(raw);
    if (msg.type === 'ice') {
      if (!relay(msg.candidate)) return;
      counts[side]++;
    }
    if (typeof msg.sdp === 'string') {
      msg.sdp = msg.sdp
        .split('\r\n')
        .filter((line: string) => {
          if (!line.startsWith('a=candidate:')) return true;
          if (!relay(line)) return false;
          counts[side]++;
          return true;
        })
        .join('\r\n');
    }
    return JSON.stringify(msg);
  };
  const connect = createProxyWebSocketFactory({ env: {} });
  const createWebSocket: CloudWebSocketFactory = (url, options) => {
    if (process.exitCode !== null) throw new Error('coturn exited before signaling');
    const ws = connect(url, options);
    const adapter: OutboundWebSocketLike = {
      get readyState() {
        return ws.readyState;
      },
      send(data) {
        const value = filter(data, 'offerer');
        if (value) ws.send(value);
      },
      close: (code, reason) => ws.close(code, reason),
      onerror: null,
      onclose: null,
      onopen: null,
      onmessage: null,
    };
    ws.onopen = () => adapter.onopen?.();
    ws.onerror = (e) => adapter.onerror?.(e);
    ws.onclose = (e) => adapter.onclose?.(e);
    ws.onmessage = ({ data }) => {
      const value = filter(typeof data === 'string' ? data : new TextDecoder().decode(data), 'answerer');
      if (value) adapter.onmessage?.({ data: value });
    };
    return adapter;
  };
  return {
    counts,
    createWebSocket,
    config: { turnSharedSecret, turnUrls: ['turn:127.0.0.1:' + port + '?transport=udp'] },
    async close() {
      if (process.exitCode !== null) return;
      process.kill('SIGTERM');
      const retry = setTimeout(() => process.kill('SIGKILL'), 3000);
      try {
        await process.exited;
      } finally {
        clearTimeout(retry);
      }
    },
  };
}

/** Minimal per-origin cookie jar for browser-equivalent `credentials: 'include'` requests in Bun. */
class CookieJar {
  private readonly cookies = new Map<string, string>();

  capture(res: Response): string[] {
    const raw =
      typeof res.headers.getSetCookie === 'function'
        ? res.headers.getSetCookie()
        : res.headers.get('set-cookie')
          ? [res.headers.get('set-cookie')!]
          : [];
    for (const header of raw) {
      const first = header.split(';', 1)[0]?.trim();
      if (!first) continue;
      const eq = first.indexOf('=');
      if (eq <= 0) continue;
      const name = first.slice(0, eq).trim();
      const value = first.slice(eq + 1).trim();
      if (!value || /max-age=0/i.test(header)) {
        this.cookies.delete(name);
      } else {
        this.cookies.set(name, value);
      }
    }
    return raw;
  }

  header(): string {
    return [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
  }

  hasAny(): boolean {
    return this.cookies.size > 0;
  }

  createFetch(): FetchLike {
    return async (input, init) => {
      const headers = new Headers(init?.headers);
      const cookie = this.header();
      if (cookie && !headers.has('cookie')) {
        headers.set('cookie', cookie);
      }
      const res = await fetch(input, { ...init, headers });
      this.capture(res);
      return res;
    };
  }
}

async function waitUntil(pred: () => Promise<boolean> | boolean, timeoutMs = 15_000, label = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await pred()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
}

function wsEventDataToString(data: unknown): string {
  if (typeof data === 'string') return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8');
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('utf8');
  return String(data);
}

async function hubDesktopApi<T = Record<string, unknown>>(
  composed: Pick<Composed, 'hub' | 'settings'>,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; data: T }> {
  const res = await composed.hub.fetch(
    new Request(`${HUB_ORIGIN}${path}`, {
      method,
      headers: {
        Host: HUB_HOST,
        Origin: HUB_ORIGIN,
        ...(path.startsWith('/api/backend/settings') ? { [DEFS_HEADER]: String(composed.settings.defsRev('backend')) } : {}),
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
    DESKTOP_PEER,
  );
  const text = await res.text();
  const data = (text.trim() ? JSON.parse(text) : {}) as T;
  return { status: res.status, data };
}

interface FakePushDelivery {
  readonly path: string;
  readonly headers: Record<string, string>;
  readonly body: Uint8Array;
}

/** A Web Push service on loopback (the browser vendor's, as the Cloud posts to
 * it): keeps what it is sent and answers 201 Created. */
function startFakePushService(): { readonly url: string; readonly deliveries: FakePushDelivery[]; close(): void } {
  const deliveries: FakePushDelivery[] = [];
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      if (req.method !== 'POST') return new Response(null, { status: 405 });
      const headers: Record<string, string> = {};
      req.headers.forEach((v, k) => {
        headers[k.toLowerCase()] = v;
      });
      deliveries.push({ path: new URL(req.url).pathname, headers, body: new Uint8Array(await req.arrayBuffer()) });
      return new Response(null, { status: 201 });
    },
  });
  return { url: `http://127.0.0.1:${server.port}`, deliveries, close: () => void server.stop(true) };
}

/** The browser's side of a Web Push subscription (PushManager.subscribe) on
 * the fake push service: its P-256 key pair and auth secret, which the push
 * service's deliveries are encrypted to (RFC 8291). */
async function fakeBrowserPushSubscription(endpoint: string): Promise<{
  readonly subscription: BrowserPushSubscriptionLike;
  readonly privateKey: CryptoKey;
  readonly p256dh: string;
  readonly auth: string;
}> {
  const kp = (await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits'])) as CryptoKeyPair;
  const p256dhRaw = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey));
  const authRaw = new Uint8Array(randomBytes(16));
  return {
    subscription: {
      endpoint,
      getKey: (name) => (name === 'p256dh' ? p256dhRaw.slice().buffer : authRaw.slice().buffer),
      unsubscribe: async () => true,
    },
    privateKey: kp.privateKey,
    p256dh: base64UrlEncode(p256dhRaw),
    auth: base64UrlEncode(authRaw),
  };
}

interface LoopbackRtcClientHandle {
  readonly transport: MobileTransport;
  readonly rtcTransport: RtcTransport;
  readonly ticket: IssuedClientSignalingTicket;
  readonly signalMessages: Array<Record<string, unknown>>;
  readonly ws: WebSocket;
  iceRestart(): Promise<void>;
  close(reason?: string): Promise<void>;
}

/**
 * Loopback WebRTC mobile client adapter using a second real Go/Pion `RtcHelperManager`
 * (role `'offerer'`, `includeLoopback: true`) exchanging real SDP offer/answer and
 * trickle ICE candidates through the real Cloud signaling WebSocket `/v1/signal/:hubId`.
 */
async function connectLoopbackMobileRtc(opts: {
  readonly cloud: MobileCloudClient;
  readonly hubId: string;
  readonly deviceId: string;
  readonly rtcBin: string;
  readonly connectTimeoutMs?: number;
}): Promise<LoopbackRtcClientHandle> {
  const ticket = await opts.cloud.issueClientSignalingTicket({
    hubId: opts.hubId,
    deviceId: opts.deviceId,
    requirePairing: true,
  });

  const sessionId = `rtc_e2e_${randomBytes(8).toString('hex')}`;
  const wsUrl = opts.cloud.signalingWebSocketUrl(opts.hubId, ticket.ticket);
  const helper = new RtcHelperManager({
    enabled: true,
    binaryPath: opts.rtcBin,
    args: ['--allow-loopback'],
    idleTimeoutMs: 0,
  });

  const offerer = await helper.openSession({
    role: 'offerer',
    includeLoopback: true,
  });

  const ws = new WebSocket(wsUrl);
  const signalMessages: Array<Record<string, unknown>> = [];
  const pendingLocalIce: Array<{ candidate: string; sdpMid: string | null; sdpMLineIndex: number | null }> = [];
  let closed = false;
  let offerSent = false;

  const sendSignal = (payload: Record<string, unknown>) => {
    if (closed || ws.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify(payload));
  };

  offerer.onIceCandidate((cand) => {
    if (closed || !cand.candidate) return;
    const msg = {
      candidate: cand.candidate,
      sdpMid: cand.sdpMid ?? null,
      sdpMLineIndex: cand.sdpMLineIndex ?? null,
    };
    if (ws.readyState === WebSocket.OPEN && offerSent) {
      sendSignal({ type: 'ice', sessionId, ...msg });
    } else {
      pendingLocalIce.push(msg);
    }
  });

  const sendOfferOnce = async () => {
    if (offerSent || closed) return;
    offerSent = true;
    const offer = await offerer.createOffer();
    if (closed) return;
    sendSignal({ type: 'offer', sessionId, sdp: offer.sdp });
    for (const c of pendingLocalIce.splice(0)) {
      sendSignal({ type: 'ice', sessionId, ...c });
    }
  };

  let wsReadyReject: ((err: Error) => void) | null = null;
  const wsReady = new Promise<void>((resolveReady, rejectReady) => {
    wsReadyReject = rejectReady;
    ws.onopen = () => {
      resolveReady();
    };
    ws.onerror = () => {
      rejectReady(new Error('Cloud signaling WebSocket error'));
    };
  });

  ws.onmessage = (ev) => {
    if (closed) return;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(wsEventDataToString(ev.data)) as Record<string, unknown>;
    } catch {
      return;
    }
    signalMessages.push(msg);

    if (msg.type === 'welcome') {
      void sendOfferOnce().catch((err) => {
        wsReadyReject?.(err instanceof Error ? err : new Error(String(err)));
        offerer.close('offer_failed');
      });
      return;
    }

    if (msg.type === 'revoked') {
      const reason = typeof msg.reason === 'string' ? msg.reason : 'device_revoked';
      offerer.close(reason);
      return;
    }

    if (msg.type === 'answer' && msg.sessionId === sessionId && typeof msg.sdp === 'string') {
      void offerer.setRemoteDescription({ type: 'answer', sdp: msg.sdp }).catch(() => {
        offerer.close('set_remote_answer_failed');
      });
      return;
    }

    if (msg.type === 'ice' && msg.sessionId === sessionId && typeof msg.candidate === 'string') {
      offerer.addIceCandidate({
        candidate: msg.candidate,
        ...(typeof msg.sdpMid === 'string' ? { sdpMid: msg.sdpMid } : {}),
        ...(typeof msg.sdpMLineIndex === 'number' ? { sdpMLineIndex: msg.sdpMLineIndex } : {}),
      });
      return;
    }

    if (msg.type === 'error' && !offerer.isOpen) {
      const code = typeof msg.code === 'string' ? msg.code : 'signaling_error';
      offerer.close(code);
    }
  };

  ws.onclose = (ev) => {
    if (!offerer.isOpen && !closed) {
      offerer.close(ev.reason || 'signaling_closed_before_open');
    }
  };

  try {
    await wsReady;
    const openInfo = await offerer.waitForOpen(opts.connectTimeoutMs ?? 15_000);
    expect(openInfo.maxMessage).toBeGreaterThanOrEqual(MIN_MAX_MESSAGE);
    expect(openInfo.lanes).toEqual(['control', 'events', 'bulk']);
  } catch (err) {
    closed = true;
    try {
      ws.close();
    } catch {
      // ignore
    }
    await helper.shutdown('connect_failed').catch(() => {});
    throw err;
  }

  return {
    transport: offerer as unknown as MobileTransport,
    rtcTransport: offerer,
    ticket,
    signalMessages,
    ws,
    async iceRestart() {
      const completed = new Promise<void>((resolveRestart, rejectRestart) => {
        const timer = setTimeout(() => rejectRestart(new Error('ICE restart timed out')), 10_000);
        offerer.onIceRestart((ev) => {
          if (ev.phase === 'completed') {
            clearTimeout(timer);
            resolveRestart();
          } else if (ev.phase === 'failed') {
            clearTimeout(timer);
            rejectRestart(new Error(ev.message || 'ICE restart failed'));
          }
        });
      });
      sendSignal({ type: 'ice_restart', sessionId });
      const restartOffer = await offerer.iceRestart();
      sendSignal({ type: 'offer', sessionId, sdp: restartOffer.sdp });
      await completed;
    },
    async close(reason = 'test_done') {
      if (closed) return;
      closed = true;
      try {
        offerer.close(reason);
      } catch {
        // ignore
      }
      try {
        ws.close(1000, reason.slice(0, 120));
      } catch {
        // ignore
      }
      await helper.shutdown(reason).catch(() => {});
    },
  };
}

/** The machine executable of this host, built from the sources with the
 * native helpers of dist/native (the node's own terminal core and its
 * pty-holder), as the hub's local machine runs it: the build source the
 * Hub's payloads give for this host's platform. */
function localMachineBuild(dir: string): { exe: string; machine: Payloads['machine'] } {
  const { os, arch } = localPlatform();
  const key = machineKey({ os, arch });
  const exe = join(dir, bareName(key));
  execFileSync(
    process.execPath,
    [
      join(REPO_ROOT, 'backend', 'scripts', 'build.ts'),
      '--out',
      exe,
      '--version',
      'e2e-cloud-mobile',
      '--native',
      join(REPO_ROOT, 'dist', 'native'),
    ],
    { stdio: 'ignore' },
  );
  const bin = readFileSync(exe);
  const digest = createHash('sha256').update(bin).digest('hex');
  return {
    exe,
    machine: async (t) => {
      if (machineKey(t) !== key) throw new Error(`no machine build for ${machineKey(t)} in this test`);
      return { key, digests: async () => ({ exe: digest, source: 'test' }), load: async () => ({ kind: 'gz', bytes: gzipSync(bin) }) };
    },
  };
}

/** Calls a method of machine m's terminal core over a connection of its own
 * (no client of the Hub's terminal protocol). */
async function coreCall<T>(m: Machine, method: string, params: object): Promise<T> {
  const signal = AbortSignal.timeout(15_000);
  const { conn } = await m.open({ op: Op.HCAPI }, { signal, timeoutMs: 15_000 });
  const rest = conn.reader.release();
  const rw = rest === conn.stream ? conn.stream : pairDuplex(rest, conn.stream);
  const { conn: hc } = await Conn.dial(rw, signal);
  try {
    return await hc.call<T>(method, params, { signal });
  } finally {
    hc.close();
  }
}

/** A stand-in for Claude Code, taken for it by its name: the terminal's
 * title, its working screen until ./block exists, then a permission prompt. */
function fakeClaude(dir: string, title: string): string {
  mkdirSync(dir, { recursive: true });
  const script = join(dir, 'claude');
  writeFileSync(
    script,
    `#!/bin/sh
d=$(dirname "$0")
printf '\\033]0;${title}\\007'
printf '\\033[2J\\033[H\\342\\234\\273 Thinking\\342\\200\\246 (3s \\302\\267 esc to interrupt)\\n'
while [ ! -e "$d/block" ]; do sleep 0.1; done
printf '\\033[2J\\033[H Do you want to proceed?\\n \\342\\235\\257 1. Yes\\n   2. No\\n'
while :; do sleep 1; done
`,
  );
  chmodSync(script, 0o700);
  return script;
}

describe('Offline Cloud integration: desktop and Mobile PWA to real Hubs over WebRTC and Noise IK', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterAll(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      try {
        await fn();
      } catch {
        // best-effort teardown
      }
    }
  });

  test('validates sign-in, headless publication, directory and QR pairing, reconnect, mobile ops and scoped revocation', async () => {
    expect(existsSync(DEFAULT_RTC_BIN)).toBe(true);

    // Isolate HOME completely so neither Hub state nor locks ever touch the user's real instance.
    const prevHome = process.env.HOME;
    const tempHome = mkdtempSync(join(process.platform === 'darwin' ? '/tmp' : tmpdir(), 'hie-cloud-'));
    process.env.HOME = tempHome;
    cleanups.push(() => {
      rmSync(tempHome, { recursive: true, force: true });
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      rmSync(tempHome, { recursive: true, force: true });
    });

    // =========================================================================
    // 1. Cloud Bootstrap + Auth + TOTP + Mock OIDC
    // =========================================================================
    const mockOidc: MockOidcServerHandle = await startMockOidcServer({
      hostname: '127.0.0.1',
      port: 0,
      alg: 'RS256',
      clientId: 'e2e-cloud-oidc-client',
      clientSecret: 'e2e-cloud-oidc-secret',
      defaultUser: {
        sub: 'oidc-sub-e2e-1',
        email: 'sso-user@example.com',
        email_verified: true,
        name: 'SSO Tester',
        preferred_username: 'ssotester',
        groups: [],
      },
    });
    cleanups.push(() => mockOidc.close());

    const relay = process.env.CLOUD_TEST_COTURN ? await localRelay(process.env.CLOUD_TEST_COTURN, tempHome) : undefined;
    if (relay) cleanups.push(() => relay.close());
    const cloud: LocalCloudServerHandle = await startLocalCloudServer({
      hostname: '127.0.0.1',
      port: 0,
      dbPath: ':memory:',
      webDistDir: existsSync(CLOUD_WEB_DIST) ? CLOUD_WEB_DIST : null,
      config: {
        // Keep RFC 8628 device-code polling snappy (1s interval) for integration testing.
        deviceCodePollIntervalMs: 100,
        ...(relay?.config ?? { turnSharedSecret: '', turnUrls: [] }),
        // The fake Web Push service of section 3 listens on loopback http.
        allowInsecurePushEndpoints: true,
      },
    });
    cleanups.push(() => cloud.close());

    // Health + static portal serving check (when cloud/web/dist is built).
    const healthRes = await fetch(`${cloud.url}/health`);
    expect(healthRes.status).toBe(200);
    expect(await healthRes.json()).toMatchObject({ ok: true });

    if (existsSync(CLOUD_WEB_DIST)) {
      const indexRes = await fetch(`${cloud.url}/`);
      expect(indexRes.status).toBe(200);
      expect(indexRes.headers.get('content-type') ?? '').toContain('text/html');
      const spaFallbackRes = await fetch(`${cloud.url}/settings`);
      expect(spaFallbackRes.status).toBe(200);
      expect(spaFallbackRes.headers.get('content-type') ?? '').toContain('text/html');
    }

    // Verify GET /api/info before bootstrap.
    const info0Res = await fetch(`${cloud.url}/api/info`);
    expect(info0Res.status).toBe(200);
    const info0 = (await info0Res.json()) as {
      setup_required: boolean;
      oidc_enabled: boolean;
      public_url: string;
      vapid_public_key: string | null;
    };
    expect(info0.setup_required).toBe(true);
    expect(info0.oidc_enabled).toBe(false);
    expect(info0.public_url).toBe(cloud.url);
    expect(typeof info0.vapid_public_key).toBe('string');
    expect(info0.vapid_public_key!.length).toBeGreaterThan(20);
    expect(typeof cloud.bootstrapSecret).toBe('string');

    // Complete POST /api/setup with BOOTSTRAP_SECRET -> receive HttpOnly session cookie.
    const adminJar = new CookieJar();
    const adminFetch = adminJar.createFetch();
    const setupRes = await adminFetch(`${cloud.url}/api/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        secret: cloud.bootstrapSecret,
        username: 'admin',
        password: 'CorrectHorseBatteryStaple!2026',
        email: 'admin@example.com',
      }),
    });
    expect(setupRes.status).toBe(201);
    const setupSetCookies = setupRes.headers.getSetCookie();
    expect(setupSetCookies.some((c) => /HttpOnly/i.test(c))).toBe(true);
    expect(adminJar.hasAny()).toBe(true);
    const setupBody = (await setupRes.json()) as { user: { id: string; username: string; role: string } };
    expect(setupBody.user).toMatchObject({ username: 'admin', role: 'admin' });
    const adminAccountId = setupBody.user.id;

    // Verify setup_required is now false.
    const info1 = (await (await fetch(`${cloud.url}/api/info`)).json()) as { setup_required: boolean };
    expect(info1.setup_required).toBe(false);

    // Verify TOTP 2FA setup -> enable -> password login MFA gate -> MFA completion.
    const totpSetupRes = await adminFetch(`${cloud.url}/api/auth/totp/setup`, { method: 'POST' });
    expect(totpSetupRes.status).toBe(200);
    const totpSetup = (await totpSetupRes.json()) as { secret: string; otpauth_url: string };
    expect(totpSetup.secret.length).toBeGreaterThan(10);
    expect(totpSetup.otpauth_url).toContain('otpauth://totp/');

    const baseStep = Math.floor(Date.now() / 30_000);
    const enableCode = await totpCode(totpSetup.secret, baseStep - 1);
    const totpEnableRes = await adminFetch(`${cloud.url}/api/auth/totp/enable`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: enableCode }),
    });
    expect(totpEnableRes.status).toBe(204);

    // Sign in as the Mobile PWA user via MobileCloudClient (cookie jar, password + TOTP MFA).
    const mobileJar = new CookieJar();
    const mobileCloud = new MobileCloudClient({
      baseUrl: cloud.url,
      fetchImpl: mobileJar.createFetch(),
    });
    const mobileInfo = await mobileCloud.getInfo();
    expect(mobileInfo.setup_required).toBe(false);
    expect(mobileInfo.vapid_public_key).toBe(info0.vapid_public_key);

    const mobileLogin = await mobileCloud.login('admin', 'CorrectHorseBatteryStaple!2026');
    expect(mobileLogin.mfa_required).toBe(true);
    expect(mobileLogin.user.totp_enabled).toBe(true);

    // While MFA is pending, /v1/* MUST be refused!
    let mfaGateErr: unknown;
    try {
      await mobileCloud.listDevices();
    } catch (err) {
      mfaGateErr = err;
    }
    expect(mfaGateErr).toBeInstanceOf(CloudApiError);
    expect((mfaGateErr as CloudApiError).status).toBe(401);
    expect((mfaGateErr as CloudApiError).code).toBe('mfa_required');

    // Replaying the exact TOTP step used during enable MUST be refused (anti-replay totp_last_step).
    let replayErr: unknown;
    try {
      await mobileCloud.verifyMfa(enableCode);
    } catch (err) {
      replayErr = err;
    }
    expect(replayErr).toBeInstanceOf(CloudApiError);
    expect((replayErr as CloudApiError).status).toBe(400);
    expect((replayErr as CloudApiError).code).toBe('invalid_code');

    // Complete MFA step with a fresh newer TOTP step via MobileCloudClient.verifyMfa.
    const nextCode = await totpCode(totpSetup.secret, Math.max(baseStep, Math.floor(Date.now() / 30_000)));
    const mfaVerified = await mobileCloud.verifyMfa(nextCode);
    expect(mfaVerified.user.id).toBe(adminAccountId);
    const mobileMe = await mobileCloud.getMe();
    expect(mobileMe).toMatchObject({ mfa_pending: false, user: { id: adminAccountId, username: 'admin' } });
    expect(await mobileCloud.listDevices()).toEqual([]);

    // Configure OIDC via PUT /api/admin/settings pointing to loopback Mock OIDC IdP.
    const oidcPutRes = await adminFetch(`${cloud.url}/api/admin/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        oidc: {
          enabled: true,
          issuer: mockOidc.url,
          client_id: mockOidc.clientId,
          client_secret: mockOidc.clientSecret,
          scopes: 'openid profile email',
          button_label: 'Sign in with Mock SSO',
          auto_register: true,
          allow_email_link: true,
        },
      }),
    });
    expect(oidcPutRes.status).toBe(200);
    expect(await oidcPutRes.json()).toMatchObject({
      oidc: {
        enabled: true,
        issuer: mockOidc.url,
        client_id: mockOidc.clientId,
        client_secret_set: true,
        redirect_uri: `${cloud.url}/api/auth/oidc/callback`,
      },
    });

    // Verify POST /api/admin/oidc/test succeeds against loopback Mock OIDC.
    const oidcTestRes = await adminFetch(`${cloud.url}/api/admin/oidc/test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ issuer: mockOidc.url }),
    });
    expect(oidcTestRes.status).toBe(200);
    expect(await oidcTestRes.json()).toMatchObject({
      ok: true,
      discovery: {
        issuer: mockOidc.url,
        authorization_endpoint: `${mockOidc.url}/authorize`,
        token_endpoint: `${mockOidc.url}/token`,
        jwks_uri: `${mockOidc.url}/jwks.json`,
      },
    });

    // Verify full OIDC browser redirect flow back to allowed Mobile PWA origin `http://127.0.0.1:5175/`.
    const oidcBrowserJar = new CookieJar();
    const oidcRedirectTarget = 'http://127.0.0.1:5175/';
    const oidcStartRes = await fetch(`${cloud.url}/api/auth/oidc/start?redirect=${encodeURIComponent(oidcRedirectTarget)}`, {
      redirect: 'manual',
    });
    expect(oidcStartRes.status).toBe(302);
    const oidcStateSetCookies = oidcBrowserJar.capture(oidcStartRes);
    expect(oidcStateSetCookies.some((c) => /HttpOnly/i.test(c))).toBe(true);
    const authorizeUrl = oidcStartRes.headers.get('location') ?? '';
    expect(authorizeUrl.startsWith(`${mockOidc.url}/authorize`)).toBe(true);

    const idpAuthRes = await fetch(authorizeUrl, { redirect: 'manual' });
    expect(idpAuthRes.status).toBe(302);
    const callbackUrl = idpAuthRes.headers.get('location') ?? '';
    expect(callbackUrl.startsWith(`${cloud.url}/api/auth/oidc/callback`)).toBe(true);

    const callbackRes = await fetch(callbackUrl, {
      redirect: 'manual',
      headers: { Cookie: oidcBrowserJar.header() },
    });
    expect(callbackRes.status).toBe(302);
    expect(callbackRes.headers.get('location')).toBe(oidcRedirectTarget);
    const oidcSessionCookies = oidcBrowserJar.capture(callbackRes);
    expect(oidcSessionCookies.some((c) => /HttpOnly/i.test(c) && !/Max-Age=0/i.test(c))).toBe(true);

    // Verify OIDC cookie authenticates GET /api/auth/me as the newly auto-registered OIDC user.
    const oidcMeRes = await fetch(`${cloud.url}/api/auth/me`, {
      headers: { Cookie: oidcBrowserJar.header() },
    });
    expect(oidcMeRes.status).toBe(200);
    expect(await oidcMeRes.json()).toMatchObject({
      mfa_pending: false,
      user: {
        email: 'sso-user@example.com',
        oidc_linked: true,
        status: 'active',
      },
    });

    // =========================================================================
    // 2. Real Hub Cloud Login + Publishing + Cloud QR Pairing
    // =========================================================================
    const hubAuditRecords: Array<Record<string, unknown>> = [];
    const hubInstance = `e2e-cm-${randomBytes(4).toString('hex')}`;
    // The local machine's node, built from the sources into the temporary
    // HOME: section 3's terminal agents run in its own terminal core.
    const nodeBuild = localMachineBuild(mkdtempSync(join(tempHome, 'build-')));
    cleanups.push(() => {
      // The instance's node and terminal core, in the temporary HOME (never the user's).
      try {
        execFileSync(nodeBuild.exe, ['node', 'stop', '--instance', hubInstance, '--terminal-core'], {
          env: { ...process.env, HOME: tempHome },
          stdio: 'ignore',
          timeout: 30_000,
        });
      } catch {
        // nothing ran
      }
    });
    const terminalsOfHub = terminalsPlugin();
    const composed = composeHub({
      nodeInstance: hubInstance,
      catalog: builtins().map((p) => (p.manifest.id === terminalsOfHub.manifest.id ? terminalsOfHub : p)),
      payloads: { ...payloadsOf({ files: { get: async () => null } }), machine: nodeBuild.machine },
      controlDir: '',
      localMachineOnly: true,
      // The local machine only, disabled below before the Hub runs: dialed
      // only for section 3 (a node of the temporary HOME and its own terminal
      // core), so the Hub stays strictly self-contained and offline.
      only: [LOCAL_ID],
      guard: new Guard({ allowedOrigins: [HUB_ORIGIN], logger: discard }),
      audit: auditLog((line) => hubAuditRecords.push(JSON.parse(line) as Record<string, unknown>)),
      serveStaticUI: false,
      maintenanceDelayMs: 600_000,
      publish: { headless: true, strictFlags: true },
      rtcBin: DEFAULT_RTC_BIN,
      logger: discard,
    });

    composed.hub.machines.setEnabled(LOCAL_ID, false);
    expect(composed.hub.machines.states()).toMatchObject([{ id: LOCAL_ID, status: 'disabled' }]);

    const hubAbort = new AbortController();
    await composed.publisher.start();
    const hubRunDone = composed.run(hubAbort.signal);
    cleanups.push(async () => {
      hubAbort.abort();
      await hubRunDone;
    });

    // Run the shipped CLI over the private owner socket. Never use the
    // desktop instance or the caller's home, even on error paths.
    const runCli = (...args: string[]) => {
      const child = spawn(nodeBuild.exe, [...args, '--instance', hubInstance], {
        cwd: tempHome,
        env: { ...process.env, HOME: tempHome },
        stdio: 'pipe',
      });
      let out = '';
      child.stdout.setEncoding('utf8').on('data', (text) => {
        out += text;
      });
      child.stderr.resume();
      const exited = new Promise<number | null>((resolve) => {
        child.once('close', resolve);
        child.once('error', () => resolve(null));
      });
      cleanups.push(async () => {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        await exited;
      });
      return { out: () => out, stdin: child.stdin, exited };
    };
    // The private owner socket still works while SSH relays are disabled.
    expect((await hubDesktopApi(composed, 'PUT', '/api/backend/settings', { key: RemoteKey.Ssh, value: 'off' })).status).toBe(200);
    await composed.publisher.reconcile();
    const remoteBeforeLogin = await hubDesktopApi<RemoteStatus>(composed, 'GET', '/api/remote');
    expect(remoteBeforeLogin.status).toBe(200);
    expect(remoteBeforeLogin.data.cloud).toMatchObject({
      url: '',
      signedIn: false,
      publish: false,
      published: false,
      connected: false,
      rtcAvailable: true,
    });

    const cliLogin = runCli('cloud', 'login', '--url', cloud.url + '/');
    await waitUntil(() => cliLogin.out().includes('Code: '), 10000, 'headless login prompt');
    expect(cliLogin.out()).toContain('Open ' + cloud.url + '/device');
    const userCode = cliLogin.out().match(/Code: ([A-Z0-9]{4}-[A-Z0-9]{4})/)?.[1];
    expect(userCode).toBeTruthy();
    if (!userCode) throw new Error('Missing device code');

    // Inspect & approve the device code on Cloud as the authenticated admin user.
    const dcInfoRes = await adminFetch(`${cloud.url}/api/device-code/${encodeURIComponent(userCode)}`);
    expect(dcInfoRes.status).toBe(200);
    expect(await dcInfoRes.json()).toMatchObject({ user_code: userCode, status: 'pending' });

    const dcApproveRes = await adminFetch(`${cloud.url}/api/device-code/${encodeURIComponent(userCode)}/approve`, {
      method: 'POST',
    });
    expect(dcApproveRes.status).toBe(204);

    // Wait for Hub background poller to receive token and report cloud.signedIn === true.
    await waitUntil(
      async () => {
        const st = await hubDesktopApi<RemoteStatus>(composed, 'GET', '/api/remote');
        return st.status === 200 && st.data.cloud.signedIn === true;
      },
      10_000,
      'Hub cloud.signedIn === true',
    );

    expect(await cliLogin.exited).toBe(0);
    const remoteAfterLogin = await hubDesktopApi<RemoteStatus>(composed, 'GET', '/api/remote');
    expect(remoteAfterLogin.data.cloud).toMatchObject({
      signedIn: true,
      user: { id: adminAccountId, username: 'admin' },
      published: false,
      connected: false,
    });

    // Verify hub-cloud.json credentials file was persisted inside temp HOME with mode 0600.
    const cloudCredsFile = join(tempHome, `.${SLUG}-${hubInstance}`, 'hub-cloud.json');
    expect(existsSync(cloudCredsFile)).toBe(true);
    if (process.platform !== 'win32') {
      expect(statSync(cloudCredsFile).mode & 0o777).toBe(0o600);
    }

    const publish = runCli('cloud', 'publish');
    expect(await publish.exited).toBe(0);

    await waitUntil(
      async () => {
        const st = await hubDesktopApi<RemoteStatus>(composed, 'GET', '/api/remote');
        return st.status === 200 && st.data.cloud.published === true && st.data.cloud.connected === true;
      },
      10_000,
      'Hub cloud.published === true && cloud.connected === true',
    );

    // Verify Mobile PWA directory listing sees the published online Hub.
    const directoryHubs = await mobileCloud.listDirectoryHubs();
    expect(directoryHubs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          hubId: composed.identity.hubId,
          published: true,
          online: true,
        }),
      ]),
    );

    // Trigger Cloud QR pairing on Hub (`POST /api/remote/cloud/pair`).
    const startPairRes = await hubDesktopApi<StartCloudPairResult>(composed, 'POST', '/api/remote/cloud/pair', { deviceClass: 'mobile' });
    expect(startPairRes.status).toBe(201);
    const { sessionId: pairSessionId, qrText } = startPairRes.data;

    // Mobile side: parse QR payload + claim pairing with real WebCrypto non-extractable keys + ES256 PoP + MemoryIndexedDbDriver.
    const mobileStore = new MobileNamespaceStore(new MemoryIndexedDbDriver());
    const parsedQr = parseQrPairingPayload(qrText);
    expect(parsedQr.hubId).toBe(composed.identity.hubId);
    expect(parsedQr.sessionId).toBe(pairSessionId);

    const claimed = await claimQrPairing({
      cloud: mobileCloud,
      store: mobileStore,
      accountId: adminAccountId,
      qr: parsedQr,
      deviceName: 'Offline E2E Mobile PWA',
    });
    expect(claimed.session.status).toBe('claimed');
    expect(claimed.session.claimedPopVerified).toBe(true);
    expect(claimed.deviceKeys.noisePrivateKey.extractable).toBe(false);
    expect(claimed.deviceKeys.signingPrivateKey.extractable).toBe(false);
    expect(claimed.deviceKeys.pushPrivateKey.extractable).toBe(false);

    // Hub polls GET /api/remote/cloud/pair/:sid and verifies claimed status + matching key fingerprint.
    const expectedFingerprint = keyFingerprint(claimed.deviceKeys.noisePublicKeyRaw);
    const pollPairRes = await hubDesktopApi<CloudPairStatusResult>(
      composed,
      'GET',
      `/api/remote/cloud/pair/${encodeURIComponent(pairSessionId)}`,
    );
    expect(pollPairRes.status).toBe(200);
    expect(pollPairRes.data).toMatchObject({
      sessionId: pairSessionId,
      status: 'claimed',
      deviceName: 'Offline E2E Mobile PWA',
      fingerprint: expectedFingerprint,
      devicePubkey: claimed.deviceKeys.noisePublicKeyB64Url,
      deviceClass: 'mobile',
    });

    // Hub confirms pairing (registers device locally in PairedDevices + confirms on Cloud).
    const confirmPairRes = await hubDesktopApi<ConfirmCloudPairResult>(
      composed,
      'POST',
      `/api/remote/cloud/pair/${encodeURIComponent(pairSessionId)}/confirm`,
      {
        deviceClass: 'mobile',
        expectedDevicePubkey: claimed.deviceKeys.noisePublicKeyB64Url,
      },
    );
    expect(confirmPairRes.status).toBe(200);
    expect(confirmPairRes.data.device).toMatchObject({
      user: 'owner',
      deviceClass: 'mobile',
      name: 'Offline E2E Mobile PWA',
    });
    expect(confirmPairRes.data.session.status).toBe('confirmed');
    expect(confirmPairRes.data.session.confirmedDeviceId).toBeTruthy();

    // Mobile waits for confirmation and pins the Hub's static X25519 pubkey in IndexedDB namespace.
    const confirmedSession = await waitForPairingConfirmation({
      cloud: mobileCloud,
      sessionId: pairSessionId,
      expiresAt: parsedQr.expiresAt,
      pollIntervalMs: 50,
    });
    const pairingRecord = await finalizeConfirmedPairing({
      store: mobileStore,
      accountId: adminAccountId,
      qr: parsedQr,
      confirmedSession,
      deviceName: 'Offline E2E Mobile PWA',
      hubName: 'E2E Local Hub',
      previous: claimed.previous,
      devicePublicKey: claimed.deviceKeys.noisePublicKeyB64Url,
      pushPubkey: claimed.pushKey.publicKeyB64Url,
    });
    expect(pairingRecord.hubPubkey).toBe(parsedQr.hubPubkey);
    expect(pairingRecord.deviceId).toBe(confirmPairRes.data.session.confirmedDeviceId);

    const storedPairing = await mobileStore.getPairing(adminAccountId, composed.identity.hubId);
    expect(storedPairing?.hubPubkey).toBe(parsedQr.hubPubkey);
    // The Hub kept the push key the claim carried, for its notifications' HPKE.
    expect(storedPairing?.pushPubkey).toBe(claimed.pushKey.publicKeyB64Url);

    // Desktop signs in independently. Nothing crosses from the server console
    // to the client except the human comparison of the two fingerprints.
    {
      const userDataDir = mkdtempSync(join(tempHome, 'desktop-'));
      const local = testHublink({ allowedOrigins: [HUB_ORIGIN] });
      const credentials = join(userDataDir, 'hub-cloud.json');
      const publisher = new HubPublisher({
        hublink: local.server,
        access: local.access,
        settings: local.settings,
        audit: local.audit,
        logger: discard,
        identity: local.identity,
        host: {
          headless: false,
          strictFlags: false,
          nodeInstance: hubInstance,
          selfSignedFile: '',
          cloudFile: credentials,
          rtcBin: DEFAULT_RTC_BIN,
        },
      });
      cleanups.push(local.mount(publisher));
      local.settings.set(RemoteKey.CloudUrl, '', cloud.url);
      await publisher.start();
      // Stand in for the OS keystore while the desktop restarts.
      const secrets = new Map<string, string>();
      const startDesktop = async () => {
        const manager = new RemoteHubManager({
          userDataDir,
          cloudNetwork: relay ? { createWebSocket: relay.createWebSocket } : undefined,
          appVersion: 'e2e',
          rtcBin: DEFAULT_RTC_BIN,
          defaultDeviceName: 'Offline desktop',
          localHub: (path, init) => local.hub.fetch(new Request(HUB_ORIGIN + path, init), DESKTOP_PEER),
          safeStorage: {
            isEncryptionAvailable: () => true,
            encryptString: (value) => {
              const key = randomBytes(16).toString('hex');
              secrets.set(key, value);
              return Buffer.from(key);
            },
            decryptString: (value) => secrets.get(value.toString())!,
          },
        });
        cleanups.push(() => manager.dispose());
        await manager.start();
        return manager;
      };
      const desktop = await startDesktop();
      const login = await desktop.cloudCommand({ action: 'login', url: cloud.url });
      expect(login.phase).toBe('pending');
      if (login.phase !== 'pending') throw new Error('desktop login failed');
      expect((await adminFetch(cloud.url + '/api/device-code/' + login.userCode + '/approve', { method: 'POST' })).status).toBe(204);
      await waitUntil(async () => (await desktop.cloudCommand({ action: 'status' })).phase === 'signedIn', 10000, 'desktop Cloud login');
      expect(existsSync(credentials)).toBe(false);
      expect(await desktop.cloudCommand({ action: 'bind' })).toMatchObject({ phase: 'signedIn' });
      const registration = JSON.parse(readFileSync(credentials, 'utf8'));
      expect(registration.user.id).toBe(adminAccountId);
      expect(registration.token).toBeUndefined();
      expect(registration.registrationId).toBeTruthy();
      expect([...secrets.values()].some((s) => s.includes(registration.registration))).toBe(false);
      local.settings.set(RemoteKey.CloudPublish, '', true);
      await publisher.reconcile();
      await waitUntil(() => publisher.status().cloud.connected, 5000, 'built-in Hub publishes');
      const directory = await desktop.cloudCommand({ action: 'directory' });
      expect(directory.phase).toBe('directory');
      if (directory.phase !== 'directory') throw new Error('desktop directory failed');
      const selection = directory.hubs.find((h) => h.hubId === composed.identity.hubId)!;
      expect(selection.hubPubkey).toBe(parsedQr.hubPubkey);
      const select = { action: 'pair', id: selection.id, hubId: selection.hubId, hubPubkey: selection.hubPubkey } as const;
      expect(await desktop.cloudCommand(select)).toEqual({ phase: 'error', error: 'pairing_window_closed' });
      const cli = runCli('pair', '--cloud');
      await waitUntil(() => cli.out().includes('Hub fingerprint:'), 5000, 'CLI opened pairing');
      const request = await desktop.cloudCommand(select);
      expect(request.phase).toBe('verify');
      if (request.phase !== 'verify') throw new Error('desktop claim failed');
      await waitUntil(() => cli.out().includes('[y/N]'), 5000, 'CLI confirmed claim');
      expect(cli.out()).toContain('Hub fingerprint: ' + request.hubFingerprint);
      expect(cli.out()).toContain('Device fingerprint: ' + request.fingerprint);
      expect((await desktop.listSnapshot('local')).hubs).toHaveLength(0);
      const waiting = desktop.cloudCommand({ action: 'confirm', attemptId: request.attemptId });
      cli.stdin.end('yes\n');
      expect(await cli.exited).toBe(0);
      expect(await waiting).toEqual({ phase: 'paired', id: selection.id });
      const verifyDesktop = async (manager: RemoteHubManager) => {
        const { state, errorCode, session } = await manager.ensureConnected(selection.id);
        expect({ state, errorCode }).toEqual({ state: 'connected', errorCode: undefined });
        expect(session?.transportKind).toBe('rtc');
        expect(session?.mode).toBe('normal');
        expect(Buffer.from(session!.peerStaticPubKey!).toString('base64url')).toBe(selection.hubPubkey);
        const devices = await sendHublinkRequest(session!, new Request(HUB_ORIGIN + '/api/devices'));
        expect(devices.status).toBe(200);
        expect(await devices.json()).toMatchObject({
          hubId: selection.hubId,
          devices: expect.arrayContaining([expect.objectContaining({ name: 'Offline desktop' })]),
        });
      };
      await verifyDesktop(desktop);
      desktop.dispose();
      const restored = await startDesktop();
      await verifyDesktop(restored);
      if (relay) {
        expect(relay.counts.offerer).toBeGreaterThanOrEqual(2);
        expect(relay.counts.answerer).toBeGreaterThanOrEqual(2);
      }
      expect(await restored.cloudCommand({ action: 'remove', id: selection.id })).toEqual({ phase: 'removed' });
      expect((await restored.listSnapshot('local')).hubs).toHaveLength(0);
      expect(existsSync(join(userDataDir, 'cloud-' + selection.id + '.bin'))).toBe(false);
      // The same phone pairs to this second Hub through the directory.
      // A stale removal cannot act on a different pairing of the same key.
      const listed = (await mobileCloud.listDirectoryHubs()).find((h) => h.hubId === local.identity.hubId)!;
      const windowPath = '/api/remote/cloud/window';
      const opened = await hubDesktopApi<CloudPairingWindow>(local, 'POST', windowPath);
      expect(opened.status).toBe(201);
      const windowUrl = windowPath + '/' + opened.data.windowId;
      const qr = directoryPayload(listed, adminAccountId, await mobileCloud.beginDirectoryPairing(listed, AbortSignal.timeout(5000)));
      expect(keyFingerprint(local.identity.staticKeyPair.publicKey)).toBe(opened.data.fingerprint);
      const deviceName = 'Directory phone';
      const phone = await claimQrPairing({ cloud: mobileCloud, store: mobileStore, accountId: adminAccountId, qr, deviceName });
      const requestOnHub = await hubDesktopApi<CloudPairingWindow>(local, 'GET', windowUrl);
      expect(requestOnHub.data.claim).toMatchObject({ fingerprint: expectedFingerprint, deviceClass: 'mobile', sessionId: qr.sessionId });
      const decision = await hubDesktopApi(local, 'POST', windowUrl, {
        sessionId: qr.sessionId,
        devicePubkey: phone.deviceKeys.noisePublicKeyB64Url,
        approve: true,
      });
      expect(decision.status).toBe(200);
      const second = await finalizeConfirmedPairing({
        store: mobileStore,
        accountId: adminAccountId,
        qr,
        deviceName,
        previous: phone.previous,
        confirmedSession: await mobileCloud.getPairingSession(qr.sessionId),
        devicePublicKey: phone.deviceKeys.noisePublicKeyB64Url,
        pushPubkey: phone.pushKey.publicKeyB64Url,
      });
      expect(second.deviceId).toBe(pairingRecord.deviceId);
      const rtc = await connectLoopbackMobileRtc({
        cloud: mobileCloud,
        hubId: second.hubId,
        deviceId: second.deviceId,
        rtcBin: DEFAULT_RTC_BIN,
      });
      try {
        const link = await openMobileHublinkSession(rtc.transport, {
          staticKeyPair: { privateKey: phone.deviceKeys.noisePrivateKey, publicKey: phone.deviceKeys.noisePublicKeyRaw },
          pinnedHubPubkey: second.hubPubkey,
        });
        const remove = (pairingId: string) =>
          hublinkRequest(link.mux, hubHost(second.hubId, SLUG), {
            method: 'DELETE',
            path: '/api/remote/cloud/pairing',
            body: { deviceId: second.deviceId, pairingId },
            signal: AbortSignal.timeout(5000),
          });
        expect((await remove(pairingRecord.cloudPairingId!)).status).toBe(409);
        expect(local.devices.findByPubkey(phone.deviceKeys.noisePublicKeyRaw)).toBeDefined();
        const response = await remove(second.cloudPairingId!).catch(() => undefined);
        expect(response?.status === 200 || link.mux.peerGoaway === 'device_revoked').toBe(true);
        expect(local.devices.findByPubkey(phone.deviceKeys.noisePublicKeyRaw)).toBeUndefined();
        expect(composed.devices.findByPubkey(phone.deviceKeys.noisePublicKeyRaw)).toBeDefined();
      } finally {
        await rtc.close();
      }

      // The portal can retire the built-in publisher without logging out
      // the desktop client or the remote server.
      const revoke = await adminFetch(cloud.url + '/v1/hubs/' + local.identity.hubId + '/registration/' + registration.registrationId, {
        method: 'DELETE',
      });
      expect(revoke.status).toBe(200);
      await waitUntil(() => !publisher.status().cloud.signedIn, 5000, 'built-in registration revoked');
      expect(existsSync(credentials)).toBe(false);
      expect(await restored.cloudCommand({ action: 'directory' })).toMatchObject({
        phase: 'directory',
        hubs: [{ hubId: selection.hubId }],
      });
      expect(await restored.cloudCommand({ action: 'logout' })).toEqual({ phase: 'signedOut' });
      expect(existsSync(join(userDataDir, 'cloud-account.bin'))).toBe(false);
      restored.dispose();
    }

    // =========================================================================
    // 3. Lock-screen notifications (docs/features/53-mobile-pwa.md#notifications):
    //    Web Push subscription on the Cloud -> push target on the Hub over the
    //    phone's session -> an agent blocks while the app is closed -> the Hub's
    //    HPKE ciphertext through the Cloud's relay -> RFC 8291 delivery to the
    //    (fake, loopback) push service -> opened as the phone's Service Worker does
    // =========================================================================
    const pushService = startFakePushService();
    cleanups.push(() => pushService.close());
    const browserPush = await fakeBrowserPushSubscription(`${pushService.url}/push/e2e-${randomBytes(6).toString('hex')}`);

    // 3a) Notifications switched on: the browser's subscription (the Cloud's VAPID key) registered with the Cloud.
    let applicationServerKey: Uint8Array | undefined;
    const registered = await subscribeWebPush({
      cloud: mobileCloud,
      store: mobileStore,
      accountId: adminAccountId,
      hubId: pairingRecord.hubId,
      deviceId: pairingRecord.deviceId,
      vapidPublicKey: mobileInfo.vapid_public_key!,
      requestPermission: async () => 'granted',
      getRegistration: async () => ({
        pushManager: {
          getSubscription: async () => null,
          subscribe: async (options) => {
            applicationServerKey = options.applicationServerKey;
            return browserPush.subscription;
          },
        },
      }),
    });
    expect(base64UrlEncode(applicationServerKey!)).toBe(mobileInfo.vapid_public_key!);
    expect(registered.routingId).toMatch(/^rt/);
    const pushPairing = (await mobileStore.getPairing(adminAccountId, pairingRecord.hubId))!;
    expect(pushPairing.pushRoutingId).toBe(registered.routingId);

    // 3b) The phone tells the Hub its target (`PUT /api/push/target`) over a real WebRTC + Noise IK session.
    const pushRtc = await connectLoopbackMobileRtc({
      cloud: mobileCloud,
      hubId: pairingRecord.hubId,
      deviceId: pairingRecord.deviceId,
      rtcBin: DEFAULT_RTC_BIN,
    });
    const pushSession = await openMobileHublinkSession(pushRtc.transport, {
      staticKeyPair: { privateKey: claimed.deviceKeys.noisePrivateKey, publicKey: claimed.deviceKeys.noisePublicKeyRaw },
      pinnedHubPubkey: pairingRecord.hubPubkey,
      handshakeTimeoutMs: 15_000,
    });
    // What the phone's app hears on its event channel (/ws): its home list's agents.
    const phoneEvents: Array<{ event: string; data: Record<string, unknown> }> = [];
    const pushOps = new MobileOpsClient({ onEvent: (ev) => void phoneEvents.push(ev as (typeof phoneEvents)[number]) });
    pushOps.attachLink(
      new HubOpsLink(pushSession, { hubId: pairingRecord.hubId, slug: SLUG, readyTimeoutMs: 5_000, answerTimeoutMs: 5_000 }),
    );
    expect(await reportPushTarget(pushOps, pushPairing)).toBe(true);
    expect(await pushOps.call('inbox.subscribe').promise).toMatchObject({ ok: true });
    // The Hub's own record of the device (its id is the Hub's, not the Cloud's).
    const hubDevice = composed.devices.findByPubkey(claimed.deviceKeys.noisePublicKeyRaw)!;
    expect(hubDevice).toMatchObject({ deviceClass: 'mobile', user: 'owner' });
    expect(composed.devices.pushTargets()).toEqual([
      expect.objectContaining({
        device: expect.objectContaining({ id: hubDevice.id, deviceClass: 'mobile' }),
        routingId: registered.routingId,
        pushPubkey: claimed.pushKey.publicKeyB64Url,
      }),
    ]);

    // The local machine connects (a node of the temporary HOME), its terminal
    // core is started as Start Terminal Service does, and two coding agents
    // run in terminals of it, started over a connection of their own: no
    // client of the Hub's terminal protocol follows the machine, ever.
    const hubAgents: Array<Record<string, unknown>> = [];
    const stopHubAgents = composed.hub.machines.subscribe({ agent: (ev) => void hubAgents.push(ev.data as Record<string, unknown>) });
    cleanups.push(() => void stopHubAgents());
    composed.hub.machines.setEnabled(LOCAL_ID, true);
    await waitUntil(() => composed.hub.machines.get(LOCAL_ID)!.state().status === 'ready', 60_000, 'the local machine ready');
    expect((await hubDesktopApi(composed, 'POST', `/api/m/${LOCAL_ID}/hc/start`)).status).toBe(200);
    const local = composed.hub.machines.get(LOCAL_ID)!;
    const agentsDir = mkdtempSync(join(tempHome, 'agents-'));
    const runAgent = async (name: string, title: string) => {
      const dir = join(agentsDir, name);
      const script = fakeClaude(dir, title);
      const rec = await coreCall<{ address: string }>(local, 'terminal.run', {
        argv: ['/bin/sh', script],
        cwd: dir,
        keep: true,
        size: { cols: 100, rows: 30 },
      });
      return { dir, address: rec.address };
    };
    const heldAgent = await runAgent('held', 'review the plan');
    const pushAgent = await runAgent('push', 'refactor auth');
    const status = (address: string, want: string) => hubAgents.some((x) => x.terminal === address && x.agent_status === want);
    // The phone's session (and its push target) has the Hub observe the machine itself.
    await waitUntil(() => status(heldAgent.address, 'working') && status(pushAgent.address, 'working'), 30_000, 'both agents working');
    expect(terminalsOfHub.existing(LOCAL_ID)?.isHeld()).toBe(true);

    // 3c) A terminal agent blocks while the app is shown: its home list hears
    //     it (Needs you, the in-app banner), and the Hub holds the lock-screen
    //     notification. The app stays open but its page is hidden (another
    //     app in front, the phone locked: iOS fires no pagehide), so its
    //     session stays; the phone says so (`PUT /api/push/presence`), and the
    //     Hub tells it at once through the Cloud's relay.
    writeFileSync(join(heldAgent.dir, 'block'), '');
    await waitUntil(
      () =>
        phoneEvents.some(
          (e) =>
            e.event === 'agent.update' &&
            e.data.terminal === heldAgent.address &&
            e.data.agent === 'claude' &&
            e.data.agent_status === 'blocked',
        ),
      30_000,
      'the phone hears the agent block',
    );
    await Bun.sleep(1_000);
    await cloud.flushPushQueue();
    expect(pushService.deliveries).toHaveLength(0);
    const hidden = await pushOps.invoke('push.presence', { foreground: false }).promise;
    expect(hidden).toMatchObject({ ok: true, result: { foreground: false } });
    expect(composed.hublink.onlineDeviceIds()).toContain(hubDevice.id);
    expect(composed.hublink.foregroundDeviceIds()).not.toContain(hubDevice.id);
    await waitUntil(() => pushService.deliveries.length > 0, 15_000, 'the held notification once the page is hidden');
    await cloud.flushPushQueue();
    expect(pushService.deliveries).toHaveLength(1);
    const heldEnvelope = new TextDecoder().decode(
      await decryptWebPushAes128Gcm(pushService.deliveries[0]!.body, browserPush.privateKey, browserPush.p256dh, browserPush.auth),
    );
    const heldShown = await resolvePushNotificationDisplay(heldEnvelope, mobileStore, { languages: ['en'] });
    expect(heldShown).toMatchObject({ decrypted: true, fallback: false });
    expect(heldShown.payload).toMatchObject({ kind: 'blocked', terminal: heldAgent.address, machineId: LOCAL_ID });

    // 3d) The app goes away: it closes its session, and the Hub tells it of its agents from now on.
    pushOps.detachLink('app hidden');
    await pushSession.close('app hidden');
    await pushRtc.close('app_hidden');
    await waitUntil(
      () => composed.hublink.activeSessionCount === 0 && !composed.hublink.onlineDeviceIds().includes(hubDevice.id),
      5_000,
      'the phone has no open hublink session',
    );

    // 3e) Nothing follows the machine but the Hub, for the phone's push
    //     target: past the time a connection without subscribers lasts, the
    //     other coding agent waits for the user, as the terminals feature
    //     detects it in the machine's terminal core (terminals/agents.ts).
    await Bun.sleep(11_000);
    expect(terminalsOfHub.existing(LOCAL_ID)?.connection()).toBeTruthy();
    expect(hubAgents.some((x) => x.agent === null)).toBe(false);
    writeFileSync(join(pushAgent.dir, 'block'), '');
    const pushTerminal = pushAgent.address;

    // The Cloud's relay took it for the routing id and delivered it to the push service.
    await waitUntil(() => pushService.deliveries.length > 1, 15_000, 'a Web Push delivery from the Cloud');
    await cloud.flushPushQueue();
    expect(pushService.deliveries).toHaveLength(2);
    const delivery = pushService.deliveries[1]!;
    expect(delivery.path).toBe(new URL(browserPush.subscription.endpoint).pathname);
    expect(delivery.headers['content-encoding']).toBe('aes128gcm');
    expect(delivery.headers.authorization).toMatch(new RegExp(`^vapid t=[\\w-]+\\.[\\w-]+\\.[\\w-]+, k=${mobileInfo.vapid_public_key}$`));

    // What the browser hands the Service Worker: the Cloud's envelope, with the Hub's ciphertext only.
    const envelopeText = new TextDecoder().decode(
      await decryptWebPushAes128Gcm(delivery.body, browserPush.privateKey, browserPush.p256dh, browserPush.auth),
    );
    const envelope = JSON.parse(envelopeText) as { v: number; eventId: string; ciphertext: string };
    expect(Object.keys(envelope).sort()).toEqual(['ciphertext', 'eventId', 'v']);
    expect(envelope.v).toBe(1);
    // The terminal's title (and the agent) travel only inside the ciphertext;
    // the event id, keyed with the hub's key, names no hub, machine or terminal.
    expect(envelopeText).not.toContain('refactor auth');
    expect(envelopeText).not.toContain('claude');
    expect(envelope.eventId).toMatch(/^e[A-Za-z0-9_-]{32}$/);
    for (const name of [composed.identity.hubId, LOCAL_ID, pushTerminal, 'blocked']) expect(envelope.eventId).not.toContain(name);
    const relayed = await cloud.db.first<{ status: string }>('SELECT status FROM push_deliveries WHERE routing_id = ? AND event_id = ?', [
      registered.routingId,
      envelope.eventId,
    ]);
    expect(relayed).toEqual({ status: 'delivered' });

    // The phone's Service Worker opens it with the push key it paired with, and the notification opens that terminal.
    const shown = await resolvePushNotificationDisplay(envelopeText, mobileStore, { languages: ['en'] });
    expect(shown).toMatchObject({ decrypted: true, fallback: false });
    expect(shown.payload).toMatchObject({
      v: 1,
      eventId: envelope.eventId,
      hubId: composed.identity.hubId,
      machineId: LOCAL_ID,
      kind: 'blocked',
      agent: 'claude',
      terminal: pushTerminal,
    });
    expect(shown.payload?.chatId).toBeUndefined();
    const target = new URL(shown.data.url, 'https://pwa.invalid');
    expect(Object.fromEntries(target.searchParams)).toEqual({ hub: composed.identity.hubId, m: LOCAL_ID, terminal: pushTerminal });
    // Neither agent was ever told gone while the Hub observed them.
    expect(hubAgents.some((x) => x.agent === null)).toBe(false);

    // The machine's terminal core and its programs end; the machine is disabled again.
    expect((await hubDesktopApi(composed, 'POST', `/api/m/${LOCAL_ID}/hc/stop`)).status).toBe(200);
    composed.hub.machines.setEnabled(LOCAL_ID, false);
    await waitUntil(() => composed.hub.machines.get(LOCAL_ID)!.state().status === 'disabled', 15_000, 'the local machine disabled');

    // =========================================================================
    // 4. Real WebRTC DataChannel (Go/Pion <-> Go/Pion) + Cloud Signaling
    //    + Noise IK + ICE Restart + Hublink Mobile Ops + Revocation
    // =========================================================================

    // 4a) MITM guard: connecting over real WebRTC with a mismatched pinned Hub static pubkey MUST fail Noise IK!
    const mitmRtc = await connectLoopbackMobileRtc({
      cloud: mobileCloud,
      hubId: pairingRecord.hubId,
      deviceId: pairingRecord.deviceId,
      rtcBin: DEFAULT_RTC_BIN,
    });
    try {
      const wrongPubkey = Buffer.from(composed.identity.staticKeyPair.publicKey);
      wrongPubkey[0] ^= 0xff;
      let mitmErr: unknown;
      try {
        await openMobileHublinkSession(mitmRtc.transport, {
          staticKeyPair: {
            privateKey: claimed.deviceKeys.noisePrivateKey,
            publicKey: claimed.deviceKeys.noisePublicKeyRaw,
          },
          pinnedHubPubkey: wrongPubkey,
          handshakeTimeoutMs: 5_000,
        });
      } catch (err) {
        mitmErr = err;
      }
      // The hub cannot read the first message and closes without a word,
      // which the phone cannot tell from a dropped connection.
      expect(mitmErr).toBeInstanceOf(MobileNoiseError);
      expect((mitmErr as MobileNoiseError).code).toBe('handshake_closed');
    } finally {
      await mitmRtc.close('mitm_check_done');
    }
    await waitUntil(() => composed.hublink.activeSessionCount === 0, 5_000, 'Hub activeSessionCount === 0 after MITM check');

    // 4b) Real WebRTC + Noise IK session with the pinned Hub static X25519 pubkey.
    const rtcClient = await connectLoopbackMobileRtc({
      cloud: mobileCloud,
      hubId: pairingRecord.hubId,
      deviceId: pairingRecord.deviceId,
      rtcBin: DEFAULT_RTC_BIN,
    });
    cleanups.push(() => rtcClient.close('afterAll'));

    expect(rtcClient.ticket.lease).toBeDefined();
    const initialLease = rtcClient.ticket.lease!;

    // Open real Noise IK + L1 Mux session over the real Pion <-> Pion WebRTC DataChannels,
    // strictly authenticating against the Hub's pinned static X25519 public key.
    const mobileSession = await openMobileHublinkSession(rtcClient.transport, {
      staticKeyPair: {
        privateKey: claimed.deviceKeys.noisePrivateKey,
        publicKey: claimed.deviceKeys.noisePublicKeyRaw,
      },
      pinnedHubPubkey: pairingRecord.hubPubkey,
      handshakeTimeoutMs: 15_000,
    });
    cleanups.push(() => mobileSession.close('afterAll'));

    expect(mobileSession.transportKind).toBe('rtc');
    expect(mobileSession.noise.encrypted).toBe(true);
    expect(mobileSession.noise.mode).toBe('normal');

    await waitUntil(() => composed.hublink.activeSessionCount === 1, 5_000, 'Hub activeSessionCount === 1');
    const remoteWithRtc = await hubDesktopApi<RemoteStatus>(composed, 'GET', '/api/remote');
    expect(remoteWithRtc.data.cloud.activeSessions).toBe(1);

    // Verify Hub audit log recorded the real WebRTC mobile session opening.
    expect(
      hubAuditRecords.some(
        (rec) => rec.event === 'hublink.session_open' && rec.transport === 'rtc' && rec.device_class === 'mobile' && rec.mode === 'normal',
      ),
    ).toBe(true);

    // Wire real HubOpsLink + MobileOpsClient onto the live Noise IK + WebRTC session.
    const opsLink = new HubOpsLink(mobileSession, {
      hubId: pairingRecord.hubId,
      slug: SLUG,
      readyTimeoutMs: 5_000,
      answerTimeoutMs: 5_000,
    });
    let plugins: PluginsDocument | undefined;
    const opsClient = new MobileOpsClient({
      onEvent(event) {
        if (event.event === 'plugins.update') plugins = acceptPlugins(plugins, event.data.document, pairingRecord.hubId);
      },
    });
    opsClient.attachLink(opsLink);

    // --- Allowed mobile operations over real WebRTC + Noise IK ---
    // 1) Attention inbox / chat states (`GET /api/p/chat/states`).
    const inboxReply = await opsClient.call('inbox.list').promise;
    expect(inboxReply.ok).toBe(true);

    // 2) Live inbox subscription (`/ws` WebSocket channel over L1 mux).
    const inboxSubReply = await opsClient.invoke('inbox.subscribe').promise;
    expect(inboxSubReply).toMatchObject({ ok: true, result: { subscribed: true } });

    // The same boot owns the phone's initial read and the live switches.
    const initial = await opsClient.call('hub.plugins', {}).promise;
    if (!initial.ok) throw Error('hub.plugins failed');
    const document = acceptPlugins(undefined, initial.result, pairingRecord.hubId);
    const pricing = (doc?: PluginsDocument) => doc?.plugins.find((p) => p.id === 'pricing')?.state;
    expect(pricing(document)?.kind).toBe('active');
    for (const value of [false, true]) {
      const result = await hubDesktopApi(composed, 'PUT', '/api/backend/settings', { key: 'plugins.pricing.enabled', value });
      expect(result.status).toBe(200);
      await waitUntil(() => pricing(plugins)?.kind === (value ? 'active' : 'off'), 10_000, 'the phone to see the effective switch');
    }
    expect(plugins?.bootId).toBe(document?.bootId);
    expect(pricing(plugins)).not.toEqual(pricing(document));

    const termListReply = await opsClient.call('terminal.list', { machineId: 'm_offline' }).promise;
    expect(termListReply.ok).toBe(false);

    // 4) The paired phone can inspect the same Hub configuration as the desktop.
    const virtualHost = hubHost(pairingRecord.hubId, SLUG);
    const machinesRes = await hublinkRequest(mobileSession.mux, virtualHost, { method: 'GET', path: '/api/machines' });
    expect(machinesRes.status).toBe(200);

    const configRes = await hublinkRequest(mobileSession.mux, virtualHost, { method: 'GET', path: '/api/backend/config' });
    expect(configRes.status).toBe(200);
    expect(configRes.json()).toMatchObject({ device_class: 'mobile' });
    const remote = await hublinkRequest(mobileSession.mux, virtualHost, { method: 'GET', path: '/api/remote' });
    expect(remote.status).toBe(200);

    // Verify real in-process ICE restart through Cloud signaling WS keeps Noise IK + Hublink alive!
    await rtcClient.iceRestart();
    expect(mobileSession.closed).toBe(false);
    expect(rtcClient.rtcTransport.iceRestartCount).toBe(1);
    const postRestartInbox = await opsClient.call('inbox.list').promise;
    expect(postRestartInbox.ok).toBe(true);

    // Verify 5-minute session lease renewal works before revocation.
    const renewed = await mobileCloud.renewSessionLease(initialLease.lease.id, initialLease.leaseToken);
    expect(renewed.lease.renewedCount).toBe(1);

    // --- Cloud Device Revocation: immediate kick + refusal of future tickets/leases ---
    const sessionClosed = new Promise<string>((resolveClose) => {
      mobileSession.onClose((reason) => resolveClose(reason));
    });

    await mobileCloud.revokeDevice(pairingRecord.deviceId);

    // Active WebRTC + Noise IK + Hublink session MUST close promptly on BOTH Mobile and Hub!
    const closeReason = await Promise.race([
      sessionClosed,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('Timed out waiting for mobile session close after revocation')), 10_000),
      ),
    ]);
    expect(closeReason.length).toBeGreaterThan(0);
    expect(mobileSession.closed).toBe(true);
    expect(rtcClient.signalMessages.some((m) => m.type === 'revoked' && m.reason === 'device_revoked')).toBe(true);

    await waitUntil(
      () => composed.hublink.activeSessionCount === 0 && composed.publisher.status().cloud.activeSessions === 0,
      10_000,
      'Hub active WebRTC + hublink sessions dropped to 0 after Cloud revocation',
    );
    expect(hubAuditRecords.some((rec) => rec.event === 'hublink.session_close' && rec.transport === 'rtc')).toBe(true);
    // Cloud device revocation also propagates to Hub's local PairedDevices and cleans hub-cloud.json.
    expect(composed.devices.findByPubkey(claimed.deviceKeys.noisePublicKeyRaw)).toBeUndefined();
    expect(composed.devices.isRevoked(claimed.deviceKeys.noisePublicKeyRaw)).toBe(true);
    // Its push target went with it: the Hub tells it of nothing more.
    expect(composed.devices.pushTargets()).toEqual([]);
    expect(hubAuditRecords.some((rec) => rec.event === 'device.revoke' && rec.via === 'cloud_revocation')).toBe(true);
    expect(readFileSync(cloudCredsFile, 'utf8')).not.toContain(pairingRecord.deviceId);

    // Subsequent signaling ticket issuance fails (`403 device_revoked`).
    let ticketErr: unknown;
    try {
      await mobileCloud.issueClientSignalingTicket({
        hubId: pairingRecord.hubId,
        deviceId: pairingRecord.deviceId,
        requirePairing: true,
      });
    } catch (err) {
      ticketErr = err;
    }
    expect(ticketErr).toBeInstanceOf(CloudApiError);
    expect((ticketErr as CloudApiError).status).toBe(403);
    expect((ticketErr as CloudApiError).code).toBe('device_revoked');

    // Subsequent lease creation (`POST /v1/leases`) fails (`403 device_revoked`).
    const newLeaseRes = await adminFetch(`${cloud.url}/v1/leases`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        hubId: pairingRecord.hubId,
        deviceId: pairingRecord.deviceId,
        requirePairing: true,
      }),
    });
    expect(newLeaseRes.status).toBe(403);
    expect(await newLeaseRes.json()).toMatchObject({ error: 'device_revoked' });

    // Subsequent renewal of the previously issued lease fails (`403`).
    let renewErr: unknown;
    try {
      await mobileCloud.renewSessionLease(initialLease.lease.id, initialLease.leaseToken);
    } catch (err) {
      renewErr = err;
    }
    expect(renewErr).toBeInstanceOf(CloudApiError);
    expect((renewErr as CloudApiError).status).toBe(403);
    expect(['lease_revoked', 'device_revoked']).toContain((renewErr as CloudApiError).code);
  }, 180_000);
});
