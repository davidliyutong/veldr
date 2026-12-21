import { handleCloudHttpRequest } from '../src/app';
import { DEFAULT_VAPID_SUBJECT } from '../src/brand';
import { adminCreateUser } from '../src/core/admin';
import { createSession, setupFirstAdmin } from '../src/core/auth';
import { generateVapidKeyPair } from '../src/core/push';
import { totpCode } from '../src/core/totp';
import { applyLocalMigrations } from '../src/db/migrations';
import { BunSqliteAdapter, createD1Shim } from '../src/db/sqlite';
import { HubSignalingDO, type SignalingDOState, type SignalingDOStorage } from '../src/do/hubSignaling';
import type { CloudConfig, CloudServiceContext, FetchLike, PublicUser, PushRelayPayload, UserRole } from '../src/types';
import type { WorkerEnv } from '../src/worker';

export { createD1Shim };

export class FakeClock {
  private current: number;

  constructor(initialMs = 1_760_000_000_000) {
    this.current = initialMs;
  }

  now = (): number => this.current;

  advance(ms: number): number {
    this.current += ms;
    return this.current;
  }

  set(ms: number): void {
    this.current = ms;
  }
}

export interface TestHarness {
  db: BunSqliteAdapter;
  clock: FakeClock;
  ctx: CloudServiceContext;
  queuedPushes: PushRelayPayload[];
  revokedNotifications: Array<{ deviceId: string; hubIds: string[] }>;
  revokedHubNotifications: Array<{ hubId: string; reason: string }>;
  close(): void;
}

export async function createTestHarness(options?: {
  config?: Partial<CloudConfig>;
  fetchImpl?: FetchLike;
  initialTimeMs?: number;
}): Promise<TestHarness> {
  const db = new BunSqliteAdapter(':memory:');
  await applyLocalMigrations(db);
  const clock = new FakeClock(options?.initialTimeMs);
  const vapid = options?.config?.vapid ?? (await generateVapidKeyPair(DEFAULT_VAPID_SUBJECT));

  const queuedPushes: PushRelayPayload[] = [];
  const revokedNotifications: Array<{ deviceId: string; hubIds: string[] }> = [];
  const revokedHubNotifications: Array<{ hubId: string; reason: string }> = [];

  const config: CloudConfig = {
    appSecret: 'test-app-secret-at-least-32-bytes-long',
    bootstrapSecret: 'test-bootstrap-secret-1234',
    turnSharedSecret: 'test-turn-shared-secret',
    turnUrls: ['turn:turn.example.invalid:3478?transport=udp', 'turns:turn.example.invalid:5349?transport=tcp'],
    turnHmacAlgorithm: 'SHA-1',
    secureCookies: true,
    allowInsecurePushEndpoints: false,
    ...options?.config,
    vapid,
  };

  const defaultFetch: FetchLike = async () => {
    throw new Error('Unexpected network call in offline unit test');
  };

  const ctx: CloudServiceContext = {
    db,
    config,
    now: clock.now,
    fetchImpl: options?.fetchImpl ?? defaultFetch,
    pushQueue: {
      async enqueue(payload) {
        queuedPushes.push(payload);
      },
    },
    signalingNotifier: {
      async revokeDevice(deviceId, hubIds) {
        revokedNotifications.push({ deviceId, hubIds });
      },
      async revokeHub(hubId, reason = 'account_disabled') {
        revokedHubNotifications.push({ hubId, reason });
      },
    },
  };

  return {
    db,
    clock,
    ctx,
    queuedPushes,
    revokedNotifications,
    revokedHubNotifications,
    close() {
      db.close();
    },
  };
}

/** Creates the bootstrap admin user and returns `{ user, token, sessionId }`. */
export async function createTestAdmin(
  h: TestHarness,
  opts?: { username?: string; password?: string; email?: string },
): Promise<{ user: PublicUser; token: string; sessionId: string }> {
  const created = await setupFirstAdmin(h.ctx, {
    secret: h.ctx.config.bootstrapSecret ?? 'test-bootstrap-secret-1234',
    username: opts?.username ?? 'admin',
    password: opts?.password ?? 'admin-password-1234',
    email: opts?.email ?? 'admin@example.com',
    callerKey: '198.51.100.1',
  });
  return { user: created.user, token: created.token, sessionId: created.session.id };
}

