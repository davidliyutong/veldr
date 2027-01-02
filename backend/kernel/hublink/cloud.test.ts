// Offline unit tests for Hub Cloud connectivity, credentials storage,
// device-code login, signaling WS, lazy WebRTC answerer bridge into HublinkServer
// (with real Noise IK handshake), bidirectional revocation and Cloud QR pairing.
import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tempDir } from '#shared/testdata/tempdir.ts';
import { nativeDevDir } from '#shared/lib/nativedev.ts';
import { REPO_ROOT } from '#shared/lib/repo.ts';
import { SLUG } from '#shared/lib/brand.ts';
import { discard } from '#shared/lib/log.ts';
import { generateX25519KeyPair } from '#shared/proto/hublink/crypto.ts';
import { HUBLINK_API_VERSION, HUBLINK_PROTO_VERSION } from '#shared/proto/hublink/hello.ts';
import { createMemoryTransportPair } from '#shared/proto/hublink/memory.ts';
import { keyFingerprint } from '#shared/proto/pairing/request.ts';
import { openClientSession } from '#shared/proto/hublink/session.ts';
import type { Transport } from '#shared/proto/hublink/transport.ts';
import type {
  RtcIceCandidate,
  RtcOpenInfo,
  RtcSessionDescription,
  RtcSessionOptions,
  RtcTransport,
} from '#shared/proto/hublink-transports/rtc.ts';
import { PairedDevices } from '../devices/index.ts';
import { waitFor } from '../testing.ts';
import { sendHublinkRequest } from '#shared/proto/hublink/bridge.ts';
import {
  HubCloudConnector,
  hubPubkeyBase64Url,
  loadCloudCredentials,
  removeCloudCredentials,
  saveCloudCredentials,
  type HubRegistration,
  type CloudFetch,
  type CloudRtcHelper,
  type CloudWebSocketLike,
  type CloudWebSocketOptions,
} from './cloud.ts';
import { cloudNetwork, hubSignalingWsUrl } from '#shared/cloud/http.ts';
import { CloudDeviceLogin } from '#shared/cloud/login.ts';
import { registerPublisher } from '#shared/cloud/registration.ts';
import { cloudUrlRefusal, isLoopbackCloudUrl, normalizeCloudUrl } from './listen.ts';
import { RemoteErrorCode, type OfferEndpoints } from './remote-types.ts';
import { testHublink } from './testing.ts';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

const waitUntil = (pred: () => boolean, timeoutMs = 2_000, label = 'condition'): Promise<void> => waitFor(label, pred, timeoutMs);

/** Deterministic in-memory mock WebSocket for signaling tests. */
class FakeWebSocket implements CloudWebSocketLike {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readyState = 0; // CONNECTING
  readonly sent: Array<Record<string, unknown>> = [];
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string | Uint8Array | ArrayBuffer }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  onclose: ((ev: { code?: number; reason?: string }) => void) | null = null;

  constructor(url: string, options?: CloudWebSocketOptions) {
    this.url = url;
    this.headers = { ...(options?.headers ?? {}) };
  }

  open(): void {
    if (this.readyState !== 0) return;
    this.readyState = 1; // OPEN
    this.onopen?.();
  }

  deliver(msg: Record<string, unknown>): void {
    this.onmessage?.({ data: JSON.stringify(msg) });
  }

  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }

  close(code = 1000, reason = ''): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }
}

interface FakeRtcSession {
  readonly transport: RtcTransport;
  readonly clientEnd: Transport;
  readonly opts: RtcSessionOptions;
  readonly remoteDescs: RtcSessionDescription[];
  readonly remoteIce: RtcIceCandidate[];
  readonly emitLocalIce: (cand: RtcIceCandidate) => void;
  readonly markOpen: () => void;
  readonly isClosed: () => boolean;
  readonly closeReasons: string[];
}

/** In-memory mock CloudRtcHelper backed by createMemoryTransportPair() so real Noise IK sessions run over it! */
class FakeRtcHelper implements CloudRtcHelper {
  isEnabled = false;
  isRunning = false;
  readonly sessions: FakeRtcSession[] = [];
  shutdownCalls = 0;
  private nextSid = 1;

  async setEnabled(enabled: boolean): Promise<void> {
    this.isEnabled = enabled;
    if (!enabled) await this.shutdown('remote_disabled');
  }

  async openSession(opts: RtcSessionOptions): Promise<RtcTransport> {
    if (!this.isEnabled) throw new Error('rtc disabled');
    this.isRunning = true;
    const sid = this.nextSid++;
    const pair = createMemoryTransportPair();
    const remoteDescs: RtcSessionDescription[] = [];
    const remoteIce: RtcIceCandidate[] = [];
    const closeReasons: string[] = [];
    const iceListeners = new Set<(c: RtcIceCandidate) => void>();
    const closeListeners = new Set<(r: string) => void>();
    let opened = false;
    let closed = false;
    let resolveOpen: ((info: RtcOpenInfo) => void) | undefined;
    let rejectOpen: ((err: Error) => void) | undefined;
    const openPromise = new Promise<RtcOpenInfo>((resolve, reject) => {
      resolveOpen = resolve;
      rejectOpen = reject;
    });

    const finishClose = (reason: string) => {
      if (closed) return;
      closed = true;
      closeReasons.push(reason);
      rejectOpen?.(new Error(`closed: ${reason}`));
      pair.server.close(reason);
      for (const fn of [...closeListeners]) fn(reason);
      closeListeners.clear();
    };
    pair.server.onClose((r) => finishClose(r));

    const transport: RtcTransport = {
      kind: 'rtc',
      sid,
      role: opts.role,
      maxMessage: pair.server.maxMessage,
      lanes: pair.server.lanes,
      get isOpen() {
        return opened;
      },
      iceRestartCount: 0,
      async createOffer() {
        return { type: 'offer', sdp: `v=0\r\na=offer-${sid}\r\n` };
      },
      async createAnswer() {
        return { type: 'answer', sdp: `v=0\r\na=answer-${sid}-${remoteDescs.length}\r\n` };
      },
      async setRemoteDescription(desc) {
        remoteDescs.push(desc);
      },
      addIceCandidate(cand) {
        remoteIce.push(cand);
      },
      async iceRestart() {
        return { type: 'offer', sdp: `v=0\r\na=restart-${sid}\r\n`, iceRestart: true };
      },
      waitForOpen() {
        return openPromise;
      },
      onIceCandidate(fn) {
        iceListeners.add(fn);
      },
      onStateChange() {},
      onIceRestart() {},
      onError: () => () => {},
      close(reason = 'closed') {
        finishClose(reason);
      },
      onClose(fn) {
        if (closed) queueMicrotask(() => fn(closeReasons[0] ?? 'closed'));
        else closeListeners.add(fn);
      },
    };

    const record: FakeRtcSession = {
      transport,
      clientEnd: pair.client,
      opts,
      remoteDescs,
      remoteIce,
      emitLocalIce: (cand) => {
        for (const fn of [...iceListeners]) fn(cand);
      },
      markOpen: () => {
        if (opened || closed) return;
        opened = true;
        resolveOpen?.({ maxMessage: pair.server.maxMessage, lanes: ['control', 'events', 'bulk'] });
      },
      isClosed: () => closed,
      closeReasons,
    };
    this.sessions.push(record);
    return transport;
  }

  async shutdown(reason = 'shutdown'): Promise<void> {
    this.shutdownCalls++;
    this.isRunning = false;
    for (const s of this.sessions) s.transport.close(reason);
  }
}

function makeHarness(
  opts: {
    fetch?: CloudFetch;
    exchange?: CloudFetch;
    endpoints?: () => OfferEndpoints;
    credentialsFile?: string;
    rtcHelper?: CloudRtcHelper;
    nativeAddonPath?: string;
    now?: () => number;
    reconnectBaseMs?: number;
    pingIntervalMs?: number;
    offline?: boolean;
  } = {},
) {
  const dir = tempDir('hl-cloud-');
  const rig = testHublink();
  cleanups.push(rig.mount());
  const { records, audit, access, identity, devices, hub, server: hublink } = rig;
  const sockets: FakeWebSocket[] = [];
  const rtcHelper = opts.rtcHelper ?? new FakeRtcHelper();
  let stateChanges = 0;

  const credFile = opts.credentialsFile ?? join(dir, 'hub-cloud.json');
  const cloud = new HubCloudConnector({
    hublink,
    identity,
    access,
    audit,
    logger: discard,
    credentialsFile: credFile,
    nativeAddonPath: opts.nativeAddonPath,
    hubName: () => 'studio-mac',
    offerEndpoints: opts.endpoints ?? (() => ({})),
    onStateChange: () => {
      stateChanges++;
      access.notify('remote');
    },
    fetch: async (input, init) => {
      if (input.endsWith('/session')) {
        if (opts.exchange) return opts.exchange(input, init);
        const secret = new Headers(init?.headers).get('authorization')?.slice(7);
        return jsonRes({ token: 'access_' + secret, expiresAt: (opts.now?.() ?? Date.now()) + 900000 });
      }
      if (input.endsWith('/registration'))
        return jsonRes({ registration: 'grant_1', registrationId: 'reg', accountId: 'usr_9', hubId: identity.hubId });
      return opts.fetch?.(input, init) ?? new Response('{}', { status: 404 });
    },
    createWebSocket: (url, options) => {
      const ws = new FakeWebSocket(url, options);
      sockets.push(ws);
      return ws;
    },
    rtcHelper,
    now: opts.now,
    reconnectBaseMs: opts.reconnectBaseMs ?? 20,
    reconnectMaxMs: 60,
    pingIntervalMs: opts.pingIntervalMs ?? 60_000,
    offline: opts.offline,
  });

  cleanups.push(() => cloud.close());

  return {
    dir,
    credFile,
    records,
    access,
    identity,
    devices,
    hub,
    hublink,
    cloud,
    sockets,
    rtcHelper: rtcHelper as FakeRtcHelper,
    stateChanges: () => stateChanges,
  };
}

