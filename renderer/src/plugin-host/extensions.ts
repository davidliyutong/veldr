import { RpcPeer, type BinaryPort, type Handlers, type Methods } from '@workspace/services/rpc';
import { useHubPlugins } from '../core/hubPlugins';
import { desktopExtension } from '../host/desktop/extensions';
import { messagePort } from '../host/extensionPort';

function browserExtension(id: string, digest?: string): BinaryPort {
  const worker = new Worker(new URL('./extensionWorker.ts', import.meta.url), { type: 'module' });
  const { port1, port2 } = new MessageChannel();
  const port = messagePort(port1, () => worker.terminate());
  worker.postMessage(digest ? { id, digest } : id, [port2]);
  return {
    ...port,
    listen(read, closed) {
      worker.onerror = closed;
      worker.onmessageerror = closed;
      port.listen(read, closed);
    },
  };
}

/** One lazy link per workbench activation. Mirror state belongs to the peer
 * and must be seeded again after a lost utility process or worker. */
export function localExtension<Remote extends Methods, Local extends Methods, Update = never>(
  id: string,
  handlers: Handlers<Local>,
  digest?: string,
) {
  digest ??= useHubPlugins.getState().local?.packages?.find((p) => p.id === id && p.extension)?.digest;
  type Peer = RpcPeer<Remote, Local, Update>;
  let pending: Promise<Peer> | undefined;
  let owner = new AbortController();
  function connect() {
    if (pending) return pending;
    const { signal } = owner;
    const task = (async () => {
      const port = await (desktopExtension(id, signal, digest) ?? browserExtension(id, digest));
      if (signal.aborted) {
        port.close();
        signal.throwIfAborted();
      }
      const peer = new RpcPeer<Remote, Local, Update>(port, handlers, {
        closed: () => {
          if (pending === task) pending = undefined;
        },
      });
      return peer;
    })();
    pending = task;
    void task.catch(() => {
      if (pending === task) pending = undefined;
    });
    return task;
  }
  return {
    connect,
    get signal() {
      return owner.signal;
    },
    dispose() {
      owner.abort();
      if (pending)
        void pending.then(
          (peer) => peer.close(),
          () => {},
        );
      pending = undefined;
      owner = new AbortController();
    },
  };
}