/** Creates a user directly (without needing bootstrap) and an active web session token. */
export async function createTestUser(
  h: TestHarness,
  opts?: { username?: string; password?: string; email?: string; role?: UserRole },
): Promise<{ user: PublicUser; token: string; sessionId: string }> {
  const user = await adminCreateUser(h.ctx, {
    username: opts?.username ?? 'alice',
    password: opts?.password ?? 'user-password-1234',
    email: opts?.email ?? 'alice@example.com',
    role: opts?.role ?? 'user',
  });
  const sess = await createSession(h.ctx, {
    userId: user.id,
    kind: 'web',
    name: 'test-client',
    mfaPending: false,
  });
  return { user, token: sess.token, sessionId: sess.session.id };
}

export const DEFAULT_CLOUD_ORIGIN = 'https://cloud.example.test';

/** Returns all Set-Cookie header values from a Response. */
export function getSetCookies(res: Response): string[] {
  const hdrs = res.headers as Headers & { getSetCookie?: () => string[] };
  if (typeof hdrs.getSetCookie === 'function') return hdrs.getSetCookie();
  const single = res.headers.get('set-cookie');
  return single ? [single] : [];
}

/** Extracts `name=value` from Set-Cookie (matching `name` if provided, else the first cookie). */
export function extractCookiePair(res: Response, name?: string): string {
  if (name) {
    const found = getSetCookies(res).find((c) => c.startsWith(`${name}=`));
    return found ? (found.split(';')[0] ?? '') : '';
  }
  const raw = res.headers.get('set-cookie') ?? '';
  return raw.split(';')[0] ?? '';
}

export interface AuthCredentials {
  /** Bearer token -> sets `Authorization: Bearer <token>`. */
  token?: string;
  /** Cookie header value (e.g. from `extractCookiePair`). */
  cookie?: string;
}

export interface CloudRequestOptions extends AuthCredentials {
  method?: string;
  /** JSON payload -> serialized with JSON.stringify and sets `Content-Type: application/json` unless already specified. */
  json?: unknown;
  /** Raw request body (does not auto-set Content-Type). */
  body?: BodyInit | null;
  headers?: Record<string, string>;
  origin?: string;
}

/** Builds a Request targeting the cloud test origin with optional auth headers and JSON/raw body. */
export function buildCloudRequest(pathOrUrl: string, options: CloudRequestOptions = {}): Request {
  const url = /^https?:\/\//.test(pathOrUrl) ? pathOrUrl : new URL(pathOrUrl, options.origin ?? DEFAULT_CLOUD_ORIGIN).toString();
  const headers = new Headers(options.headers);
  if (options.token && !headers.has('authorization')) headers.set('Authorization', `Bearer ${options.token}`);
  if (options.cookie && !headers.has('cookie')) headers.set('Cookie', options.cookie);
  let body: BodyInit | null | undefined = options.body;
  if (options.json !== undefined) {
    if (!headers.has('content-type')) headers.set('Content-Type', 'application/json');
    body = JSON.stringify(options.json);
  }
  const init: RequestInit = { method: options.method ?? 'GET', headers };
  if (body !== undefined) init.body = body;
  return new Request(url, init);
}

/** Dispatches a single HTTP request through `handleCloudHttpRequest`. */
export function cloudRequest(ctx: CloudServiceContext, pathOrUrl: string, options?: CloudRequestOptions): Promise<Response> {
  return handleCloudHttpRequest(buildCloudRequest(pathOrUrl, options), ctx);
}