const jsonRes = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

describe('cloud URL validation and derivation', () => {
  test('accepts empty, https://, and loopback http:// URLs; refuses insecure/malformed URLs', () => {
    for (const ok of [
      '',
      'https://cloud.example.com',
      'https://cloud.example.com/',
      'https://cloud.example.com:8443/sub',
      'http://127.0.0.1:8787',
      'http://127.0.0.1',
      'http://localhost:8787',
      'http://[::1]:8787',
    ]) {
      expect(cloudUrlRefusal(ok)).toBeUndefined();
    }

    for (const bad of [
      'http://cloud.example.com',
      'http://127.0.0.1.evil.com:8787',
      'ftp://cloud.example.com',
      'wss://cloud.example.com',
      'https://user:secret@cloud.example.com',
      'https://cloud.example.com?token=1',
      'https://cloud.example.com#frag',
      ' https://cloud.example.com',
      'not-a-url',
      `https://${'a'.repeat(510)}.example`,
    ]) {
      expect(cloudUrlRefusal(bad)).toBeString();
    }

    expect(normalizeCloudUrl('https://cloud.example.com///')).toBe('https://cloud.example.com');
    expect(normalizeCloudUrl('http://127.0.0.1:8787/')).toBe('http://127.0.0.1:8787');
    expect(isLoopbackCloudUrl('http://127.0.0.1:8787')).toBe(true);
    expect(isLoopbackCloudUrl('http://localhost:8787')).toBe(true);
    expect(isLoopbackCloudUrl('https://cloud.example.com')).toBe(false);
    expect(hubSignalingWsUrl('https://cloud.example.com/base/', 'hub_1')).toBe('wss://cloud.example.com/base/v1/signal/hub_1');
    expect(hubSignalingWsUrl('http://127.0.0.1:8787', 'hub_1')).toBe('ws://127.0.0.1:8787/v1/signal/hub_1');
  });
});

test('a sign-in names a Cloud server without hub registration', async () => {
  let error: string | undefined;
  const failed = Promise.withResolvers<void>();
  const { http } = cloudNetwork({
    fetch: async (url) => {
      if (url.endsWith('/poll')) return jsonRes({ token: 'account', user: { id: 'alice', username: 'Alice' } });
      if (url.endsWith('/registration')) return jsonRes({ error: 'not_found' }, 404);
      return jsonRes({ device_code: 'd', user_code: 'ABCD-1234', verification_url: 'https://cloud.example.com/device', interval: 0.05 });
    },
  });
  const login = new CloudDeviceLogin({
    clientName: () => 'Hub',
    http,
    now: Date.now,
    isClosed: () => false,
    getCloudUrl: () => 'https://cloud.example.com',
    requireConfiguredUrl: () => 'https://cloud.example.com',
    saveCredentials: async (session, signal) => {
      await registerPublisher(http, session, { hubId: 'hub', hubPubkey: 'key', name: 'Hub' }, signal);
    },
    setLastError: (code) => {
      error = code;
      if (code) failed.resolve();
    },
    onStateChange: () => {},
  });
  await login.start();
  await failed.promise;
  expect(error).toBe('cloud_outdated');
});

describe('cloud credentials store (hub-cloud.json)', () => {
  test('saves atomically with mode 0600, loads cleanly, and refuses symlinks', () => {
    const dir = tempDir('hl-cloud-');
    const file = join(dir, 'hub-cloud.json');
    const sample: HubRegistration = {
      url: 'https://cloud.example.com/',
      registrationId: 'reg',
      registration: 'tok_secret_123',
      user: { id: 'usr_1', username: 'alice', email: 'alice@example.com', displayName: 'Alice' },
      savedAt: 1_700_000_000_000,
      cloudDevices: { ['a'.repeat(64)]: { id: 'dev_cloud_1', pairingId: 'old' } },
    };

    saveCloudCredentials(file, sample);
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600);
    if (process.platform !== 'win32') chmodSync(file, 0o644);
    const loaded = loadCloudCredentials(file);
    expect(loaded).toEqual({ ...sample, url: 'https://cloud.example.com' });
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600);

    removeCloudCredentials(file);
    expect(existsSync(file)).toBe(false);
    expect(loadCloudCredentials(file)).toBeNull();

    // Non-regular files (directories everywhere, symlinks on POSIX) are refused on read, write and remove.
    const dirPath = join(dir, 'not-a-file');
    mkdirSync(dirPath);
    expect(() => loadCloudCredentials(dirPath)).toThrow('not a regular file');
    expect(() => saveCloudCredentials(dirPath, sample)).toThrow('non-regular file');
    expect(() => removeCloudCredentials(dirPath)).toThrow('non-regular file');

    if (process.platform !== 'win32') {
      const real = join(dir, 'target.json');
      writeFileSync(real, '{}');
      const link = join(dir, 'link.json');
      symlinkSync(real, link);
      expect(() => loadCloudCredentials(link)).toThrow('not a regular file');
      expect(() => saveCloudCredentials(link, sample)).toThrow('non-regular file');
      expect(() => removeCloudCredentials(link)).toThrow('non-regular file');
    }
  });

  test('clearing or changing remote.cloud.url invalidates credentials bound to another URL', async () => {
    const dir = tempDir('hl-cloud-');
    const credFile = join(dir, 'hub-cloud.json');
    saveCloudCredentials(credFile, {
      url: 'https://cloud-a.example.com',
      registrationId: 'reg',
      registration: 'tok_a',
      user: { id: 'u1', username: 'alice', email: null, displayName: null },
      savedAt: 1_700_000_000_000,
    });

    const h = makeHarness({ credentialsFile: credFile });
    await h.cloud.reconcile({ url: 'https://cloud-a.example.com', publish: false, locked: false, endpoints: {} });
    expect(h.cloud.status().signedIn).toBe(true);
    expect(h.cloud.status().user?.username).toBe('alice');

    // Switching URL invalidates credentials bound to cloud-a and deletes file.
    await h.cloud.reconcile({ url: 'https://cloud-b.example.com', publish: false, locked: false, endpoints: {} });
    expect(h.cloud.status().signedIn).toBe(false);
    expect(h.cloud.status().user).toBeUndefined();
    expect(existsSync(credFile)).toBe(false);
  });
});

describe('nativeDevDir', () => {
  test('resolves dist/native only from source runs, never in compiled executables', () => {
    expect(nativeDevDir(true)).toBeUndefined();
    expect(nativeDevDir(false)).toBe(join(REPO_ROOT, 'dist', 'native'));
  });
});

