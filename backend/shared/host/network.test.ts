import { afterEach, describe, expect, test } from 'bun:test';
import { RpcError, RpcPeer, type BinaryPort, type Handlers } from '../../../packages/services/src/rpc.ts';
import { MAX_MESSAGE } from '../proto/hublink/bridgewire.ts';
import { CancelCode } from '../proto/hublink/frame.ts';
import { HublinkStreamPort } from '../proto/hublink/streamport.ts';
import {
  bindNetwork,
  network,
  ServiceMux,
  ServiceStream,
  type HostControl,
  type ServiceEvent,
  type Supervisor,
  type WorkspaceControl,
} from './network.ts';

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
  bindNetwork(undefined);
});

function flushRpc() {
  return new Promise<void>((resolve) => setImmediate(() => setImmediate(resolve)));
}

function rpcPair(handlers: Partial<Handlers<HostControl>> = {}) {
  let wsRecv: ((chunk: Uint8Array) => void) | undefined;
  let wsClosed: (() => void) | undefined;
  let hostRecv: ((chunk: Uint8Array) => void) | undefined;
  let hostClosed: (() => void) | undefined;
  let closed = false;
  const end = () => {
    if (closed) return;
    closed = true;
    wsClosed?.();
    hostClosed?.();
  };
  const wsPort: BinaryPort = {
    listen(recv, onEnd) {
      wsRecv = recv;
      wsClosed = onEnd;
    },
    send(chunk) {
      queueMicrotask(() => {
        if (!closed) hostRecv?.(chunk);
      });
    },
    close: end,
  };
  const hostPort: BinaryPort = {
    listen(recv, onEnd) {
      hostRecv = recv;
      hostClosed = onEnd;
    },
    send(chunk) {
      queueMicrotask(() => {
        if (!closed) wsRecv?.(chunk);
      });
    },
    close: end,
  };
  const workspace: Supervisor = new RpcPeer(
    wsPort,
    { network: (ev, { bytes }) => network!.receive(ev, bytes) },
    { event: (ev) => network?.event(ev) },
  );
  const host = new RpcPeer<WorkspaceControl, HostControl, ServiceEvent, never>(hostPort, {
    loopback: () => ({ value: null }),
    catalog: () => ({ value: null }),
    claim: () => ({ value: { highest: 0, listeners: [] } }),
    ready: () => ({ value: null }),
    stdout: () => ({ value: null }),
    rtc: () => ({ value: null }),
    machine: () => ({ value: null }),
    net: () => ({ value: null }),
    ...handlers,
  });
  bindNetwork(workspace);
  cleanups.push(() => {
    workspace.close();
    host.close();
  });
  return { workspace, host };
}

const dummyIdentity = {
  mode: 'normal' as const,
  transportKind: 'wss' as const,
  proto: 1,
  api: 7,
  caps: [],
  peerBuild: 'test',
  deviceId: 'dev-1',
  handshakeHash: null,
  peerStaticPubKey: null,
  verifyKey: null,
};

const dummyStats = {
  openStreams: 1,
  openingStreams: 0,
  sessionRecvBytes: 0,
  sessionReassemblyBytes: 0,
  framesSent: { control: 0, events: 0, bulk: 0 },
  framesRecv: { control: 0, events: 0, bulk: 0 },
};

const dummyPolicy = {
  relay: true,
  localPairing: false,
  networkPairing: false,
  maxSessions: 8,
  maxPairingSessions: 1,
  maxHandshakesPerRemote: 2,
  replaceConfirmMs: 1000,
  graceMs: 1000,
  probeIntervalMs: 0,
  probeTimeoutMs: 1000,
  probeMisses: 2,
  hello: { proto: { min: 1, max: 1 }, api: { min: 1, max: 1 }, build: 'test', caps: [] },
  maxStreamRecvBytes: 1 << 20,
  maxSessionRecvBytes: 2 << 20,
  maxSessionReassemblyBytes: 1 << 20,
  maxConcurrentStreams: 32,
};