export interface CloudHttpClient {
  request(pathOrUrl: string, options?: CloudRequestOptions): Promise<Response>;
  get(pathOrUrl: string, options?: Omit<CloudRequestOptions, 'method'>): Promise<Response>;
  post(pathOrUrl: string, options?: Omit<CloudRequestOptions, 'method'>): Promise<Response>;
  put(pathOrUrl: string, options?: Omit<CloudRequestOptions, 'method'>): Promise<Response>;
  patch(pathOrUrl: string, options?: Omit<CloudRequestOptions, 'method'>): Promise<Response>;
  delete(pathOrUrl: string, options?: Omit<CloudRequestOptions, 'method'>): Promise<Response>;
  login(username: string, password: string, options?: Omit<CloudRequestOptions, 'method' | 'json'>): Promise<Response>;
  loginCookie(
    username: string,
    password: string,
    options?: Omit<CloudRequestOptions, 'method' | 'json'>,
  ): Promise<{ res: Response; cookie: string }>;
  me(auth: AuthCredentials, options?: Omit<CloudRequestOptions, 'method' | 'token' | 'cookie'>): Promise<Response>;
  submitMfa(cookie: string, code: string, options?: Omit<CloudRequestOptions, 'method' | 'cookie' | 'json'>): Promise<Response>;
  setupTotp(auth: AuthCredentials, options?: Omit<CloudRequestOptions, 'method' | 'token' | 'cookie'>): Promise<Response>;
  enableTotp(
    auth: AuthCredentials,
    code: string,
    options?: Omit<CloudRequestOptions, 'method' | 'token' | 'cookie' | 'json'>,
  ): Promise<Response>;
  disableTotp(
    auth: AuthCredentials,
    payload: { code: string; current_password?: string },
    options?: Omit<CloudRequestOptions, 'method' | 'token' | 'cookie' | 'json'>,
  ): Promise<Response>;
  enrollTotp(auth: AuthCredentials, clock: FakeClock): Promise<{ secret: string; otpauthUrl: string; step: number; code: string }>;
  startDeviceCode(payload: Record<string, unknown>, options?: Omit<CloudRequestOptions, 'method' | 'json'>): Promise<Response>;
  pollDeviceCode(deviceCode: string, options?: Omit<CloudRequestOptions, 'method' | 'json'>): Promise<Response>;
}

/** Creates a bound HTTP & auth request helper for a CloudServiceContext. */
export function createCloudClient(ctx: CloudServiceContext, origin = DEFAULT_CLOUD_ORIGIN): CloudHttpClient {
  const request = (pathOrUrl: string, options?: CloudRequestOptions) => cloudRequest(ctx, pathOrUrl, { origin, ...options });
  const post = (pathOrUrl: string, options?: Omit<CloudRequestOptions, 'method'>) => request(pathOrUrl, { ...options, method: 'POST' });
  const login = (username: string, password: string, options?: Omit<CloudRequestOptions, 'method' | 'json'>) =>
    post('/api/auth/login', { ...options, json: { username, password } });
  const setupTotp = (auth: AuthCredentials, options?: Omit<CloudRequestOptions, 'method' | 'token' | 'cookie'>) =>
    post('/api/auth/totp/setup', { ...options, ...auth });
  const enableTotp = (auth: AuthCredentials, code: string, options?: Omit<CloudRequestOptions, 'method' | 'token' | 'cookie' | 'json'>) =>
    post('/api/auth/totp/enable', { ...options, ...auth, json: { code } });

  return {
    request,
    get: (pathOrUrl, options) => request(pathOrUrl, { ...options, method: 'GET' }),
    post,
    put: (pathOrUrl, options) => request(pathOrUrl, { ...options, method: 'PUT' }),
    patch: (pathOrUrl, options) => request(pathOrUrl, { ...options, method: 'PATCH' }),
    delete: (pathOrUrl, options) => request(pathOrUrl, { ...options, method: 'DELETE' }),
    login,
    async loginCookie(username, password, options) {
      const res = await login(username, password, options);
      if (res.status !== 200) throw new Error(`Expected login status 200, got ${res.status}`);
      return { res, cookie: extractCookiePair(res) };
    },
    me: (auth, options) => request('/api/auth/me', { ...options, ...auth, method: 'GET' }),
    submitMfa: (cookie, code, options) => post('/api/auth/mfa', { ...options, cookie, json: { code } }),
    setupTotp,
    enableTotp,
    disableTotp: (auth, payload, options) => post('/api/auth/totp/disable', { ...options, ...auth, json: payload }),
    async enrollTotp(auth, clock) {
      const setupRes = await setupTotp(auth);
      if (setupRes.status !== 200) throw new Error(`Expected TOTP setup status 200, got ${setupRes.status}`);
      const { secret, otpauth_url: otpauthUrl } = (await setupRes.json()) as { secret: string; otpauth_url: string };
      const step = Math.floor(clock.now() / 30_000);
      const code = await totpCode(secret, step);
      const enableRes = await enableTotp(auth, code);
      if (enableRes.status !== 204) throw new Error(`Expected TOTP enable status 204, got ${enableRes.status}`);
      return { secret, otpauthUrl, step, code };
    },
    startDeviceCode: (payload, options) => post('/api/device-code/start', { ...options, json: payload }),
    pollDeviceCode: (deviceCode, options) => post('/api/device-code/poll', { ...options, json: { device_code: deviceCode } }),
  };
}