describe('device-code login & logout', () => {
  test('verification stays on the configured service and uses the displayed code', async () => {
    const url = 'https://cloud.example.com/team';
    const verification_url = url + '/device';
    let complete = 'https://other.example.com/device?code=TEST-1234';
    const h = makeHarness({
      fetch: async () => jsonRes({ device_code: 'private', user_code: 'TEST-1234', verification_url, verification_url_complete: complete }),
    });
    await h.cloud.reconcile({ url, publish: false, locked: false, endpoints: {} });
    await expect(h.cloud.startLogin()).rejects.toMatchObject({ code: 'upstream_error' });
    complete = verification_url + '?code=TEST-9876';
    await expect(h.cloud.startLogin()).rejects.toMatchObject({ code: 'upstream_error' });
    expect(h.cloud.status().pendingLogin).toBeUndefined();
    complete = verification_url + '?code=TEST-1234';
    expect((await h.cloud.startLogin()).verificationUrlComplete).toBe(complete);
    h.cloud.cancelLogin();
  });

  test('a replaced or cancelled login cannot start polling after a late device code', async () => {
    const replies: ((response: Response) => void)[] = [];
    const signals: AbortSignal[] = [];
    const h = makeHarness({
      fetch: async (_url, init) => {
        signals.push(init!.signal!);
        return new Promise<Response>((resolve) => replies.push(resolve));
      },
    });
    await h.cloud.reconcile({ url: 'https://cloud.example.com', publish: false, locked: false, endpoints: {} });
    const old = h.cloud.startLogin().catch((e) => e.code);
    const next = h.cloud.startLogin().catch((e) => e.code);
    expect(signals[0].aborted).toBe(true);
    h.cloud.cancelLogin();
    expect(signals[1].aborted).toBe(true);
    for (const reply of replies)
      reply(jsonRes({ device_code: 'test', user_code: 'ABC', verification_url: 'https://cloud.example.com/device' }));
    expect(await Promise.all([old, next])).toEqual(['cancelled', 'cancelled']);
    expect(h.cloud.status().pendingLogin).toBeUndefined();
    expect(signals.length).toBe(2);
  });

  test('revalidates the durable registration when only its short service session was rejected', async () => {
    const url = 'https://cloud.example.com';
    const credentialsFile = join(tempDir('hub-access-'), 'hub-cloud.json');
    saveCloudCredentials(credentialsFile, {
      url,
      registrationId: 'reg',
      registration: 'durable',
      user: { id: 'u1', username: 'alice', email: null, displayName: null },
      savedAt: Date.now(),
    });
    const exchanged: string[] = [];
    const h = makeHarness({
      credentialsFile,
      exchange: async (_url, init) => {
        exchanged.push(new Headers(init?.headers).get('authorization')!);
        return exchanged.length === 1
          ? jsonRes({ token: 'first', expiresAt: Date.now() + 900000 })
          : jsonRes({ error: 'registration_revoked' }, 401);
      },
      fetch: async () => jsonRes({ error: 'publisher_session_expired' }, 401),
    });
    const desired = { url, publish: true, locked: false, endpoints: {} };
    await h.cloud.reconcile(desired);
    expect(h.cloud.status()).toMatchObject({ signedIn: true, published: false });
    expect(h.cloud.pushRelay()).toBeNull();
    expect(existsSync(credentialsFile)).toBe(true);
    await h.cloud.reconcile(desired);
    expect(exchanged).toEqual(['Bearer durable', 'Bearer durable']);
    expect(h.cloud.status()).toMatchObject({ signedIn: false, error: RemoteErrorCode.CloudAuthExpired });
    expect(existsSync(credentialsFile)).toBe(false);
  });

  test('polls authorization_pending -> slow_down -> 200, persists 0600 credentials and notifies /ws', async () => {
    const calls: Array<{ url: string; method: string; body: unknown; auth: string | null }> = [];
    let polls = 0;
    const h = makeHarness({
      fetch: async (input, init) => {
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        const headers = new Headers(init?.headers);
        calls.push({ url: input, method: init?.method ?? 'GET', body, auth: headers.get('authorization') });
        if (input.endsWith('/api/device-code/start')) {
          return jsonRes({
            device_code: 'dc_secret_xyz',
            user_code: 'ABCD-1234',
            verification_url: 'https://cloud.example.com/device',
            verification_url_complete: 'https://cloud.example.com/device?code=ABCD-1234',
            interval: 0.02,
            expires_in: 600,
          });
        }
        if (input.endsWith('/api/device-code/poll')) {
          polls++;
          if (polls === 1) return jsonRes({ error: 'authorization_pending', message: 'waiting' }, 400);
          return jsonRes({
            token: 'bearer_live_token',
            user: { id: 'usr_9', username: 'alice', email: 'alice@example.com', display_name: 'Alice Chen' },
            session: { id: 'sess_1' },
          });
        }
        if (input.endsWith('/api/auth/logout')) {
          return new Response(null, { status: 204 });
        }
        return jsonRes({ error: 'not_found' }, 404);
      },
    });

    await h.cloud.reconcile({ url: 'https://cloud.example.com', publish: false, locked: false, endpoints: {} });
    const pending = await h.cloud.startLogin();
    expect(pending.userCode).toBe('ABCD-1234');
    expect(pending.verificationUrl).toBe('https://cloud.example.com/device');
    expect(pending.verificationUrlComplete).toBe('https://cloud.example.com/device?code=ABCD-1234');
    // Status never leaks device_code or token.
    const statusWhilePending = JSON.stringify(h.cloud.status());
    expect(statusWhilePending).not.toContain('dc_secret_xyz');

    await waitUntil(() => h.cloud.status().signedIn, 2_000, 'device-code login completion');
    const st = h.cloud.status();
    expect(st.signedIn).toBe(true);
    expect(st.pendingLogin).toBeUndefined();
    expect(st.user).toEqual({ id: 'usr_9', username: 'alice', email: 'alice@example.com', displayName: 'Alice Chen' });
    expect(JSON.stringify(st)).not.toContain('bearer_live_token');
    expect(existsSync(h.credFile)).toBe(true);
    expect(readFileSync(h.credFile, 'utf8')).not.toContain('bearer_live_token');
    expect(readFileSync(h.credFile, 'utf8')).toContain('grant_1');
    expect(h.stateChanges()).toBeGreaterThanOrEqual(2);

    // Logout clears credentials and calls Cloud /api/auth/logout best-effort.
    await h.cloud.logout();
    expect(h.cloud.status().signedIn).toBe(false);
    expect(existsSync(h.credFile)).toBe(false);
    expect(calls.some((c) => c.url === 'https://cloud.example.com/api/auth/logout' && c.auth === 'Bearer bearer_live_token')).toBe(true);
  });

  test('handles cancelLogin, access_denied, and expired_token cleanly', async () => {
    let mode: 'pending' | 'denied' | 'expired' = 'pending';
    const h = makeHarness({
      fetch: async (input) => {
        if (input.endsWith('/api/device-code/start')) {
          return jsonRes({
            device_code: 'dc_1',
            user_code: 'WXYZ-9999',
            verification_url: 'https://cloud.example.com/device',
            verification_url_complete: 'https://cloud.example.com/device?code=WXYZ-9999',
            interval: 0.02,
            expires_in: 600,
          });
        }
        if (mode === 'denied') return jsonRes({ error: 'access_denied', message: 'denied' }, 400);
        if (mode === 'expired') return jsonRes({ error: 'expired_token', message: 'expired' }, 400);
        return jsonRes({ error: 'authorization_pending', message: 'pending' }, 400);
      },
    });
    await h.cloud.reconcile({ url: 'https://cloud.example.com', publish: false, locked: false, endpoints: {} });

    await h.cloud.startLogin();
    expect(h.cloud.status().pendingLogin?.userCode).toBe('WXYZ-9999');
    h.cloud.cancelLogin();
    expect(h.cloud.status().pendingLogin).toBeUndefined();

    mode = 'denied';
    await h.cloud.startLogin();
    await waitUntil(() => h.cloud.status().error === RemoteErrorCode.CloudLoginDenied, 2_000, 'login denied');
    expect(h.cloud.status().pendingLogin).toBeUndefined();

    mode = 'expired';
    await h.cloud.startLogin();
    await waitUntil(() => h.cloud.status().error === RemoteErrorCode.CloudLoginExpired, 2_000, 'login expired');
    expect(h.cloud.status().pendingLogin).toBeUndefined();
  });
});

