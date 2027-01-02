// The sole owner of the private service pipe keeps reading reverse calls,
// credit and cancellations even while a store runs a synchronous transaction.
import { createReadStream, createWriteStream } from 'node:fs';
import { workerData, parentPort, type MessagePort } from 'node:worker_threads';
import { RpcPeer, RpcError } from '../../../packages/services/src/rpc.ts';
import type { HostControl, WorkspaceControl, ServiceEvent } from '#shared/host/network.ts';
import type { DeviceService } from '#shared/host/devices.ts';
import type { StoreJob, StoreReply, Storage } from '#shared/store/service.ts';
import { hostControl, pipePort, workerPort } from '../common/extension-pipe.ts';

const { fd, storage } = workerData as { fd: number; storage: MessagePort };
const input = createReadStream('', { fd, autoClose: false });
const output = createWriteStream('', { fd: process.platform === 'win32' ? 1 : fd, autoClose: false });
const service = new RpcPeer<HostControl & Storage & DeviceService, WorkspaceControl, never, ServiceEvent>(
  pipePort(input, output),
  {
    network: (message, context) => workspace.call('network', message, context),
  },
  { reserveFor: hostControl, event: (event) => workspace.notify(event), closed: () => workspace.close() },
);
const workspace: RpcPeer<WorkspaceControl, HostControl, ServiceEvent, never> = new RpcPeer(
  workerPort(parentPort!),
  {
    loopback: (message, context) => service.call('loopback', message, context),
    catalog: (message, context) => service.call('catalog', message, context),
    claim: (message, context) => service.call('claim', message, context),
    ready: (message, context) => service.call('ready', message, context),
    stdout: (message, context) => service.call('stdout', message, context),
    net: (message, context) => service.call('net', message, context),
    machine: (message, context) => service.call('machine', message, context),
    rtc: (message, context) => service.call('rtc', message, context),
  },
  { closed: () => service.close() },
);

let seq = 0;
function serve(port: MessagePort) {
  const client = ++seq;
  port.on('message', async (job: StoreJob) => {
    if ('join' in job) {
      serve(job.join);
      return;
    }
    const { signal } = job;
    let response: StoreReply;
    try {
      response = {
        reply:
          'devices' in job
            ? await service.call('devices', job.devices)
            : await service.call('storage', { client, command: job.command }, { bytes: job.bytes }),
      };
    } catch (e) {
      const detail = ((e instanceof RpcError && e.detail) || {}) as { errcode?: number; message?: string };
      response = { error: detail.message ?? (e as Error).message, errcode: detail.errcode };
    }
    try {
      port.postMessage(response);
    } finally {
      Atomics.store(signal, 0, 1);
      Atomics.notify(signal, 0);
    }
  });
  port.once('close', () => {
    // An abandoned transaction cannot survive loss of its release.
    void service.call('storage', { client, command: { op: 'leave' } }).catch(() => service.close());
  });
}
serve(storage);
