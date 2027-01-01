// The Cloud WebRTC answerer bridge ending a peer whose connection failed and
// did not recover within its grace.
import { afterEach, describe, expect, jest, test } from 'bun:test';
import { discard } from '#shared/lib/log.ts';
import { createMemoryTransportPair } from '#shared/proto/hublink/memory.ts';
import type { RtcConnectionStateEvent, RtcOpenInfo, RtcSessionOptions, RtcTransport } from '#shared/proto/hublink-transports/rtc.ts';
import { waitFor } from '../../testing.ts';
import type { HublinkServer } from '../server.ts';
import type { CloudHttpClient } from '#shared/cloud/http.ts';
import { CloudRtcBridge } from './rtc.ts';
import type { CloudRtcHelper } from './types.ts';

interface Peer {
  readonly transport: RtcTransport;
  readonly closed: string[];
  open(): void;
  state(connectionState: string): void;
}

/** A helper whose sessions are memory transports the test opens and moves
 * through connection states by hand. */
function fakeHelper() {
  const peers: Peer[] = [];
  const helper: CloudRtcHelper = {
    isEnabled: true,
    isRunning: true,
    async setEnabled() {},
    async shutdown() {},
    async openSession(opts: RtcSessionOptions): Promise<RtcTransport> {
      const { server } = createMemoryTransportPair();
      const closed: string[] = [];
      const states = new Set<(s: RtcConnectionStateEvent) => void>();
      const closes = new Set<(r: string) => void>();
      let open!: (info: RtcOpenInfo) => void;
      const opened = new Promise<RtcOpenInfo>((r) => (open = r));
      const transport: RtcTransport = {
        kind: 'rtc',
        sid: peers.length + 1,
        role: opts.role,
        maxMessage: server.maxMessage,
        lanes: server.lanes,
        isOpen: true,
        iceRestartCount: 0,
        createOffer: async () => ({ type: 'offer', sdp: 'v=0' }),
        createAnswer: async () => ({ type: 'answer', sdp: 'v=0' }),
        setRemoteDescription: async () => {},
        addIceCandidate() {},
        iceRestart: async () => ({ type: 'offer', sdp: 'v=0' }),
        waitForOpen: () => opened,
        onIceCandidate() {},
        onStateChange: (fn) => void states.add(fn),
        onIceRestart() {},
        onError: () => () => {},
        close(reason = 'closed') {
          if (closed.length > 0) return;
          closed.push(reason);
          for (const fn of closes) fn(reason);
        },
        onClose: (fn) => void closes.add(fn),
      };
      peers.push({
        transport,
        closed,
        open: () => open({ maxMessage: server.maxMessage, lanes: ['control', 'events', 'bulk'] }),
        state: (connectionState) => {
          for (const fn of states) fn({ connectionState, iceConnectionState: connectionState, iceGatheringState: 'complete' });
        },
      });
      return transport;
    },
  };
  return { helper, peers };
}

function bridge(graceMs: number) {
  const { helper, peers } = fakeHelper();
  const accepted: RtcTransport[] = [];
  const sent: Array<Record<string, unknown>> = [];
  const b = new CloudRtcBridge({
    hubId: 'hub',
    hublink: {
      acceptTransport: async (t: RtcTransport) => {
        accepted.push(t);
      },
    } as unknown as HublinkServer,
    logger: discard,
    http: {} as CloudHttpClient,
    now: Date.now,
    rtcOpenTimeoutMs: 1_000,
    rtcFailedGraceMs: graceMs,
    rtcHelper: helper,
    isClosed: () => false,
    getCloudUrl: () => 'https://cloud.example',
    getCreds: () => null,
    getSignalPeer: () => undefined,
    sendSignal: (p) => void sent.push(p),
    setLastError: () => {},
    onStateChange: () => {},
  });
  return { b, peers, accepted, sent };
}

afterEach(() => {
  jest.useRealTimers();
});