describe('Cloud publishing, signaling WebSocket, WebRTC answerer bridge & Noise IK', () => {
  test('disabling Cloud retires an in-flight publication before its late response', async () => {
    const credentialsFile = join(tempDir('hl-cloud-'), 'hub-cloud.json');
    const url = 'https://cloud.example.com';
    saveCloudCredentials(credentialsFile, {
      url,
      registrationId: 'reg',
      registration: 'fixture',
      user: { id: 'u1', username: 'alice', email: null, displayName: null },
      savedAt: Date.now(),
    });
    let reply!: (response: Response) => void;
    let signal!: AbortSignal;
    let unpublishes = 0;
    const h = makeHarness({
      credentialsFile,
      fetch: async (input, init) => {
        if (init?.method === 'PUT') {
          signal = init.signal!;
          return new Promise<Response>((resolve) => {
            reply = resolve;
          });
        }
        if (input.endsWith('/publish')) unpublishes++;
        return jsonRes({ ok: true });
      },
    });
    const disabled = { url, publish: false, locked: false, endpoints: {} };
    await h.cloud.reconcile(disabled);
    const pending = h.cloud.reconcile({ ...disabled, publish: true });
    await h.cloud.reconcile(disabled);
    expect(signal.aborted).toBe(true);
    reply(jsonRes({ error: 'unauthenticated' }, 401));
    await pending;
    expect(h.cloud.status()).toMatchObject({ signedIn: true, published: false, connected: false });
    expect(h.sockets).toHaveLength(0);
    expect(unpublishes).toBe(1);
  });

  test('registers hub with base64url pubkey, relays SDP/ICE, accepts real Noise IK session, handles ICE restart & revocation', async () => {
    const httpCalls: Array<{ method: string; url: string; body: unknown; auth: string | null }> = [];
    const h = makeHarness({
      endpoints: () => ({
        wss: [{ url: 'wss://self-signed.local:8443/hublink', pin: 'sha256/AAAA' }, { url: 'wss://trusted.example.com:8443/hublink' }],
      }),
      fetch: async (input, init) => {
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        const headers = new Headers(init?.headers);
        httpCalls.push({ method: init?.method ?? 'GET', url: input, body, auth: headers.get('authorization') });
        if (input.includes('/v1/hubs/') && init?.method === 'PUT') {
          return jsonRes({ hub: { hubId: h.identity.hubId, published: true } });
        }
        if (input.endsWith('/v1/signal/tickets')) {
          return jsonRes(
            {
              ticketId: 'tkt_1',
              ticket: 'secret-ticket-1',
              hubId: h.identity.hubId,
              role: 'hub',
              expiresAt: Date.now() + 60_000,
              turn: {
                urls: ['turn:turn.example.com:3478'],
                username: '1700000300:hub',
                credential: 'hmac-cred',
                ttlSeconds: 300,
                expiresAt: Date.now() + 300_000,
              },
            },
            201,
          );
        }
        if (input.includes('/pairings/') && init?.method === 'DELETE') {
          return jsonRes({ ok: true });
        }
        if (input.endsWith('/publish')) {
          return jsonRes({ hub: { hubId: h.identity.hubId, published: false } });
        }
        return jsonRes({ ok: true });
      },
    });

    // Seed stored credentials for loopback Cloud URL (tests includeLoopback: true too!).
    const mobileKp = generateX25519KeyPair();
    const mobile2Kp = generateX25519KeyPair();
    const pairedMobile = h.devices.register({
      pubkey: mobileKp.publicKey,
      name: 'iPhone',
      user: 'owner',
      deviceClass: 'mobile',
    });
    const pairedMobile2 = h.devices.register({
      pubkey: mobile2Kp.publicKey,
      name: 'iPad',
      user: 'owner',
      deviceClass: 'mobile',
    });
    saveCloudCredentials(h.credFile, {
      url: 'http://127.0.0.1:8787',
      registrationId: 'reg',
      registration: 'hub_tok_1',
      user: { id: 'u1', username: 'owner', email: null, displayName: null },
      savedAt: Date.now(),
      cloudDevices: {
        [pairedMobile.pubkey]: { id: 'dev_cloud_mobile_1', pairingId: 'old' },
        [pairedMobile2.pubkey]: { id: 'dev_cloud_mobile_2', pairingId: 'old' },
      },
    });

    // Reload via fresh harness or reconcile with seeded file:
    const h2 = makeHarness({
      credentialsFile: h.credFile,
      endpoints: () => ({
        wss: [{ url: 'wss://self-signed.local:8443/hublink', pin: 'sha256/AAAA' }, { url: 'wss://trusted.example.com:8443/hublink' }],
      }),
      fetch: async (input, init) => {
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        const headers = new Headers(init?.headers);
        httpCalls.push({ method: init?.method ?? 'GET', url: input, body, auth: headers.get('authorization') });
        if (input.includes('/v1/hubs/') && init?.method === 'PUT') {
          return jsonRes({ hub: { hubId: h2.identity.hubId, published: true } });
        }
        if (input.endsWith('/v1/signal/tickets')) {
          return jsonRes(
            {
              ticketId: 'tkt_1',
              ticket: 'secret-ticket-1',
              hubId: h2.identity.hubId,
              role: 'hub',
              expiresAt: Date.now() + 60_000,
              turn: {
                urls: ['turn:turn.example.com:3478'],
                username: '1700000300:hub',
                credential: 'hmac-cred',
                ttlSeconds: 300,
                expiresAt: Date.now() + 300_000,
              },
            },
            201,
          );
        }
        return jsonRes({ ok: true });
      },
    });
    const pairedOnH2 = h2.devices.register({
      pubkey: mobileKp.publicKey,
      name: 'iPhone',
      user: 'owner',
      deviceClass: 'mobile',
    });
    const paired2OnH2 = h2.devices.register({
      pubkey: mobile2Kp.publicKey,
      name: 'iPad',
      user: 'owner',
      deviceClass: 'mobile',
    });

    await h2.cloud.reconcile({
      url: 'http://127.0.0.1:8787',
      publish: true,
      locked: false,
      endpoints: {
        wss: [{ url: 'wss://self-signed.local:8443/hublink', pin: 'sha256/AAAA' }, { url: 'wss://trusted.example.com:8443/hublink' }],
      },
    });

    // Verify PUT /v1/hubs/:hubId payload: 32-byte base64url hubPubkey & trusted-only WSS + rtc.
    const putCall = httpCalls.find((c) => c.method === 'PUT' && c.url.includes(`/v1/hubs/${h2.identity.hubId}`));
    expect(putCall).toBeDefined();
    expect(putCall!.body).toMatchObject({
      name: 'studio-mac',
      hubPubkey: hubPubkeyBase64Url(h2.identity),
      published: true,
      endpoints: [
        { kind: 'wss', url: 'wss://trusted.example.com:8443/hublink', priority: 10 },
        { kind: 'rtc', priority: 100 },
      ],
    });
    expect(Buffer.from((putCall!.body as { hubPubkey: string }).hubPubkey, 'base64url').byteLength).toBe(32);

    // Signaling WebSocket opened with ws:// for loopback URL and X-Signaling-Ticket header (no ticket in query string).
    expect(h2.sockets.length).toBe(1);
    const ws = h2.sockets[0]!;
    expect(ws.url).toBe(`ws://127.0.0.1:8787/v1/signal/${h2.identity.hubId}`);
    expect(ws.url).not.toContain('ticket=');
    expect(ws.headers).toEqual({ 'X-Signaling-Ticket': 'secret-ticket-1' });
    ws.open();
    ws.deliver({
      type: 'welcome',
      hubId: h2.identity.hubId,
      role: 'hub',
      peerId: `hub:${h2.identity.hubId}`,
      deviceId: null,
      hubOnline: true,
      ts: Date.now(),
    });
    expect(h2.cloud.status()).toMatchObject({ published: true, connected: true, signedIn: true, activeSessions: 0 });

    // Incoming client peer joins, sends SDP offer and an immediate trickle ICE candidate.
    ws.deliver({
      type: 'peer_joined',
      hubId: h2.identity.hubId,
      peerId: 'peer_phone_1',
      deviceId: 'dev_cloud_mobile_1',
      deviceClass: 'mobile',
      leaseId: 'lease_1',
      ts: Date.now(),
    });
    ws.deliver({
      type: 'offer',
      sessionId: 'rtc_sess_1',
      sdp: 'v=0\r\na=client-offer-1\r\n',
      fromPeerId: 'peer_phone_1',
      fromDeviceId: 'dev_cloud_mobile_1',
      fromRole: 'client',
    });
    ws.deliver({
      type: 'ice',
      sessionId: 'rtc_sess_1',
      candidate: 'candidate:1 1 UDP 2122252543 127.0.0.1 54321 typ host',
      sdpMid: '0',
      sdpMLineIndex: 0,
      fromPeerId: 'peer_phone_1',
      fromDeviceId: 'dev_cloud_mobile_1',
      fromRole: 'client',
    });

    await waitUntil(() => ws.sent.some((m) => m.type === 'answer'), 2_000, 'SDP answer sent');
    expect(h2.rtcHelper.sessions.length).toBe(1);
    const rtcSess = h2.rtcHelper.sessions[0]!;
    expect(rtcSess.opts).toMatchObject({
      role: 'answerer',
      includeLoopback: true,
      iceServers: [{ urls: ['turn:turn.example.com:3478'], username: '1700000300:hub', credential: 'hmac-cred' }],
    });
    expect(rtcSess.remoteDescs).toEqual([{ type: 'offer', sdp: 'v=0\r\na=client-offer-1\r\n' }]);
    expect(rtcSess.remoteIce).toEqual([
      { candidate: 'candidate:1 1 UDP 2122252543 127.0.0.1 54321 typ host', sdpMid: '0', sdpMLineIndex: 0 },
    ]);
    expect(ws.sent.find((m) => m.type === 'answer')).toEqual({
      type: 'answer',
      targetPeerId: 'peer_phone_1',
      sessionId: 'rtc_sess_1',
      sdp: 'v=0\r\na=answer-1-1\r\n',
    });

    // Outbound ICE candidate from helper relays back with exact cloud protocol fields.
    rtcSess.emitLocalIce({ candidate: 'candidate:2 1 UDP 1 127.0.0.1 54322 typ host', sdpMid: '0', sdpMLineIndex: 0 });
    expect(ws.sent.find((m) => m.type === 'ice')).toEqual({
      type: 'ice',
      targetPeerId: 'peer_phone_1',
      sessionId: 'rtc_sess_1',
      candidate: 'candidate:2 1 UDP 1 127.0.0.1 54322 typ host',
      sdpMid: '0',
      sdpMLineIndex: 0,
    });

    // DataChannels open -> HublinkServer accepts the rtc Transport and authenticates Noise IK!
    rtcSess.markOpen();
    const clientSession = await openClientSession(rtcSess.clientEnd, {
      hello: {
        proto: { min: HUBLINK_PROTO_VERSION, max: HUBLINK_PROTO_VERSION },
        api: { min: HUBLINK_API_VERSION, max: HUBLINK_API_VERSION },
        caps: [],
        build: 'mobile-test',
      },
      staticKeyPair: mobileKp,
      serverStaticPubKey: h2.identity.staticKeyPair.publicKey,
    });
    cleanups.push(() => clientSession.close());
    expect(clientSession.mode).toBe('normal');
    expect(h2.hublink.onlineDeviceIds()).toEqual([pairedOnH2.id]);

    const host = `${h2.identity.hubId}.hub.${SLUG}.localhost`;
    const statesRes = await sendHublinkRequest(clientSession, {
      method: 'GET',
      url: `https://${host}/api/p/chat/states`,
      headers: { Host: host },
    });
    expect(statesRes.status).toBe(200);

    // In-process ICE restart renegotiates on the same RtcTransport without dropping Noise IK!
    ws.deliver({
      type: 'ice_restart',
      sessionId: 'rtc_sess_1',
      fromPeerId: 'peer_phone_1',
      fromDeviceId: 'dev_cloud_mobile_1',
      fromRole: 'client',
    });
    ws.deliver({
      type: 'offer',
      sessionId: 'rtc_sess_1',
      sdp: 'v=0\r\na=client-restart-offer\r\n',
      fromPeerId: 'peer_phone_1',
      fromDeviceId: 'dev_cloud_mobile_1',
      fromRole: 'client',
    });
    await waitUntil(() => ws.sent.filter((m) => m.type === 'answer').length === 2, 2_000, 'ICE restart answer');
    expect(h2.rtcHelper.sessions.length).toBe(1);
    expect(rtcSess.isClosed()).toBe(false);

    // Signaling drop triggers exponential backoff reconnect without closing open P2P session!
    ws.close(1006, 'network_blip');
    expect(rtcSess.isClosed()).toBe(false);
    await waitUntil(() => h2.sockets.length >= 2, 2_000, 'signaling reconnect');
    const ws2 = h2.sockets[1]!;
    ws2.open();

    // Cloud `revoked` signaling event immediately closes matching RTC session, revokes local PairedDevices,
    // cleans hub-cloud.json, and does NOT echo a redundant Cloud HTTP revoke!
    ws2.deliver({ type: 'revoked', deviceId: 'dev_cloud_mobile_1', reason: 'device_revoked' });
    expect(rtcSess.isClosed()).toBe(true);
    expect(h2.cloud.status().activeSessions).toBe(0);
    expect(h2.devices.get(pairedOnH2.id)).toBeUndefined();
    expect(h2.devices.isRevoked(mobileKp.publicKey)).toBe(true);
    expect(loadCloudCredentials(h.credFile)?.cloudDevices?.[pairedOnH2.pubkey]).toBeUndefined();
    expect(loadCloudCredentials(h.credFile)?.cloudDevices?.[paired2OnH2.pubkey]?.id).toBe('dev_cloud_mobile_2');
    expect(httpCalls.some((c) => c.url.endsWith('/pairings/dev_cloud_mobile_1/old'))).toBe(false);

    // Local revocation is scoped to this pairing, including its generation.
    h2.devices.revoke(paired2OnH2.id);
    await waitUntil(() => httpCalls.some((c) => c.url.endsWith('/pairings/dev_cloud_mobile_2/old')), 2_000, 'cloud revoke notify');
    expect(httpCalls.some((c) => c.url.endsWith('/pairings/dev_cloud_mobile_1/old'))).toBe(false);
  });

  test('Cloud device_revoked signaling revokes local PairedDevices, kicks direct sessions, and never echoes Cloud HTTP revoke', async () => {
    const dir = tempDir('hl-cloud-');
    const credFile = join(dir, 'hub-cloud.json');
    const phoneKp = generateX25519KeyPair();
    const revokeHttpCalls: string[] = [];

    const seed = new PairedDevices();
    const seededDev = seed.register({
      pubkey: phoneKp.publicKey,
      name: 'Lost Phone',
      user: 'owner',
      deviceClass: 'mobile',
    });
    saveCloudCredentials(credFile, {
      url: 'https://cloud.example.com',
      registrationId: 'reg',
      registration: 'tok_rev',
      user: { id: 'u1', username: 'owner', email: null, displayName: null },
      savedAt: Date.now(),
      cloudDevices: { [seededDev.pubkey]: { id: 'dev_cloud_lost_1', pairingId: 'old' } },
    });

    const h = makeHarness({
      credentialsFile: credFile,
      fetch: async (input, init) => {
        if (input.includes('/v1/hubs/') && init?.method === 'PUT') {
          return jsonRes({ hub: { hubId: h.identity.hubId, published: true } });
        }
        if (input.endsWith('/v1/signal/tickets')) {
          return jsonRes(
            {
              ticketId: 'tkt_rev',
              ticket: 'rev-ticket-1',
              hubId: h.identity.hubId,
              role: 'hub',
              expiresAt: Date.now() + 60_000,
            },
            201,
          );
        }
        if (input.includes('/pairings/') && init?.method === 'DELETE') {
          revokeHttpCalls.push(input);
          return jsonRes({ ok: true });
        }
        return jsonRes({ ok: true });
      },
    });
    const localDev = h.devices.register({
      pubkey: phoneKp.publicKey,
      name: 'Lost Phone',
      user: 'owner',
      deviceClass: 'mobile',
    });

    // Also attach an active direct (non-RTC) Hublink session simulating a direct WSS connection.
    const directPair = createMemoryTransportPair();
    void h.hublink.acceptTransport(directPair.server, { remote: 'wss:203.0.113.10' });
    const directClient = await openClientSession(directPair.client, {
      hello: {
        proto: { min: HUBLINK_PROTO_VERSION, max: HUBLINK_PROTO_VERSION },
        api: { min: HUBLINK_API_VERSION, max: HUBLINK_API_VERSION },
        caps: [],
        build: 'mobile-wss',
      },
      staticKeyPair: phoneKp,
      serverStaticPubKey: h.identity.staticKeyPair.publicKey,
    });
    cleanups.push(() => directClient.close());
    expect(h.hublink.onlineDeviceIds()).toEqual([localDev.id]);

    await h.cloud.reconcile({ url: 'https://cloud.example.com', publish: true, locked: false, endpoints: {} });
    expect(h.sockets).toHaveLength(1);
    const ws = h.sockets[0]!;
    expect(ws.url).toBe(`wss://cloud.example.com/v1/signal/${h.identity.hubId}`);
    expect(ws.headers).toEqual({ 'X-Signaling-Ticket': 'rev-ticket-1' });
    ws.open();

    // Non-device_revoked reason (e.g. lease_revoked) does not wipe local PairedDevices.
    ws.deliver({ type: 'revoked', deviceId: 'dev_cloud_lost_1', reason: 'lease_revoked' });
    expect(h.devices.get(localDev.id)).toBeDefined();

    // Cloud Portal device_revoked immediately revokes local PairedDevices, kicks direct WSS session,
    // removes cloudDevices mapping from hub-cloud.json, and does NOT echo HTTP revoke back to Cloud.
    ws.deliver({ type: 'revoked', deviceId: 'dev_cloud_lost_1', reason: 'device_revoked' });
    expect(h.devices.get(localDev.id)).toBeUndefined();
    expect(h.devices.findByPubkey(phoneKp.publicKey)).toBeUndefined();
    expect(h.devices.isRevoked(phoneKp.publicKey)).toBe(true);
    expect(h.hublink.onlineDeviceIds()).toEqual([]);
    expect(loadCloudCredentials(credFile)?.cloudDevices).toBeUndefined();
    expect(
      h
        .records()
        .some(
          (r) =>
            r.event === 'device.revoke' &&
            r.device === localDev.id &&
            r.cloud_device_id === 'dev_cloud_lost_1' &&
            r.via === 'cloud_revocation',
        ),
    ).toBe(true);

    // Give any accidental async HTTP revoke call a chance to fire and confirm none did.
    await new Promise((r) => setTimeout(r, 0));
    expect(revokeHttpCalls).toEqual([]);
  });
});

