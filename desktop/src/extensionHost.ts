// Only Main can issue a new workbench port. A connection and its mirrors
// are scoped to the originating document, including on remote windows.
import { attachModule } from '@workspace/services/extension';
import type { BinaryPort } from '@workspace/services/rpc';
import { openPluginStorage } from '../../backend/shared/plugins/storage';
import { localExtensions } from './extensionCatalog';

const sessions = new Map<string, Electron.MessagePortMain>();
process.parentPort.on('message', ({ data, ports }) => {
  if (data === 'ping') return process.parentPort.postMessage('pong');
  if (data.close) {
    sessions.get(data.close)?.close();
    sessions.delete(data.close);
    return;
  }
  const { id, ticket, code, base } = data;
  const port = ports[0];
  const connect =
    code instanceof Uint8Array
      ? (link: BinaryPort) => {
          try {
            // Main supplies the owning session's partition. Private device
            // data never crosses the workspace connection.
            const store = base ? openPluginStorage(base, id) : undefined;
            if (store) port.once('close', store.close);
            const storage = store && { state: store.state, storagePath: store.storagePath, cachePath: store.cachePath };
            void attachModule(link, () => import('data:text/javascript;base64,' + Buffer.from(code).toString('base64')), storage);
          } catch {
            link.close();
          }
        }
      : localExtensions.get(id);
  if (!connect || !port || sessions.has(ticket)) {
    port?.close();
    process.parentPort.postMessage(ticket);
    return;
  }
  sessions.set(ticket, port);
  port.once('close', () => {
    if (sessions.delete(ticket)) process.parentPort.postMessage(ticket);
  });
  connect({
    listen(receive, closed) {
      port.on('message', ({ data }) =>
        ArrayBuffer.isView(data) ? receive(new Uint8Array(data.buffer, data.byteOffset, data.byteLength)) : closed(),
      );
      port.once('close', closed);
      port.start();
    },
    send(data) {
      port.postMessage(data);
    },
    close() {
      port.close();
    },
  });
});
