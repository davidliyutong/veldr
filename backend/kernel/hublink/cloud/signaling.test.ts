import { afterEach, describe, expect, jest, test } from 'bun:test';
import { RemoteErrorCode } from '../remote-types.ts';
import { CloudHttpClient } from '#shared/cloud/http.ts';
import { CloudSignalingClient } from './signaling.ts';
import { WS_OPEN, type CloudCredentials, type CloudWebSocketLike } from './types.ts';

class FakeSocket implements CloudWebSocketLike {
  readyState = 0;
  sent: Record<string, unknown>[] = [];
  closedWith?: { code?: number; reason?: string };
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string | Uint8Array | ArrayBuffer }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  onclose: ((ev: { code?: number; reason?: string }) => void) | null = null;

  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }

  close(code?: number, reason?: string): void {
    this.readyState = 3;
    this.closedWith = { code, reason };
  }

  triggerOpen(): void {
    this.readyState = WS_OPEN;
    this.onopen?.();
  }

  triggerMessage(payload: Record<string, unknown>): void {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }

  triggerClose(code = 1006, reason = ''): void {
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }
}

const CREDS: CloudCredentials = {
  url: 'https://cloud.example.com',
  token: 'tok_1',
  registrationId: 'reg_1',
  user: { id: 'u1', username: 'alice', email: null, displayName: null },
  savedAt: 1,
};

function makeClient(opts: {
  fetch: (input: string, init?: RequestInit) => Promise<Response>;
  onReconnectTick?: (gen: number) => Promise<void>;
  onSignalingClosed?: () => void;
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
  pingIntervalMs?: number;
}) {
  const sockets: FakeSocket[] = [];
  let closed = false;
  let desiredPublish = true;
  let creds: CloudCredentials | null = CREDS;
  let lastError: RemoteErrorCode | undefined;
  let stateChanges = 0;
  let signalingClosed = 0;
  const reconnectTicks: number[] = [];

  const client = new CloudSignalingClient({
    hubId: 'hub_1',
    logger: () => {},
    http: new CloudHttpClient(opts.fetch, 5_000),
    createWs: () => {
      const ws = new FakeSocket();
      sockets.push(ws);
      return ws;
    },
    now: () => 1_000,
    reconnectBaseMs: opts.reconnectBaseMs ?? 100,
    reconnectMaxMs: opts.reconnectMaxMs ?? 1_000,
    pingIntervalMs: opts.pingIntervalMs ?? 500,
    isClosed: () => closed,
    getCloudUrl: () => 'https://cloud.example.com',
    getCreds: () => creds,
    getDesiredPublish: () => desiredPublish,
    setLastError: (err) => {
      lastError = err;
    },
    handlePublishError: () => {
      lastError = RemoteErrorCode.CloudUnreachable;
    },
    onReconnectTick: async (gen) => {
      reconnectTicks.push(gen);
      await opts.onReconnectTick?.(gen);
    },
    onTurnCredentials: () => {},
    onSignalingClosed: () => {
      signalingClosed++;
      opts.onSignalingClosed?.();
    },
    onPeerLeft: () => {},
    onRevoked: () => {},
    onOffer: () => {},
    onIce: () => {},
    onStateChange: () => {
      stateChanges++;
    },
  });

  return {
    client,
    sockets,
    reconnectTicks,
    get lastError() {
      return lastError;
    },
    get stateChanges() {
      return stateChanges;
    },
    get signalingClosed() {
      return signalingClosed;
    },
    setClosed(v: boolean) {
      closed = v;
    },
    setDesiredPublish(v: boolean) {
      desiredPublish = v;
    },
    setCreds(v: CloudCredentials | null) {
      creds = v;
    },
  };
}

const jsonRes = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

afterEach(() => {
  jest.useRealTimers();
});