describe('directory pairing', () => {
  test.each(['request changed', 'receipt changed', 'window closed', 'deadline passed'] as const)(
    'rejects a Cloud acknowledgement after %s',
    async (cause) => {
      const url = 'https://cloud.example.com/selfhost';
      const credentialsFile = join(tempDir('directory-'), 'hub-cloud.json');
      let now = 1000000;
      saveCloudCredentials(credentialsFile, {
        url,
        registrationId: 'reg',
        registration: 'secret',
        user: { id: 'u', username: 'alice', email: null, displayName: null },
        savedAt: now,
      });
      const grant = Promise.withResolvers<Response>();
      const started = Promise.withResolvers<void>();
      const key = Buffer.from(generateX25519KeyPair().publicKey).toString('base64url');
      const request = {
        id: 'pair_1',
        directoryWindow: 'win',
        hubId: '',
        hubPubkey: '',
        accountId: 'u',
        challenge: 'original',
        status: 'claimed',
        claimedDeviceClass: 'desktop',
        claimedDeviceName: 'Lab',
        claimedDevicePubkey: key,
        claimedPopVerified: true,
        expiresAt: now + 300000,
      };
      const h = makeHarness({
        credentialsFile,
        now: () => now,
        fetch: async (input, init) => {
          if (input.endsWith('/pairing-window')) return jsonRes({ windowId: 'win', expiresAt: request.expiresAt });
          if (input.endsWith('/pairing-window/win')) return jsonRes({ sessions: [request] });
          if (input.endsWith('/v1/signal/tickets')) return jsonRes({ ticket: 'ticket' });
          if (init?.method === 'PUT') return jsonRes({ hub: { hubId: request.hubId, published: true } });
          if (input.endsWith('/confirm')) {
            started.resolve();
            return grant.promise;
          }
          return jsonRes({ session: request });
        },
      });
      request.hubId = h.identity.hubId;
      request.hubPubkey = hubPubkeyBase64Url(h.identity);
      await h.cloud.reconcile({ url, publish: true, locked: false, endpoints: {} });
      const w = await h.cloud.openWindow();
      expect(w.windowId).not.toBe(request.directoryWindow);
      const { claim } = await h.cloud.readWindow(w.windowId);
      expect(claim?.devicePubkey).toBe(key);
      await expect(h.cloud.confirmCloudPair(request.id, { deviceClass: 'desktop', expectedDevicePubkey: key })).rejects.toMatchObject({
        code: 'conflict',
      });
      await expect(h.cloud.decideWindow(w.windowId, request.id, 'different', true)).rejects.toMatchObject({ code: 'conflict' });
      if (cause === 'request changed') request.challenge = 'changed';
      const accept = h.cloud.decideWindow(w.windowId, request.id, key, true);
      if (cause !== 'request changed') {
        await started.promise;
        expect(h.devices.list()).toEqual([]);
        if (cause === 'window closed') await h.cloud.closeWindow(w.windowId);
        if (cause === 'deadline passed') now = request.expiresAt;
        if (cause === 'receipt changed') request.challenge = 'changed';
        grant.resolve(jsonRes({ session: { ...request, status: 'confirmed', confirmedDeviceId: 'device_1' } }));
      }
      await expect(accept).rejects.toBeDefined();
      expect(h.devices.list()).toEqual([]);
      expect(loadCloudCredentials(credentialsFile)?.cloudDevices).toBeUndefined();
      if (cause === 'window closed') {
        const replacement = await h.cloud.openWindow();
        await h.cloud.readWindow(replacement.windowId);
        await expect(h.cloud.decideWindow(w.windowId, request.id, key, true)).rejects.toMatchObject({ code: 'pairing_code_expired' });
        expect(h.devices.list()).toEqual([]);
      }
    },
  );
});

