import { expect, test } from 'bun:test';
import { RpcError, RpcPeer, type BinaryPort, type Handlers } from '../../../packages/services/src/rpc.ts';
import type { MachineCommand } from './machine-network.ts';
import {
  bindNetwork,
  network,
  type HostControl,
  type ServiceEvent,
  type ServiceStream,
  type Supervisor,
  type WorkspaceControl,
} from './network.ts';
import { ServiceViewer } from './viewer.ts';

function flushRpc() {
  return new Promise<void>((resolve) => setImmediate(() => setImmediate(resolve)));
}

function makePeer(machineHandler: Handlers<HostControl>['machine']) {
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
    machine: machineHandler,
    net: () => ({ value: null }),
  });
  return { workspace, host };
}

test('ServiceViewer validates resize/facts before RPC and only finishes on closed or transport errors', async () => {
  const sent: MachineCommand[] = [];
  let rejectAction: string | null = null;
  let onCall: (() => void) | undefined;
  const { workspace, host } = makePeer((cmd) => {
    sent.push(cmd);
    const notify = onCall;
    onCall = undefined;
    notify?.();
    if (rejectAction) throw new RpcError(rejectAction);
    return { value: null };
  });
  const waitCall = () =>
    new Promise<void>((resolve) => {
      onCall = resolve;
    });
  bindNetwork(workspace);
  try {
    const fakeLink = { flushed: () => Promise.resolve() } as unknown as ServiceStream;
    const viewer = new ServiceViewer(42, fakeLink);
    let settled = false;
    const playSent = waitCall();
    const playing = viewer
      .play(() => {})
      .then((exit) => {
        settled = true;
        return exit;
      });
    await playSent;
    await flushRpc();
    expect(sent).toEqual([{ op: 'controlView', view: 42, action: { kind: 'play' } }]);
    expect(settled).toBe(false);

    // Out-of-range resize and oversized facts (> 64 KiB) are dropped before RPC.
    sent.length = 0;
    viewer.resize(0, 24);
    viewer.resize(80, 0);
    viewer.resize(65536, 24);
    viewer.resize(80.5, 24);
    viewer.facts({ oversized: 'x'.repeat((64 << 10) + 1) } as never);
    await flushRpc();
    expect(sent).toEqual([]);
    expect(settled).toBe(false);

    // Valid resize passes through; an invalid_view / bad_params rejection must NOT kill the live view.
    rejectAction = 'invalid_view';
    const resizeSent = waitCall();
    viewer.resize(120, 40);
    await resizeSent;
    await flushRpc();
    expect(sent).toEqual([{ op: 'controlView', view: 42, action: { kind: 'resize', cols: 120, rows: 40 } }]);
    expect(settled).toBe(false);

    rejectAction = 'bad_params';
    const focusSent = waitCall();
    viewer.focus(true);
    await focusSent;
    await flushRpc();
    expect(settled).toBe(false);

    // A closed/transport error (viewer_closed) finishes the viewer cleanly.
    rejectAction = 'viewer_closed';
    viewer.focus(false);
    expect(await playing).toBeNull();
    expect(settled).toBe(true);
  } finally {
    workspace.close();
    host.close();
    bindNetwork(undefined);
  }
});
