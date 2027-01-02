import type { Readable, Writable } from 'node:stream';
import type { BinaryPort } from '../../../packages/services/src/rpc.ts';

// Both hops to Rust apply this reservation. An accept or transfer can
// stay pending for the lifetime of a machine or a viewer.
export function hostControl(name: string, value: unknown) {
  const { op } = (value ?? {}) as { op?: string };
  if (name === 'loopback') return op !== 'bind';
  if (name === 'machine') return op === 'close' || op === 'reset' || op === 'finish' || op === 'controlView';
  if (name === 'rtc') return op === 'close';
  if (name === 'net') return op === 'cancel' || op === 'end' || op === 'stop' || op === 'goaway' || op === 'close';
  return name === 'catalog' ? op === 'withdraw' : name === 'devices' || name === 'storage' || name === 'claim' || name === 'ready';
}

/** Only the two ends inherited at spawn can reach this transport. */
export function pipePort(input: Readable, output: Writable): BinaryPort {
  return {
    listen(receive, closed) {
      input.on('data', receive);
      input.once('end', closed);
      input.once('close', closed);
      input.on('error', closed);
      output.on('error', closed);
      output.once('close', closed);
    },
    send(data) {
      output.write(data);
    },
    close() {
      input.destroy();
      output.end();
    },
  };
}

/** A null message requests orderly shutdown. RpcPeer still owns framing,
 * ordered registration, bounded queues and cancellation on both ends. */
export function workerPort(endpoint: import('node:worker_threads').Worker | import('node:worker_threads').MessagePort): BinaryPort {
  let ended = false;
  return {
    listen(receive, closed) {
      endpoint.on('message', (data: Uint8Array | null) => {
        if (ended) return;
        if (data === null) {
          ended = true;
          closed();
        } else receive(data);
      });
    },
    send(data) {
      if (!ended) endpoint.postMessage(data, []);
    },
    close() {
      if (!ended) {
        ended = true;
        endpoint.postMessage(null, []);
      }
    },
  };
}