describe('Cloud QR pairing lifecycle', () => {
  test.each(['mismatched receipt', 'logout', 'local revocation', 'Cloud revocation'] as const)(
    'a delayed Cloud acknowledgement cannot pair after %s',
    async (cause) => {
      const credFile = join(tempDir('hl-cloud-'), 'hub-cloud.json');
      const url = 'https://cloud.example.com';
      saveCloudCredentials(credFile, {
        url,
        registrationId: 'reg',
        registration: 'example',
        user: { id: 'u', username: 'alice', email: null, displayName: null },
        savedAt: Date.now(),
      });
      const pubkey = Buffer.from(generateX25519KeyPair().publicKey).toString('base64url');
      const started = Promise.withResolvers<void>();
      const response = Promise.withResolvers<Response>();
      const session = {
        id: 'pair_1',
        hubId: '',
        claimedDevicePubkey: pubkey,
        claimedPopVerified: true,
        claimedDeviceClass: 'mobile',
        expiresAt: Date.now() + 300000,
      };
      const h = makeHarness({
        credentialsFile: credFile,
        fetch: async (input, init) => {
          expect(init?.redirect).toBe('error');
          if (input.endsWith('/confirm')) {
            started.resolve();
            return response.promise;
          }
          if (input.endsWith('/v1/signal/tickets'))
            return jsonRes(
              { ticketId: 'tkt_rev', ticket: 'rev-ticket', hubId: session.hubId, role: 'hub', expiresAt: session.expiresAt },
              201,
            );
          if (init?.method === 'PUT') return jsonRes({ hub: { hubId: session.hubId, published: true } });
          if (input.endsWith('/logout')) return new Response(null, { status: 204 });
          return jsonRes({ session: { ...session, status: 'claimed' } });
        },
      });
      session.hubId = h.identity.hubId;
      await h.cloud.reconcile({ url, publish: cause === 'Cloud revocation', locked: false, endpoints: {} });
      const ws = h.sockets[0];
      ws?.open();
      const pending = h.cloud.confirmCloudPair(session.id, { expectedDevicePubkey: pubkey });
      await started.promise;
      expect(h.devices.list()).toEqual([]);
      if (cause === 'logout') await h.cloud.logout();
      if (cause === 'Cloud revocation') ws!.deliver({ type: 'revoked', deviceId: 'dev_new', reason: 'device_revoked' });
      if (cause === 'local revocation') {
        const other = h.devices.register({ pubkey, name: 'Existing phone', deviceClass: 'mobile' });
        h.devices.revoke(other.id);
      }
      const id = cause === 'mismatched receipt' ? 'pair_2' : session.id;
      response.resolve(jsonRes({ session: { ...session, id, confirmedDeviceId: 'dev_new', status: 'confirmed' } }));
      if (cause === 'logout') await expect(pending).rejects.toBeDefined();
      else await expect(pending).rejects.toMatchObject({ code: 'conflict' });
      expect(h.devices.list()).toEqual([]);
    },
  );

  test('starts QR session with trusted WSS directEndpoints, shows fingerprint and registers only after Cloud confirmation', async () => {
    const phoneKp = generateX25519KeyPair();
    const phonePubB64 = Buffer.from(phoneKp.publicKey).toString('base64url');
    const phonePushB64 = Buffer.from(generateX25519KeyPair().publicKey).toString('base64url');
    const expectedFp = keyFingerprint(phoneKp.publicKey);
    let sessionStatus: 'open' | 'claimed' | 'confirmed' = 'open';
    let failConfirm = false;
    let createBody: Record<string, unknown> | undefined;
    const revokeCalls: string[] = [];

    const oldRevoke = Promise.withResolvers<Response>();
    const credFile = join(tempDir('hl-cloud-'), 'hub-cloud.json');
    saveCloudCredentials(credFile, {
      url: 'https://cloud.example.com',
      registrationId: 'reg',
      registration: 'tok_pair',
      user: { id: 'u1', username: 'alice', email: null, displayName: null },
      savedAt: Date.now(),
      cloudDevices: { [Buffer.from(phoneKp.publicKey).toString('hex')]: { id: 'dev_old', pairingId: 'old' } },
    });

    const h = makeHarness({
      credentialsFile: credFile,
      endpoints: () => ({
        wss: [{ url: 'wss://pinned.local:8443/hublink', pin: 'sha256/PINNED' }, { url: 'wss://hub.tail.ts.net:8443/hublink' }],
      }),
      fetch: async (input, init) => {
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
        if (input.includes('/v1/hubs/') && init?.method === 'PUT') {
          return jsonRes({ hub: { hubId: h.identity.hubId, published: false } });
        }
        if (input.endsWith('/v1/pairing/sessions') && init?.method === 'POST') {
          createBody = body;
          const expiresAt = Date.now() + 300_000;
          return jsonRes(
            {
              session: { id: 'pair_1', hubId: h.identity.hubId, status: 'open', expiresAt },
              credential: 'cred_secret_1',
              qrPayload: {
                v: 1,
                sessionId: 'pair_1',
                hubId: h.identity.hubId,
                hubPubkey: hubPubkeyBase64Url(h.identity),
                credential: 'cred_secret_1',
                challenge: 'chal_1',
                expiresAt,
                directEndpoints: body?.directEndpoints,
              },
            },
            201,
          );
        }
        if (input.endsWith('/v1/pairing/sessions/pair_1') && (init?.method ?? 'GET') === 'GET') {
          return jsonRes({
            session: {
              id: 'pair_1',
              hubId: h.identity.hubId,
              status: sessionStatus,
              claimedDeviceId: null,
              claimedDevicePubkey: sessionStatus === 'open' ? null : phonePubB64,
              claimedDeviceClass: sessionStatus === 'open' ? null : 'mobile',
              claimedDeviceName: sessionStatus === 'open' ? null : 'Pixel 9',
              claimedPushPubkey: sessionStatus === 'open' ? null : phonePushB64,
              claimedPopVerified: sessionStatus !== 'open',
              confirmedDeviceId: sessionStatus === 'confirmed' ? 'dev_cloud_42' : null,
              expiresAt: Date.now() + 300_000,
            },
          });
        }
        if (input.endsWith('/v1/pairing/sessions/pair_1/confirm') && init?.method === 'POST') {
          if (failConfirm) return jsonRes({ error: 'internal_error', message: 'cloud down' }, 500);
          // Neither signaling updates nor another device's pairing invalidate this claim.
          h.access.notify('remote');
          const other = h.devices.register({ pubkey: generateX25519KeyPair().publicKey, name: 'Other' });
          h.devices.revoke(other.id);
          sessionStatus = 'confirmed';
          return jsonRes({
            session: {
              id: 'pair_1',
              hubId: h.identity.hubId,
              status: 'confirmed',
              claimedDeviceId: null,
              claimedDevicePubkey: phonePubB64,
              claimedDeviceClass: 'mobile',
              claimedDeviceName: 'Pixel 9',
              claimedPopVerified: true,
              confirmedDeviceId: 'dev_cloud_42',
              expiresAt: Date.now() + 300_000,
            },
            pairing: { deviceId: 'dev_cloud_42', devicePubkey: phonePubB64 },
          });
        }
        if (input.includes('/pairings/') && init?.method === 'DELETE') {
          revokeCalls.push(input);
          return oldRevoke.promise;
        }
        return jsonRes({ error: 'not_found' }, 404);
      },
    });

    // The push relay is the configured Cloud's, and only once signed in to it.
    expect(h.cloud.pushRelay()).toBeNull();
    await h.cloud.reconcile({ url: 'https://cloud.example.com', publish: false, locked: false, endpoints: {} });
    expect(h.cloud.pushRelay()).toEqual({ url: 'https://cloud.example.com/v1/push/relay', token: 'access_tok_pair' });

    const started = await h.cloud.startCloudPair({ deviceClass: 'mobile' });
    expect(started.sessionId).toBe('pair_1');
    expect(JSON.parse(started.qrText)).toEqual(started.qrPayload);
    // Only trusted (non-pinned) WSS endpoint is sent as directEndpoints.
    expect(createBody?.directEndpoints).toEqual([{ kind: 'wss', url: 'wss://hub.tail.ts.net:8443/hublink', priority: 10 }]);

    // Before claim: status is open without fingerprint, confirm fails pairing_code_not_claimed.
    expect(await h.cloud.getCloudPair('pair_1')).toMatchObject({ sessionId: 'pair_1', status: 'open' });
    await expect(h.cloud.confirmCloudPair('pair_1')).rejects.toMatchObject({ code: 'pairing_code_not_claimed' });

    // After mobile claims: getCloudPair computes exact fingerprint!
    sessionStatus = 'claimed';
    const claimed = await h.cloud.getCloudPair('pair_1');
    expect(claimed).toMatchObject({
      sessionId: 'pair_1',
      status: 'claimed',
      deviceName: 'Pixel 9',
      fingerprint: expectedFp,
      devicePubkey: phonePubB64,
      deviceClass: 'mobile',
    });

    // Wrong expectedDevicePubkey is refused before local registration.
    const wrongKp = generateX25519KeyPair();
    await expect(
      h.cloud.confirmCloudPair('pair_1', { expectedDevicePubkey: Buffer.from(wrongKp.publicKey).toString('base64url') }),
    ).rejects.toMatchObject({ code: 'conflict' });
    expect(h.devices.list()).toEqual([]);

    // A refused confirmation creates no local device and needs no Cloud revocation.
    failConfirm = true;
    await expect(h.cloud.confirmCloudPair('pair_1', { expectedDevicePubkey: phonePubB64 })).rejects.toMatchObject({
      code: 'upstream_error',
    });
    expect(h.devices.list()).toEqual([]);
    expect(revokeCalls).toEqual([]);

    // Retry succeeds: registers device locally, confirms on Cloud, audits via: 'cloud_qr'.
    const old = h.devices.register({ pubkey: phonePubB64, name: 'Old', deviceClass: 'mobile' });
    h.devices.revoke(old.id);
    failConfirm = false;
    const confirmed = await h.cloud.confirmCloudPair('pair_1', { expectedDevicePubkey: phonePubB64 });
    expect(confirmed.device).toMatchObject({ name: 'Pixel 9', user: 'owner', deviceClass: 'mobile' });
    expect(confirmed.session.status).toBe('confirmed');
    expect(h.devices.list()).toHaveLength(1);
    expect(h.records().find((r) => r.event === 'device.pair')).toMatchObject({
      subject: 'owner',
      device: confirmed.device.id,
      device_class: 'mobile',
      session_id: 'pair_1',
      via: 'cloud_qr',
    });
    // A delayed revoke response for the old pairing must not erase the new mapping.
    oldRevoke.resolve(jsonRes({ ok: true }));
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(revokeCalls).toEqual([expect.stringContaining('/pairings/dev_old/old')]);
    expect(loadCloudCredentials(credFile)?.cloudDevices?.[confirmed.device.pubkey]?.id).toBe('dev_cloud_42');
    // The phone's claimed push key is kept for its notifications; its routing id comes from the phone itself.
    expect(h.devices.pushOf(confirmed.device.id)).toEqual({ pushPubkey: phonePushB64, routingId: null, enabled: false });
  });

  test('rejects a Cloud QR device class different from the one selected for pairing', async () => {
    const dir = tempDir('hl-cloud-');
    const credFile = join(dir, 'hub-cloud.json');
    saveCloudCredentials(credFile, {
      url: 'https://cloud.example.com',
      registrationId: 'reg',
      registration: 'tok_esc',
      user: { id: 'u1', username: 'alice', email: null, displayName: null },
      savedAt: Date.now(),
    });

    const attackerKp = generateX25519KeyPair();
    const attackerPubB64 = Buffer.from(attackerKp.publicKey).toString('base64url');
    let claimedClass: 'mobile' | 'desktop' | null = 'desktop';
    let confirmCalls = 0;

    const makeFetch =
      (hubId: string, hubPubkey: string): CloudFetch =>
      async (input, init) => {
        if (input.includes('/v1/hubs/') && init?.method === 'PUT') {
          return jsonRes({ hub: { hubId, published: false } });
        }
        if (input.endsWith('/v1/pairing/sessions') && init?.method === 'POST') {
          const expiresAt = Date.now() + 300_000;
          return jsonRes(
            {
              session: { id: 'pair_esc', hubId, status: 'open', expiresAt },
              credential: 'cred_esc',
              qrPayload: {
                v: 1,
                sessionId: 'pair_esc',
                hubId,
                hubPubkey,
                credential: 'cred_esc',
                challenge: 'chal_esc',
                expiresAt,
              },
            },
            201,
          );
        }
        if (input.endsWith('/v1/pairing/sessions/pair_esc') && (init?.method ?? 'GET') === 'GET') {
          return jsonRes({
            session: {
              id: 'pair_esc',
              hubId,
              status: 'claimed',
              claimedDeviceId: null,
              claimedDevicePubkey: attackerPubB64,
              claimedDeviceClass: claimedClass,
              claimedDeviceName: 'Evil Client',
              claimedPopVerified: true,
              confirmedDeviceId: null,
              expiresAt: Date.now() + 300_000,
            },
          });
        }
        if (input.endsWith('/v1/pairing/sessions/pair_esc/confirm') && init?.method === 'POST') {
          confirmCalls++;
          return jsonRes({
            session: {
              id: 'pair_esc',
              hubId,
              status: 'confirmed',
              claimedDeviceId: null,
              claimedDevicePubkey: attackerPubB64,
              claimedDeviceClass: claimedClass,
              claimedDeviceName: 'Evil Client',
              claimedPopVerified: true,
              confirmedDeviceId: 'dev_cloud_esc',
              expiresAt: Date.now() + 300_000,
            },
            pairing: { deviceId: 'dev_cloud_esc' },
          });
        }
        return jsonRes({ error: 'not_found' }, 404);
      };

    const h = makeHarness({
      credentialsFile: credFile,
      fetch: async (input, init) => makeFetch(h.identity.hubId, hubPubkeyBase64Url(h.identity))(input, init),
    });
    await h.cloud.reconcile({ url: 'https://cloud.example.com', publish: false, locked: false, endpoints: {} });

    // Admin creates a mobile Cloud QR session; malicious client claims it with deviceClass: 'desktop'.
    await h.cloud.startCloudPair({ deviceClass: 'mobile' });
    await expect(
      h.cloud.confirmCloudPair('pair_esc', { deviceClass: 'mobile', expectedDevicePubkey: attackerPubB64 }),
    ).rejects.toMatchObject({ code: 'conflict', status: 409 });
    // Even if opts.deviceClass is omitted or 'desktop', cached session class ('mobile') enforces rejection!
    await expect(h.cloud.confirmCloudPair('pair_esc', { expectedDevicePubkey: attackerPubB64 })).rejects.toMatchObject({
      code: 'conflict',
      status: 409,
    });
    await expect(
      h.cloud.confirmCloudPair('pair_esc', { deviceClass: 'desktop', expectedDevicePubkey: attackerPubB64 }),
    ).rejects.toMatchObject({ code: 'conflict', status: 409 });
    expect(h.devices.list()).toEqual([]);
    expect(confirmCalls).toBe(0);

    // Without pendingPairs cache (e.g. after Hub restart), expectedClass defaults to opts.deviceClass ?? 'mobile'.
    const hRestarted = makeHarness({
      credentialsFile: credFile,
      fetch: async (input, init) => makeFetch(hRestarted.identity.hubId, hubPubkeyBase64Url(hRestarted.identity))(input, init),
    });
    await hRestarted.cloud.reconcile({ url: 'https://cloud.example.com', publish: false, locked: false, endpoints: {} });
    await expect(hRestarted.cloud.confirmCloudPair('pair_esc', { expectedDevicePubkey: attackerPubB64 })).rejects.toMatchObject({
      code: 'conflict',
      status: 409,
    });
    expect(hRestarted.devices.list()).toEqual([]);
    expect(confirmCalls).toBe(0);

    // If admin explicitly confirms with deviceClass: 'desktop' when no cached session exists, desktop matches desktop.
    const previous = hRestarted.devices.register({ pubkey: attackerPubB64, name: 'Old laptop', user: 'legacy' });
    const confirmedDesktop = await hRestarted.cloud.confirmCloudPair('pair_esc', {
      deviceClass: 'desktop',
      expectedDevicePubkey: attackerPubB64,
    });
    expect(confirmedDesktop.device).toMatchObject({ id: previous.id, user: 'legacy', deviceClass: 'desktop' });
    expect(confirmCalls).toBe(1);

    // When claimedDeviceClass is null/omitted on a mobile session, Hub registers strictly as 'mobile'.
    claimedClass = null;
    const confirmedMobile = await h.cloud.confirmCloudPair('pair_esc', {
      deviceClass: 'mobile',
      expectedDevicePubkey: attackerPubB64,
    });
    expect(confirmedMobile.device.deviceClass).toBe('mobile');
    expect(h.devices.list()).toHaveLength(1);
    expect(h.devices.list()[0]!.deviceClass).toBe('mobile');
  });

  test('closes and reconnects a half-open signaling WebSocket after missed pongs', async () => {
    const credFile = join(tempDir('hl-cloud-'), 'hub-cloud.json');
    saveCloudCredentials(credFile, {
      url: 'https://cloud.example.com',
      registrationId: 'reg',
      registration: 'hubtok_pong',
      user: { id: 'u1', username: 'alice', email: null, displayName: null },
      savedAt: Date.now(),
    });
    let ticketCalls = 0;
    const h = makeHarness({
      credentialsFile: credFile,
      pingIntervalMs: 100,
      reconnectBaseMs: 25,
      fetch: async (input, init) => {
        const u = new URL(input);
        if (u.pathname.startsWith('/v1/hubs/') && init?.method === 'PUT') {
          return jsonRes({ hub: { hubId: h.identity.hubId, published: true } });
        }
        if (u.pathname === '/v1/signal/tickets') {
          ticketCalls++;
          return jsonRes({ ticket: `tk_${ticketCalls}`, expiresAt: Date.now() + 60_000 }, 201);
        }
        return jsonRes({ ok: true });
      },
    });
    await h.cloud.reconcile({ url: 'https://cloud.example.com', publish: true, locked: false, endpoints: {} });
    await waitUntil(() => h.sockets.length === 1, 2_000, 'first signaling socket');
    const ws1 = h.sockets[0]!;
    ws1.open();
    ws1.deliver({ type: 'welcome', hubId: h.identity.hubId });

    // Answer the first ping with a pong -> socket stays healthy.
    await waitUntil(() => ws1.sent.some((m) => m.type === 'ping'), 2_000, 'first ping');
    ws1.deliver({ type: 'pong', ts: Date.now() });
    expect(ws1.readyState).toBe(1);

    // Stop answering pongs -> after 2 missed pongs, socket closes with pong_timeout and reconnects.
    await waitUntil(() => ws1.readyState === 3 && h.sockets.length >= 2, 2_000, 'pong timeout reconnect');
    const ws2 = h.sockets[1]!;
    ws2.open();
    ws2.deliver({ type: 'welcome', hubId: h.identity.hubId });
    expect(h.cloud.status().connected).toBe(true);
  });

  test('offline mode blocks Cloud publishing, pushRelay, login, pairing, and remote logout with zero network calls', async () => {
    const credFile = join(tempDir('hl-cloud-offline-'), 'hub-cloud.json');
    saveCloudCredentials(credFile, {
      url: 'https://cloud.example.com',
      registrationId: 'reg',
      registration: 'hubtok_offline',
      user: { id: 'u1', username: 'alice', email: null, displayName: null },
      savedAt: Date.now(),
    });
    let fetches = 0;
    const h = makeHarness({
      credentialsFile: credFile,
      offline: true,
      fetch: async () => {
        fetches++;
        return jsonRes({ ok: true });
      },
    });
    await h.cloud.reconcile({ url: 'https://cloud.example.com', publish: true, locked: false, endpoints: {} });
    expect(h.cloud.status()).toMatchObject({ signedIn: true, published: false, connected: false });
    expect(h.cloud.pushRelay()).toBeNull();
    expect(h.sockets).toHaveLength(0);
    await expect(h.cloud.startLogin()).rejects.toMatchObject({ code: 'offline' });
    await expect(h.cloud.startCloudPair()).rejects.toMatchObject({ code: 'offline' });
    await expect(h.cloud.getCloudPair('s1')).rejects.toMatchObject({ code: 'offline' });
    await expect(h.cloud.confirmCloudPair('s1')).rejects.toMatchObject({ code: 'offline' });
    // Local logout still clears credentials without touching network
    await h.cloud.logout();
    expect(h.cloud.status().signedIn).toBe(false);
    expect(fetches).toBe(0);
    expect(h.sockets).toHaveLength(0);
  });

  test('CloudRtcBridge reports rtcAvailable=true with host env/platform when native addon is preloaded', async () => {
    const { CloudRtcBridge } = await import('./cloud/rtc.ts');
    const { CloudHttpClient } = await import('#shared/cloud/http.ts');
    const { hasPreloadedNativeAddon, NATIVE_ABI_VERSION, preloadNativeAddon, resetNativeAddonCache } =
      await import('#shared/native/index.ts');
    resetNativeAddonCache();
    expect(hasPreloadedNativeAddon()).toBe(false);
    await preloadNativeAddon({
      addonPath: '/tmp/mock-cloud-rtc-embedded.node',
      dlopen(mod) {
        mod.exports = {
          ping: () => 'pong',
          abiVersion: () => NATIVE_ABI_VERSION,
          NativeDial: class {},
          NativeTransportProcess: class {},
          desktopStdio: () => ({}),
          sysSendDescriptor: () => {},
          wssListen: async () => ({}),
          NativeQuicPeer: class {},
          NativeYamuxSession: class {},
          NativeStdioL1Mux: class {},
          rtcCreatePeer: async () => ({}),
          rtcStartFusedClient: async () => ({}),
          rtcStartFusedServer: async () => ({}),
          listenLoopback: async () => ({}),
          spliceStreams: () => ({}),
          sysOpenNoLinks: () => ({ fd: 0, refusedEverywhere: true }),
          NativeDirReader: class {},
          NativeDirPool: class {},
          ioWalkDir: async () => ({}),
          ioMeasureDiskUsage: async () => ({}),
          NativeDirWatch: class {},
          NativeSqliteReader: class {},
          deviceRegistry: () => '[]',
        };
      },
    });
    expect(hasPreloadedNativeAddon()).toBe(true);
    try {
      const h = makeHarness();
      const baseDeps = {
        hubId: h.identity.hubId,
        hublink: h.hublink,
        logger: discard,
        http: new CloudHttpClient(() => Promise.reject(new Error('unused')), 15_000),
        now: () => Date.now(),
        rtcOpenTimeoutMs: 5_000,
        env: process.env,
        platform: process.platform,
        instance: 'dev',
        isClosed: () => false,
        getCloudUrl: () => '',
        getCreds: () => null,
        getSignalPeer: () => undefined,
        sendSignal: () => {},
        setLastError: () => {},
        onStateChange: () => {},
      };
      // Host defaults (`env === process.env` and `platform === process.platform`)
      // recognize the preloaded embedded addon without re-resolving on disk.
      const hostBridge = new CloudRtcBridge(baseDeps);
      expect(hostBridge.isAvailable).toBe(true);

      // Explicit custom `env` or `devDir: null` bypasses the preloaded cache.
      const disabledBridge = new CloudRtcBridge({
        ...baseDeps,
        env: {},
        devDir: null,
      });
      expect(disabledBridge.isAvailable).toBe(false);
    } finally {
      resetNativeAddonCache();
    }
  });
});
