import type { BinaryPort } from '@workspace/services/rpc';

export function messagePort(port: MessagePort, dispose?: () => void): BinaryPort {
  return {
    listen(receive, closed) {
      port.onmessage = ({ data }) =>
        ArrayBuffer.isView(data) ? receive(new Uint8Array(data.buffer, data.byteOffset, data.byteLength)) : closed();
      port.onmessageerror = closed;
      port.addEventListener('close', closed);
      port.start();
    },
    send(data) {
      port.postMessage(data);
    },
    close() {
      port.close();
      dispose?.();
    },
  };
}