/**
 * In-memory paired mock WebSocket implementing Cloudflare Workers'
 * Hibernatable WebSocket API (serializeAttachment / deserializeAttachment)
 * for deterministic offline testing of HubSignalingDO, including hibernation.
 */
export class MockHibernatableWebSocket {
  peer: MockHibernatableWebSocket | null = null;
  readonly received: string[] = [];
  closed = false;
  closeCode: number | null = null;
  closeReason: string | null = null;
  private serializedAttachment: string | null = null;
  onCloseCallback?: (code: number, reason: string) => void;

  send(data: string | ArrayBuffer): void {
    if (this.closed) throw new Error('socket_closed');
    const text = typeof data === 'string' ? data : new TextDecoder().decode(new Uint8Array(data));
    this.peer?.received.push(text);
  }

  close(code = 1000, reason = ''): void {
    if (this.closed) return;
    this.closed = true;
    this.closeCode = code;
    this.closeReason = reason;
    this.onCloseCallback?.(code, reason);
    if (this.peer && !this.peer.closed) {
      this.peer.closed = true;
      this.peer.closeCode = code;
      this.peer.closeReason = reason;
    }
  }

  serializeAttachment(value: unknown): void {
    this.serializedAttachment = JSON.stringify(value);
  }

  deserializeAttachment(): unknown {
    return this.serializedAttachment ? JSON.parse(this.serializedAttachment) : null;
  }

  popJson<T = Record<string, unknown>>(): T {
    const raw = this.received.shift();
    if (!raw) throw new Error('No message received on mock WebSocket');
    return JSON.parse(raw) as T;
  }

  drainJson<T = Record<string, unknown>>(): T[] {
    return this.received.splice(0).map((s) => JSON.parse(s) as T);
  }
}

export class MockDurableObjectStorage implements SignalingDOStorage {
  private readonly store = new Map<string, string>();
  alarmTime: number | null = null;

  async get<T = unknown>(key: string): Promise<T | undefined> {
    const raw = this.store.get(key);
    return raw === undefined ? undefined : (JSON.parse(raw) as T);
  }

  async put<T>(key: string, value: T): Promise<void> {
    this.store.set(key, JSON.stringify(value));
  }

  async delete(key: string): Promise<boolean> {
    return this.store.delete(key);
  }

  async getAlarm(): Promise<number | null> {
    return this.alarmTime;
  }

  async setAlarm(scheduledTime: number | Date): Promise<void> {
    this.alarmTime = scheduledTime instanceof Date ? scheduledTime.getTime() : scheduledTime;
  }

  async deleteAlarm(): Promise<void> {
    this.alarmTime = null;
  }
}

export class MockDurableObjectState implements SignalingDOState {
  readonly storage = new MockDurableObjectStorage();
  private readonly entries: Array<{ ws: MockHibernatableWebSocket; tags: Set<string> }> = [];

  acceptWebSocket(ws: WebSocket, tags: string[] = []): void {
    const mock = ws as unknown as MockHibernatableWebSocket;
    const entry = { ws: mock, tags: new Set(tags) };
    this.entries.push(entry);
    mock.onCloseCallback = () => {
      const idx = this.entries.indexOf(entry);
      if (idx >= 0) this.entries.splice(idx, 1);
    };
  }

  getWebSockets(tag?: string): WebSocket[] {
    return this.entries.filter((e) => !e.ws.closed && (!tag || e.tags.has(tag))).map((e) => e.ws as unknown as WebSocket);
  }

  /**
   * Simulates an abrupt network drop / DO eviction where a socket disappears
   * from `getWebSockets()` without `webSocketClose` or `webSocketError` firing.
   */
  dropSocketSilently(ws: MockHibernatableWebSocket): void {
    const idx = this.entries.findIndex((e) => e.ws === ws);
    if (idx >= 0) this.entries.splice(idx, 1);
    ws.closed = true;
  }
}

export interface MockSignalingDOHarness {
  state: MockDurableObjectState;
  doInstance: HubSignalingDO;
  /** Re-instantiates HubSignalingDO from persisted hibernatable socket & storage state (zero in-memory state). */
  simulateHibernation(): HubSignalingDO;
  /** Fires the scheduled DO alarm if `now() >= storage.alarmTime` (clears alarm before invoking `alarm()`, matching CF). */
  fireAlarmIfDue(): Promise<boolean>;
  /** Removes a socket from DO state without invoking `webSocketClose` or `webSocketError`. */
  dropSocketSilently(ws: MockHibernatableWebSocket): void;
  createPair(): [MockHibernatableWebSocket, MockHibernatableWebSocket];
  connect(headers: Record<string, string>): Promise<{
    client: MockHibernatableWebSocket;
    server: MockHibernatableWebSocket;
    response: Response;
  }>;
}

