import { DEFAULT_VAPID_SUBJECT } from '../src/brand';
import { adminCreateUser } from '../src/core/admin';
import { createSession, setupFirstAdmin } from '../src/core/auth';
import { generateVapidKeyPair } from '../src/core/push';
import { applyLocalMigrations } from '../src/db/migrations';
import { BunSqliteAdapter } from '../src/db/sqlite';
import { HubSignalingDO, type SignalingDOState } from '../src/do/hubSignaling';
import type { CloudConfig, CloudServiceContext, FetchLike, PublicUser, PushRelayPayload, UserRole } from '../src/types';
import type { WorkerEnv } from '../src/worker';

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

export class MockDurableObjectState implements SignalingDOState {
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
}

export interface MockSignalingDOHarness {
  state: MockDurableObjectState;
  doInstance: HubSignalingDO;
  /** Re-instantiates HubSignalingDO from persisted hibernatable socket state (zero in-memory state). */
  simulateHibernation(): HubSignalingDO;
  createPair(): [MockHibernatableWebSocket, MockHibernatableWebSocket];
  connect(headers: Record<string, string>): Promise<{
    client: MockHibernatableWebSocket;
    server: MockHibernatableWebSocket;
    response: Response;
  }>;
}

export function createMockSignalingDOHarness(now: () => number): MockSignalingDOHarness {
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
      {},
      {
        createPair: () => createPair() as unknown as [WebSocket, WebSocket],
        now,
      },
    );

  const harness: MockSignalingDOHarness = {
    state,
    doInstance: makeInstance(),
    simulateHibernation() {
      harness.doInstance = makeInstance();
      return harness.doInstance;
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

/**
 * Minimal D1Database shim backed by BunSqliteAdapter so Cloudflare Worker
 * entrypoints (`handleWorkerFetch`, `handleWorkerPushQueue`, `handleWorkerScheduled`)
 * can be verified directly in offline bun tests.
 */
export function createD1Shim(sqlite: BunSqliteAdapter): D1Database {
  const makePrepared = (sql: string, bound: unknown[] = []) => {
    const stmt = {
      bind(...params: unknown[]) {
        return makePrepared(sql, params);
      },
      async first<T = unknown>(col?: string): Promise<T | null> {
        const row = await sqlite.first<Record<string, unknown>>(sql, bound as never);
        if (!row) return null;
        return (col ? row[col] : row) as T;
      },
      async all<T = Record<string, unknown>>() {
        const results = await sqlite.all<T>(sql, bound as never);
        return { results, success: true, meta: { changes: 0 } };
      },
      async run() {
        const res = await sqlite.run(sql, bound as never);
        return { success: true, meta: { changes: res.changes } };
      },
      _sql: sql,
      _params: bound,
    };
    return stmt;
  };

  return {
    prepare(sql: string) {
      return makePrepared(sql) as unknown as D1PreparedStatement;
    },
    async exec(sql: string) {
      await sqlite.exec(sql);
      return { count: 1, duration: 0 };
    },
    async batch(stmts: Array<{ _sql: string; _params: unknown[] }>) {
      const results = await sqlite.batch(stmts.map((s) => ({ sql: s._sql, params: s._params as never })));
      return results.map((r) => ({ results: [], success: true, meta: { changes: r.changes } }));
    },
  } as unknown as D1Database;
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

  const getDO = (name: string) => {
    let h = dos.get(name);
    if (!h) {
      h = createMockSignalingDOHarness(options.now);
      dos.set(name, h);
    }
    return h;
  };

  const env: WorkerEnv = {
    DB: createD1Shim(options.sqlite),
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