describe('CloudSignalingClient lifecycle & shutdown cancellation', () => {
  test('stop() during fetching_ticket aborts request and ignores late ticket resolution', async () => {
    jest.useFakeTimers();
    let resolveFetch!: (res: Response) => void;
    let ticketSignal!: AbortSignal;
    const h = makeClient({
      fetch: (_url, init) => {
        ticketSignal = init!.signal!;
        return new Promise<Response>((r) => {
          resolveFetch = r;
        });
      },
    });

    const gen = h.client.resetForReconnect();
    const pending = h.client.connect(gen);
    expect(h.client.phase).toBe('fetching_ticket');
    expect(h.client.hasSocketOrReconnect).toBe(true);

    h.client.stop(1000, 'cloud_disabled');
    expect(h.client.phase).toBe('stopped');
    expect(ticketSignal.aborted).toBe(true);
    expect(h.client.hasSocketOrReconnect).toBe(false);

    // Late response after stop must not open a socket or schedule a reconnect.
    resolveFetch(jsonRes({ ticket: 'late_ticket' }, 201));
    await pending;
    jest.advanceTimersByTime(5_000);
    expect(h.sockets).toHaveLength(0);
    expect(h.reconnectTicks).toEqual([]);
    expect(h.client.phase).toBe('stopped');
  });

  test('stop() during reconnecting cancels timer and resetForReconnect() can restart later', async () => {
    jest.useFakeTimers();
    const h = makeClient({
      fetch: async () => jsonRes({ ticket: 'tk_1' }, 201),
    });

    const gen1 = h.client.resetForReconnect();
    await h.client.connect(gen1);
    expect(h.client.phase).toBe('connecting');
    h.sockets[0]!.triggerClose(1006, 'network_drop');
    expect(h.client.phase).toBe('reconnecting');
    expect(h.client.hasSocketOrReconnect).toBe(true);

    h.client.stop(1000, 'cloud_disabled');
    expect(h.client.phase).toBe('stopped');
    expect(h.client.hasSocketOrReconnect).toBe(false);
    jest.advanceTimersByTime(10_000);
    expect(h.reconnectTicks).toEqual([]);

    // Can restart after stop().
    const gen2 = h.client.resetForReconnect();
    expect(h.client.phase).toBe('idle');
    expect(h.client.isCurrent(gen2)).toBe(true);
    await h.client.connect(gen2);
    expect(h.client.phase).toBe('connecting');
    h.sockets[1]!.triggerOpen();
    expect(h.client.phase).toBe('connected');
    expect(h.client.isConnected).toBe(true);
    h.client.stop(1000, 'done');
  });

  test('stop() while connected clears ping timer, detaches socket, and ignores late captured callbacks', async () => {
    jest.useFakeTimers();
    const h = makeClient({
      fetch: async () => jsonRes({ ticket: 'tk_1' }, 201),
      pingIntervalMs: 200,
      reconnectBaseMs: 100,
    });

    const gen = h.client.resetForReconnect();
    await h.client.connect(gen);
    const ws = h.sockets[0]!;
    const capturedOnClose = ws.onclose!;
    const capturedOnOpen = ws.onopen!;
    ws.triggerOpen();
    expect(h.client.phase).toBe('connected');

    h.client.stop(1000, 'disabled');
    expect(h.client.phase).toBe('stopped');
    expect(ws.closedWith).toEqual({ code: 1000, reason: 'disabled' });
    expect(ws.onclose).toBeNull();
    expect(ws.onopen).toBeNull();

    // Even if a misbehaving WebSocket invokes previously captured handlers after stop,
    // no reconnect is scheduled and no pings fire.
    capturedOnOpen();
    capturedOnClose({ code: 1006, reason: 'late' });
    jest.advanceTimersByTime(5_000);
    expect(h.client.phase).toBe('stopped');
    expect(h.reconnectTicks).toEqual([]);
    expect(ws.sent).toEqual([]);
  });

  test('re-entrant stop() inside onSignalingClosed prevents scheduling a reconnect', async () => {
    jest.useFakeTimers();
    let stopRef!: () => void;
    const h = makeClient({
      fetch: async () => jsonRes({ ticket: 'tk_1' }, 201),
      onSignalingClosed: () => stopRef(),
    });
    stopRef = () => h.client.stop(1000, 'reentrant_stop');

    const gen = h.client.resetForReconnect();
    await h.client.connect(gen);
    h.sockets[0]!.triggerOpen();
    h.sockets[0]!.triggerClose(1006, 'drop');

    expect(h.client.phase).toBe('stopped');
    expect(h.client.hasSocketOrReconnect).toBe(false);
    jest.advanceTimersByTime(5_000);
    expect(h.reconnectTicks).toEqual([]);
  });

  test('shutdown() is terminal: cancels active reconnect and blocks all future restarts', async () => {
    jest.useFakeTimers();
    const h = makeClient({
      fetch: async () => jsonRes({ ticket: 'tk_1' }, 201),
    });

    const gen1 = h.client.resetForReconnect();
    await h.client.connect(gen1);
    h.sockets[0]!.triggerClose(1006, 'drop');
    expect(h.client.phase).toBe('reconnecting');

    h.client.shutdown(1000, 'server_shutdown');
    expect(h.client.phase).toBe('closed');
    expect(h.client.hasSocketOrReconnect).toBe(false);
    expect(h.client.isCurrent(gen1)).toBe(false);

    // Subsequent resetForReconnect / connect / scheduleReconnect cannot revive a closed client.
    const gen2 = h.client.resetForReconnect();
    expect(h.client.phase).toBe('closed');
    expect(h.client.isCurrent(gen2)).toBe(false);
    await h.client.connect(gen2);
    h.client.scheduleReconnect(gen2);
    jest.advanceTimersByTime(10_000);
    expect(h.sockets).toHaveLength(1);
    expect(h.reconnectTicks).toEqual([]);
    expect(h.client.phase).toBe('closed');
  });

  test('missed pongs close socket with pong_timeout and schedule reconnect', async () => {
    jest.useFakeTimers();
    const h = makeClient({
      fetch: async () => jsonRes({ ticket: 'tk_1' }, 201),
      pingIntervalMs: 200,
      reconnectBaseMs: 100,
    });

    const gen = h.client.resetForReconnect();
    await h.client.connect(gen);
    const ws = h.sockets[0]!;
    ws.triggerOpen();
    expect(h.client.phase).toBe('connected');

    // First ping answered with pong -> stays connected.
    jest.advanceTimersByTime(200);
    expect(ws.sent).toHaveLength(1);
    ws.triggerMessage({ type: 'pong', ts: 1_000 });

    // Two unanswered pings + third interval check -> pong_timeout -> reconnecting.
    jest.advanceTimersByTime(600);
    expect(ws.closedWith).toEqual({ code: 4002, reason: 'pong_timeout' });
    expect(h.client.phase).toBe('reconnecting');
    expect(h.lastError).toBe(RemoteErrorCode.CloudUnreachable);

    jest.advanceTimersByTime(100);
    expect(h.reconnectTicks).toEqual([gen]);
    expect(h.client.phase).toBe('idle');
    h.client.shutdown(1000, 'done');
  });

  test('revocation close reason sets CloudAuthExpired and does not reconnect', async () => {
    jest.useFakeTimers();
    const h = makeClient({
      fetch: async () => jsonRes({ ticket: 'tk_1' }, 201),
    });

    const gen = h.client.resetForReconnect();
    await h.client.connect(gen);
    h.sockets[0]!.triggerOpen();
    h.sockets[0]!.triggerClose(4003, 'device_revoked');

    expect(h.lastError).toBe(RemoteErrorCode.CloudAuthExpired);
    expect(h.client.phase).toBe('idle');
    jest.advanceTimersByTime(5_000);
    expect(h.reconnectTicks).toEqual([]);
  });
});