export function createMockSignalingDOHarness(
  now: () => number,
  db: D1Database,
  options?: { presenceCheckIntervalMs?: number },
): MockSignalingDOHarness {
  const state = new MockDurableObjectState();
  let lastPair: [MockHibernatableWebSocket, MockHibernatableWebSocket] | null = null;

  const createPair = (): [MockHibernatableWebSocket, MockHibernatableWebSocket] => {
    const client = new MockHibernatableWebSocket();
    const server = new MockHibernatableWebSocket();
    client.peer = server;
    server.peer = client;
    lastPair = [client, server];
    return [client, server];
  };

  const makeInstance = () =>
    new HubSignalingDO(
      state,
      { DB: db },
      {
        createPair: () => createPair() as unknown as [WebSocket, WebSocket],
        now,
        presenceCheckIntervalMs: options?.presenceCheckIntervalMs,
      },
    );

  const harness: MockSignalingDOHarness = {
    state,
    doInstance: makeInstance(),
    simulateHibernation() {
      harness.doInstance = makeInstance();
      return harness.doInstance;
    },
    async fireAlarmIfDue() {
      const scheduled = state.storage.alarmTime;
      if (scheduled === null || now() < scheduled) return false;
      state.storage.alarmTime = null;
      await harness.doInstance.alarm();
      return true;
    },
    dropSocketSilently(ws) {
      state.dropSocketSilently(ws);
    },
    createPair,
    async connect(headers: Record<string, string>) {
      lastPair = null;
      const req = new Request('https://hub-signaling.internal/connect', {
        method: 'GET',
        headers: { Upgrade: 'websocket', ...headers },
      });
      const response = await harness.doInstance.fetch(req);
      if (!lastPair) throw new Error('Expected WebSocketPair to be created');
      return { client: lastPair[0], server: lastPair[1], response };
    },
  };

  return harness;
}

export function createMockWorkerEnv(options: {
  sqlite: BunSqliteAdapter;
  now: () => number;
  vapid?: { subject: string; publicKey: string; privateKeyJwk: JsonWebKey };
  extra?: Partial<WorkerEnv>;
}): {
  env: WorkerEnv;
  dos: Map<string, MockSignalingDOHarness>;
  queued: PushRelayPayload[];
} {
  const dos = new Map<string, MockSignalingDOHarness>();
  const queued: PushRelayPayload[] = [];
  const d1 = createD1Shim(options.sqlite);

  const getDO = (name: string) => {
    let h = dos.get(name);
    if (!h) {
      h = createMockSignalingDOHarness(options.now, d1);
      dos.set(name, h);
    }
    return h;
  };

  const env: WorkerEnv = {
    DB: d1,
    HUB_SIGNALING: {
      idFromName(name: string) {
        return { name } as unknown as DurableObjectId;
      },
      get(id: DurableObjectId) {
        const name = (id as unknown as { name: string }).name;
        return {
          fetch(input: RequestInfo | URL, init?: RequestInit) {
            const req = input instanceof Request ? input : new Request(String(input), init);
            return getDO(name).doInstance.fetch(req);
          },
        } as unknown as DurableObjectStub;
      },
    } as unknown as DurableObjectNamespace,
    PUSH_QUEUE: {
      async send(msg: PushRelayPayload) {
        queued.push(msg);
      },
    } as unknown as Queue<PushRelayPayload>,
    APP_SECRET: 'worker-test-app-secret-at-least-32-bytes',
    BOOTSTRAP_SECRET: 'worker-test-bootstrap-secret',
    TURN_SHARED_SECRET: 'worker-test-turn-secret',
    TURN_URLS: 'turns:turn.example.invalid:5349?transport=tcp',
    VAPID_SUBJECT: options.vapid?.subject ?? DEFAULT_VAPID_SUBJECT,
    VAPID_PUBLIC_KEY: options.vapid?.publicKey,
    VAPID_PRIVATE_KEY_JWK: options.vapid ? JSON.stringify(options.vapid.privateKeyJwk) : undefined,
    ...options.extra,
  };

  return { env, dos, queued };
}
