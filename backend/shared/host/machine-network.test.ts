import { expect, test } from 'bun:test';
import { RpcPeer, type BinaryPort, type Handlers } from '../../../packages/services/src/rpc.ts';
import { ServiceMachine, type MachineCommand } from './machine-network.ts';
import { bindNetwork, network, type HostControl, type ServiceEvent, type Supervisor, type WorkspaceControl } from './network.ts';

function flushRpc() {
  return new Promise<void>((resolve) => setImmediate(() => setImmediate(resolve)));
}

function rpcPair(handlers: Partial<Handlers<HostControl>>) {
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
    claim: () => ({ value: { highest: 0 } }),
    ready: () => ({ value: null }),
    stdout: () => ({ value: null }),
    rtc: () => ({ value: null }),
    machine: () => ({ value: null }),
    net: () => ({ value: null }),
    ...handlers,
  });
  return { workspace, host };
}

test('ServiceNetwork tryAdopt, drainMachine, and ServiceMachine.adopted round-trip without dormant cache', async () => {
  const ops: MachineCommand[] = [];
  const drained = Promise.withResolvers<void>();
  const { workspace, host } = rpcPair({
    machine(cmd) {
      ops.push(cmd);
      if (cmd.op === 'drain') drained.resolve();
      if (cmd.op === 'tryAdopt') {
        if (cmd.identity === 'id-quic') return { value: { status: 'adopted', machine: 7, kind: 'quic' } };
        if (cmd.identity === 'id-dup') return { value: { status: 'ambiguous' } };
        return { value: { status: 'none' } };
      }
      return { value: null };
    },
  });
  bindNetwork(workspace);
  try {
    network!.remember({ highest: 9 });
    expect(await network!.tryAdopt('')).toEqual({ status: 'none' });
    expect(await network!.tryAdopt('id-dup')).toEqual({ status: 'ambiguous' });
    const adopted = await network!.tryAdopt('id-quic');
    expect(adopted).toEqual({ status: 'adopted', machine: 7, kind: 'quic' });

    const mux = ServiceMachine.adopted(network!, { machine: 7, kind: 'quic', identity: 'id-quic' });
    expect(mux.kind).toBe('quic');
    expect(mux.ping).toBeUndefined();
    mux.markDraining();
    await drained.promise;
    expect(ops).toContainEqual({ op: 'drain', machine: 7 });

    mux.close();
    expect(await mux.exited()).toBe(0);
    expect(ops).toContainEqual({ op: 'close', machine: 7 });
  } finally {
    workspace.close();
    host.close();
    bindNetwork(undefined);
  }
});

test('ServiceNetwork.bindLoopback queues early loopback accepts and listenerFailed until attach()', async () => {
  const resolved: Array<{ listener: number; ticket: number; channel?: number }> = [];
  const twoResolved = Promise.withResolvers<void>();
  let hostRef!: RpcPeer<WorkspaceControl, HostControl, ServiceEvent, never>;
  let nextListener = 10;
  const { workspace, host } = rpcPair({
    loopback(cmd) {
      if (cmd.op === 'bind') {
        const listener = ++nextListener;
        // Emit an early event BEFORE the bind reply reaches the caller.
        if (listener === 11) {
          hostRef.notify({ op: 'loopback', listener, ticket: 1, connections: 1, idleMs: 0 });
        } else if (listener === 12) {
          hostRef.notify({ op: 'listenerFailed', listener });
        }
        return { value: { listener, port: 40000 + listener } };
      }
      if (cmd.op === 'resolve') {
        resolved.push({ listener: cmd.listener, ticket: cmd.ticket, channel: cmd.channel });
        if (resolved.length === 2) twoResolved.resolve();
      }
      return { value: null };
    },
  });
  hostRef = host;
  bindNetwork(workspace);
  try {
    // 1. Early TCP accept arriving before attach() is replayed once attached.
    const b1 = await network!.bindLoopback({ plugin: 'browser', generation: 1, seq: 1 }, 0, 8);
    // Also queue a second event between bindLoopback resolving and attach().
    host.notify({ op: 'loopback', listener: 11, ticket: 2, connections: 2, idleMs: 0 });
    await flushRpc();
    const updates: Array<[number, number]> = [];
    let dials = 0;
    b1.attach({
      dial: async () => ({ owner: 'service', handle: 100 + ++dials }),
      update: (conns, idle) => updates.push([conns, idle]),
      failed: () => {
        throw Error('unexpected fail');
      },
    });
    await twoResolved.promise;
    expect(updates).toEqual([
      [1, 0],
      [2, 0],
    ]);
    expect(resolved).toEqual([
      { listener: 11, ticket: 1, channel: 101 },
      { listener: 11, ticket: 2, channel: 102 },
    ]);
    b1.close();

    // 2. Early listenerFailed arriving before attach() is delivered synchronously on attach().
    const b2 = await network!.bindLoopback({ plugin: 'browser', generation: 1, seq: 1 }, 0, 8);
    let failedMsg = '';
    b2.attach({
      dial: async () => null,
      update: () => {},
      failed: (err) => {
        failedMsg = err.message;
      },
    });
    expect(failedMsg).toBe('accept failed');
    b2.close();
  } finally {
    workspace.close();
    host.close();
    bindNetwork(undefined);
  }
});
