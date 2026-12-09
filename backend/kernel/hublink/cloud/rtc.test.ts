// The Cloud WebRTC answerer bridge ending a peer whose connection failed and
// did not recover within its grace.
import { describe, expect, test } from 'bun:test';
import { discard } from '#shared/lib/log.ts';
import { createMemoryTransportPair } from '#shared/proto/hublink/memory.ts';
import type { RtcConnectionStateEvent, RtcOpenInfo, RtcSessionOptions, RtcTransport } from '#shared/proto/hublink-transports/rtc.ts';
import type { HublinkServer } from '../server.ts';
import type { CloudHttpClient } from './http.ts';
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
        onMediaReady() {},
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
        open: () => open({ maxMessage: server.maxMessage, lanes: ['control', 'events', 'bulk'], media: false }),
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

const until = async (check: () => boolean, ms = 2_000) => {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 2));
  }
};

describe('a WebRTC peer whose connection failed', () => {
  test('ends once the grace runs out, freeing its slot', async () => {
    const { b, peers, accepted, sent } = bridge(30);
    await b.handleIncomingOffer('peer-phone', 'rtc_1', 'v=0', 'dev_phone');
    await until(() => sent.some((m) => m.type === 'answer'));
    peers[0]!.open();
    await until(() => accepted.length === 1);
    expect(b.activeSessionCount).toBe(1);

    peers[0]!.state('disconnected');
    peers[0]!.state('failed');
    await until(() => peers[0]!.closed.length > 0);
    expect(peers[0]!.closed).toEqual(['rtc_failed']);
    expect(b.activeSessionCount).toBe(0);
  });

  test('keeps a peer that an ICE restart brought back within the grace', async () => {
    const { b, peers, accepted, sent } = bridge(40);
    await b.handleIncomingOffer('peer-phone', 'rtc_1', 'v=0', 'dev_phone');
    await until(() => sent.some((m) => m.type === 'answer'));
    peers[0]!.open();
    await until(() => accepted.length === 1);

    peers[0]!.state('failed');
    peers[0]!.state('connected');
    await new Promise((r) => setTimeout(r, 80));
    expect(peers[0]!.closed).toEqual([]);
    expect(b.activeSessionCount).toBe(1);
    b.closeAll('test done');
  });
});