describe('ServiceNetwork listeners & sessions', () => {
  test('configure omits listeners when syncListeners is false and includes live/preserved listeners when true', async () => {
    const netOps: Array<Record<string, unknown>> = [];
    rpcPair({
      net(cmd) {
        netOps.push(cmd as unknown as Record<string, unknown>);
        return { value: null };
      },
    });
    const key = new Uint8Array(32).fill(1);
    network!.remember({ highest: 0, listeners: [{ listener: 2, kind: 'wss', host: '127.0.0.1', port: 9443 }] });
    await network!.configure(dummyPolicy, key, false);
    expect(netOps[0]).toEqual({ op: 'configure', config: dummyPolicy });

    const preserved = network!.preserveListener(2, { accept: async () => {} });
    expect(preserved?.port).toBe(9443);
    expect(preserved?.host).toBe('127.0.0.1');
    await network!.configure(dummyPolicy, key, true);
    expect(netOps[1]).toEqual({ op: 'configure', config: dummyPolicy, listeners: [2] });

    await preserved!.close();
    expect(network!.liveListener(2)).toBeUndefined();
    expect(netOps[2]).toEqual({ op: 'stop', listener: 2 });
  });

  test('liveListeners prunes withdrawn listeners on configure(syncListeners=true) and failed listen()', async () => {
    let failWss = false;
    rpcPair({
      net(cmd) {
        if (cmd.op === 'wss' && failWss) throw new RpcError('EADDRINUSE');
        return { value: null };
      },
    });
    const key = new Uint8Array(32).fill(2);

    // 1. configure(..., false) keeps surviving listeners; configure(..., true) prunes unretained ones.
    network!.remember({
      highest: 0,
      listeners: [
        { listener: 2, kind: 'wss', host: '127.0.0.1', port: 9443 },
        { listener: 3, kind: 'rtc' },
      ],
    });
    await network!.configure(dummyPolicy, key, false);
    expect(network!.liveListener(2)).toEqual({ listener: 2, kind: 'wss', host: '127.0.0.1', port: 9443 });
    expect(network!.liveListener(3)).toEqual({ listener: 3, kind: 'rtc' });

    await network!.configure(dummyPolicy, key, true);
    expect(network!.liveListener(2)).toBeUndefined();
    expect(network!.liveListener(3)).toBeUndefined();
    expect(network!.preserveListener(2, { accept: async () => {} })).toBeUndefined();

    // 2. Failed listen() after a prior liveListener(2) clears both listeners and liveListeners.
    network!.remember({
      highest: 0,
      listeners: [{ listener: 2, kind: 'wss', host: '127.0.0.1', port: 9443 }],
    });
    failWss = true;
    await expect(
      network!.listen(
        {
          op: 'wss',
          host: '127.0.0.1',
          port: 9443,
          path: '/hublink',
          cert: 'c',
          key: 'k',
          maxConnections: 4,
          limits: { maxMessage: 65536, high: 32768, low: 4096, timeoutMs: 1000 },
        },
        { accept: async () => {} },
      ),
    ).rejects.toThrow('EADDRINUSE');
    expect(network!.liveListener(2)).toBeUndefined();
    expect(network!.preserveListener(2, { accept: async () => {} })).toBeUndefined();
  });

  test('publishRtc rolls back listeners[3] on RPC error and listenerClosed clears state and notifies', async () => {
    let failRtc = true;
    const netOps: Array<Record<string, unknown>> = [];
    const { host } = rpcPair({
      rtc() {
        if (failRtc) throw new RpcError('rtc_failed');
        return { value: null };
      },
      net(cmd) {
        netOps.push(cmd as unknown as Record<string, unknown>);
        return { value: null };
      },
    });

    await expect(network!.publishRtc('https://cloud.example', async () => {})).rejects.toThrow('rtc_failed');
    await network!.configure(dummyPolicy, new Uint8Array(32), true);
    expect(netOps[0]).toEqual({ op: 'configure', config: dummyPolicy, listeners: [] });

    failRtc = false;
    const acceptCalls: number[] = [];
    await network!.publishRtc('https://cloud.example', async () => {
      acceptCalls.push(1);
    });
    expect(network!.liveListener(3)).toEqual({ listener: 3, kind: 'rtc' });

    // Failing to unpublish restores the prior listener callback.
    failRtc = true;
    await expect(network!.publishRtc(undefined, async () => {})).rejects.toThrow('rtc_failed');
    await network!.configure(dummyPolicy, new Uint8Array(32), true);
    expect(netOps[1]).toEqual({ op: 'configure', config: dummyPolicy, listeners: [3] });

    const closedEvents: Array<[number, string]> = [];
    network!.onListenerClosed((listener, reason) => closedEvents.push([listener, reason]));
    host.notify({ op: 'listenerClosed', listener: 3, reason: 'accept_failed' });
    await flushRpc();
    expect(closedEvents).toEqual([[3, 'accept_failed']]);
    expect(network!.liveListener(3)).toBeUndefined();
  });

  test('connected registers ServiceMux synchronously before async accept so pipelined open/data succeed', async () => {
    const netOps: Array<Record<string, unknown>> = [];
    const { host } = rpcPair({
      net(cmd) {
        netOps.push(cmd as unknown as Record<string, unknown>);
        return { value: null };
      },
    });

    const releaseAccept = Promise.withResolvers<void>();
    const receivedStreams: ServiceStream[] = [];
    const receivedChunks: string[] = [];
    const closeReasons: string[] = [];
    let attachedMux: ServiceMux | undefined;

    await network!.listen(
      {
        op: 'wss',
        host: '127.0.0.1',
        port: 0,
        path: '/hublink',
        cert: 'c',
        key: 'k',
        maxConnections: 4,
        limits: { maxMessage: 65536, high: 32768, low: 4096, timeoutMs: 1000 },
      },
      {
        accept: async (connect) => {
          // Intentionally suspend before calling connect(hooks).
          await releaseAccept.promise;
          const session = connect({
            onStream: (s) => {
              receivedStreams.push(s as ServiceStream);
              s.onMessage((msg) => receivedChunks.push(Buffer.from(msg).toString('utf8')));
            },
            onClose: (reason) => closeReasons.push(reason),
          });
          attachedMux = session.mux as ServiceMux;
        },
      },
    );

    // Rust emits connected followed immediately by pipelined open + data RPCs.
    host.notify({ op: 'connected', listener: 2, session: 42, identity: dummyIdentity, remote: '127.0.0.1:9999', relayed: false });
    const openCall = host.call(
      'network',
      { op: 'open', session: 42, stream: 1, kind: 'request', sendLane: 'control', recvLane: 'control', stats: dummyStats },
      { bytes: Buffer.from('open-head') },
    );
    const dataCall = host.call('network', { op: 'data', session: 42, stream: 1, aux: 0 }, { bytes: Buffer.from('pipelined-body') });

    await expect(openCall).resolves.toEqual({ value: null });
    await expect(dataCall).resolves.toEqual({ value: null });

    releaseAccept.resolve();
    await flushRpc();
    expect(receivedStreams).toHaveLength(1);
    expect(receivedChunks).toEqual(['pipelined-body']);
    expect(attachedMux).toBeInstanceOf(ServiceMux);

    // Immediate close notification from Rust (e.g. phone replacement) cleans up immediately and deduplicates with late close RPC.
    host.notify({ op: 'close', session: 42, reason: 'session_replaced' });
    await flushRpc();
    expect(closeReasons).toEqual(['session_replaced']);
    expect(attachedMux!.closed).toBe(true);
    await expect(host.call('network', { op: 'close', session: 42, reason: 'session_replaced' })).resolves.toBeDefined();
    expect(closeReasons).toEqual(['session_replaced']);
  });

  test('ServiceMux.close catch forgets session before finish', async () => {
    let failClose = false;
    const { host } = rpcPair({
      net(cmd) {
        if (cmd.op === 'close' && failClose) throw new RpcError('session_closed');
        return { value: null };
      },
    });
    let mux!: ServiceMux;
    let closedReason = '';
    await network!.listen(
      { op: 'socket', path: '/tmp/test.sock', limit: 4 },
      {
        accept: async (connect) => {
          const session = connect({
            onClose: (r) => {
              closedReason = r;
            },
          });
          mux = session.mux as ServiceMux;
        },
      },
    );
    host.notify({ op: 'connected', listener: 1, session: 7, identity: dummyIdentity, remote: null, relayed: false });
    await flushRpc();

    failClose = true;
    mux.close('bye');
    await flushRpc();
    expect(closedReason).toBe('bye');
    await expect(
      network!.receive(
        { op: 'open', session: 7, stream: 1, kind: 'request', sendLane: 'control', recvLane: 'control', stats: dummyStats },
        new Uint8Array(),
      ),
    ).rejects.toThrow('unknown session');
  });
});