describe('a WebRTC peer whose connection failed', () => {
  test('ends once the grace runs out, freeing its slot', async () => {
    const { b, peers, accepted, sent } = bridge(30);
    await b.handleIncomingOffer('peer-phone', 'rtc_1', 'v=0', 'dev_phone');
    await waitFor('answer', () => sent.some((m) => m.type === 'answer'));
    peers[0]!.open();
    await waitFor('accepted', () => accepted.length === 1);
    expect(b.activeSessionCount).toBe(1);

    jest.useFakeTimers();
    peers[0]!.state('disconnected');
    peers[0]!.state('failed');
    jest.advanceTimersByTime(35);
    expect(peers[0]!.closed).toEqual(['rtc_failed']);
    expect(b.activeSessionCount).toBe(0);
  });

  test('keeps a peer that an ICE restart brought back within the grace', async () => {
    const { b, peers, accepted, sent } = bridge(40);
    await b.handleIncomingOffer('peer-phone', 'rtc_1', 'v=0', 'dev_phone');
    await waitFor('answer', () => sent.some((m) => m.type === 'answer'));
    peers[0]!.open();
    await waitFor('accepted', () => accepted.length === 1);

    jest.useFakeTimers();
    peers[0]!.state('failed');
    peers[0]!.state('connected');
    jest.advanceTimersByTime(80);
    expect(peers[0]!.closed).toEqual([]);
    expect(b.activeSessionCount).toBe(1);
    b.closeAll('test done');
  });
});

describe('adopted restored RTC sessions', () => {
  test('counts activeSessions and responds to closeForCloudDevice, handlePeerLeft, closeUnopened, closeAll, and external close', () => {
    const { b } = bridge(40);
    const ac1 = new AbortController();
    const ac2 = new AbortController();
    const ac3 = new AbortController();
    const closed1: string[] = [];
    const closed2: string[] = [];
    const closed3: string[] = [];

    b.adoptRestored({ remote: 'cloud:dev-1', signal: ac1.signal, close: (r) => closed1.push(r) });
    b.adoptRestored({ remote: 'cloud:peer-2', cloudDeviceId: 'dev-2', signal: ac2.signal, close: (r) => closed2.push(r) });
    b.adoptRestored({ remote: 'cloud:dev-3', signal: ac3.signal, close: (r) => closed3.push(r) });
    expect(b.activeSessionCount).toBe(3);

    // Signaling close does not tear down already-opened restored sessions.
    b.closeUnopened('signaling_closed');
    expect(b.activeSessionCount).toBe(3);

    // Non-revoked peer-left keeps opened restored sessions alive.
    b.handlePeerLeft('peer-2', 'dev-2', 'peer_left', false);
    expect(b.activeSessionCount).toBe(3);

    // Revoked peer-left closes matching restored session.
    b.handlePeerLeft('peer-2', 'dev-2', 'device_revoked', true);
    expect(closed2).toEqual(['device_revoked']);
    expect(b.activeSessionCount).toBe(2);

    // closeForCloudDevice closes matching restored session.
    b.closeForCloudDevice('dev-1', 'pairing_revoked');
    expect(closed1).toEqual(['pairing_revoked']);
    expect(b.activeSessionCount).toBe(1);

    // External session abort removes it from activeSessionCount without double-closing.
    ac3.abort();
    expect(b.activeSessionCount).toBe(0);
    expect(closed3).toEqual([]);

    // closeAll closes any remaining restored sessions.
    const ac4 = new AbortController();
    const closed4: string[] = [];
    b.adoptRestored({ remote: 'cloud:dev-4', signal: ac4.signal, close: (r) => closed4.push(r) });
    expect(b.activeSessionCount).toBe(1);
    b.closeAll('server_shutdown');
    expect(closed4).toEqual(['server_shutdown']);
    expect(b.activeSessionCount).toBe(0);
  });
});