describe('ServiceStream state machine', () => {
  async function openStreamRig(handlers: Partial<Handlers<HostControl>> = {}) {
    const netOps: Array<Record<string, unknown>> = [];
    const machineOps: Array<Record<string, unknown>> = [];
    const { host } = rpcPair({
      net(cmd, ctx) {
        netOps.push(cmd as unknown as Record<string, unknown>);
        return handlers.net ? handlers.net(cmd, ctx) : { value: null };
      },
      machine(cmd, ctx) {
        machineOps.push(cmd as unknown as Record<string, unknown>);
        return handlers.machine ? handlers.machine(cmd, ctx) : { value: null };
      },
    });
    const streams: ServiceStream[] = [];
    let mux!: ServiceMux;
    await network!.listen(
      { op: 'socket', path: '/tmp/s.sock', limit: 4 },
      {
        accept: async (connect) => {
          const session = connect({
            onStream: (s) => streams.push(s as ServiceStream),
          });
          mux = session.mux as ServiceMux;
        },
      },
    );
    host.notify({ op: 'connected', listener: 1, session: 1, identity: dummyIdentity, remote: null, relayed: false });
    await flushRpc();

    const openStream = async (id: number, kind: 'request' | 'upload' | 'download' | 'forward' = 'request') => {
      await host.call('network', {
        op: 'open',
        session: 1,
        stream: id,
        kind,
        sendLane: kind === 'forward' ? 'bulk' : 'control',
        recvLane: kind === 'forward' ? 'bulk' : 'control',
        stats: dummyStats,
      });
      return streams.at(-1)!;
    };

    return { host, mux, openStream, netOps, machineOps };
  }

  test('lost() and cancel() unconditionally release mux.assembling partial fragment budget', async () => {
    const { host, mux, openStream } = await openStreamRig();
    const big = MAX_MESSAGE; // 64 MiB; session cap is 2 * MAX_MESSAGE.

    // Cancel 3 streams mid-fragment; previously 2 leaks permanently locked the session budget.
    for (let id = 1; id <= 3; id++) {
      const s = await openStream(id);
      await host.call(
        'network',
        { op: 'data', session: 1, stream: id, aux: 0, part: { offset: 0, total: big } },
        { bytes: Buffer.alloc(16, 1) },
      );
      expect(mux.assembling).toBe(big);
      await host.call('network', { op: 'cancel', session: 1, stream: id, code: CancelCode.CANCELLED, reason: 'aborted' });
      expect(mux.assembling).toBe(0);
      expect(s.closed).toBe(true);
      expect(mux.streams.has(id)).toBe(false);
    }

    // Session finish also releases partial fragments cleanly.
    const s4 = await openStream(4);
    await host.call(
      'network',
      { op: 'data', session: 1, stream: 4, aux: 0, part: { offset: 0, total: big } },
      { bytes: Buffer.alloc(16, 2) },
    );
    expect(mux.assembling).toBe(big);
    mux.finish('session_closed');
    expect(mux.assembling).toBe(0);
    expect(s4.closed).toBe(true);
  });

  test('send(fin: true) stays open until write settles and sends cancel if write fails even after remote end', async () => {
    const releaseSend = Promise.withResolvers<void>();
    let failSend = true;
    const { host, mux, openStream, netOps } = await openStreamRig({
      async net(cmd) {
        if (cmd.op === 'send') {
          await releaseSend.promise;
          if (failSend) throw new RpcError('write_boom');
        }
        return { value: null };
      },
    });

    const s = await openStream(1);
    await host.call('network', { op: 'end', session: 1, stream: 1 });
    expect(s.closed).toBe(false);

    const write = s.send(Buffer.from('final'), { fin: true });
    // Local is 'ending', NOT 'ended': stream remains open and in mux.streams while write is in flight.
    expect(s.closed).toBe(false);
    expect(mux.streams.has(1)).toBe(true);

    releaseSend.resolve();
    await expect(write).rejects.toThrow('write_boom');
    await flushRpc();
    expect(s.closed).toBe(true);
    expect(mux.streams.has(1)).toBe(false);
    expect(netOps).toContainEqual({ session: 1, stream: 1, op: 'cancel', code: CancelCode.CANCELLED, reason: 'write failed' });

    // Clean end() path: stays open until op: 'end' settles, then closes cleanly without cancel.
    failSend = false;
    const s2 = await openStream(2);
    await host.call('network', { op: 'end', session: 1, stream: 2 });
    s2.end();
    expect(s2.closed).toBe(false);
    await s2.flushed();
    expect(s2.closed).toBe(true);
    expect(mux.streams.has(2)).toBe(false);
  });

  test('benign stream_closed on pause/resume/end once ending does not emit cancelled', async () => {
    const { host, openStream } = await openStreamRig({
      net(cmd) {
        if (cmd.op === 'resume' || cmd.op === 'pause' || cmd.op === 'end') throw new RpcError('stream_closed');
        return { value: null };
      },
    });
    const s = await openStream(1);
    const cancels: string[] = [];
    s.onCancel((_c, r) => cancels.push(r));
    await host.call('network', { op: 'end', session: 1, stream: 1 });
    s.pause();
    s.resume();
    s.end();
    await s.flushed();
    await flushRpc();
    expect(cancels).toEqual([]);
    expect(s.closed).toBe(true);
  });

  test('reserveBody upload/download and spliceMachine cancel on pre-attach failure; upload restores workspace reader and preserves 413 too_large', async () => {
    let machineOutcome: 'ok' | 'too_large' | 'invalid_grant' = 'ok';
    const { openStream, netOps } = await openStreamRig({
      machine(cmd) {
        if (cmd.op === 'upload') {
          if (machineOutcome === 'too_large') throw new RpcError('too_large');
          if (machineOutcome === 'invalid_grant') throw new RpcError('invalid_grant');
          return { value: 3, bytes: Buffer.from('{"ok":true}\n') };
        }
        if (cmd.op === 'download' || cmd.op === 'forward') {
          if (machineOutcome === 'invalid_grant') throw new RpcError('invalid_grant');
          return { value: 0 };
        }
        return { value: null };
      },
    });

    // 1. Successful upload returns receipt and transitions reader back to workspace (stream remains open for HTTP response).
    const s1 = await openStream(1, 'upload');
    const b1 = s1.reserveBody();
    const receipt = await b1.upload(10, 1024, 3, false, new AbortController().signal);
    expect(Buffer.from(receipt).toString('utf8')).toBe('{"ok":true}\n');
    expect(s1.closed).toBe(false);

    // 2. too_large upload does NOT cancel stream so HTTP 413 response can still be sent.
    machineOutcome = 'too_large';
    const s2 = await openStream(2, 'upload');
    const b2 = s2.reserveBody();
    await expect(b2.upload(11, 10, 20, false, new AbortController().signal)).rejects.toThrow('too_large');
    expect(s2.closed).toBe(false);
    expect(netOps.filter((op) => op.op === 'cancel' && op.stream === 2)).toEqual([]);

    // 3. Pre-attach upload error cancels stream to release Rust ReaderState::Waiting.
    machineOutcome = 'invalid_grant';
    const s3 = await openStream(3, 'upload');
    const b3 = s3.reserveBody();
    await expect(b3.upload(12, 1024, 3, false, new AbortController().signal)).rejects.toThrow('invalid_grant');
    await flushRpc();
    expect(s3.closed).toBe(true);
    expect(netOps).toContainEqual({ session: 1, stream: 3, op: 'cancel', code: CancelCode.CANCELLED, reason: 'transfer_failed' });

    // 4. Pre-attach download error cancels stream.
    const s4 = await openStream(4, 'download');
    const b4 = s4.reserveBody();
    await expect(b4.download(13, 10, new AbortController().signal, () => {})).rejects.toThrow('invalid_grant');
    await flushRpc();
    expect(s4.closed).toBe(true);
    expect(netOps).toContainEqual({ session: 1, stream: 4, op: 'cancel', code: CancelCode.CANCELLED, reason: 'transfer_failed' });

    // 5. spliceMachine error cancels stream; success closes without cancel.
    const s5 = await openStream(5, 'forward');
    await expect(s5.spliceMachine(14, new AbortController().signal)).rejects.toThrow('invalid_grant');
    await flushRpc();
    expect(s5.closed).toBe(true);
    expect(netOps).toContainEqual({ session: 1, stream: 5, op: 'cancel', code: CancelCode.CANCELLED, reason: 'forward_failed' });

    machineOutcome = 'ok';
    const s6 = await openStream(6, 'forward');
    await s6.spliceMachine(15, new AbortController().signal);
    expect(s6.closed).toBe(true);
    expect(netOps.filter((op) => op.op === 'cancel' && op.stream === 6)).toEqual([]);
  });

  test('HublinkStreamPort.close() detaches unattached ServiceStream with discard: true', async () => {
    const { openStream, netOps } = await openStreamRig();
    const s = await openStream(10, 'request');
    const port = new HublinkStreamPort('server', s);
    port.close();
    await flushRpc();
    expect(netOps).toContainEqual({ session: 1, stream: 10, op: 'attach', discard: true });
    expect(netOps.filter((op) => op.op === 'attach' && op.stream === 10)).toHaveLength(1);
  });
});
