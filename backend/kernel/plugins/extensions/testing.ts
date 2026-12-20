import { channelPair } from '../../channel.ts';
import type { BinaryPort } from '../../../../packages/services/src/rpc.ts';
import type { ExtensionModules } from './api.ts';
import { serveExtensions } from './child.ts';
import type { ExtensionHostProvider } from './contract.ts';

// A test with an injected clock or store can keep its handles in this VM.
// Only the transport changes. The catalog, both proxies and the wire are real.
export function testExtensionHost(modules: ExtensionModules): ExtensionHostProvider {
  const port = (channel: ReturnType<typeof channelPair>['a']): BinaryPort => ({
    listen(receive, closed) {
      channel.adopt(() => ({
        message: (data) => (typeof data === 'string' ? closed() : receive(data)),
        close: closed,
      }));
    },
    send: (data) => channel.send(data),
    close: () => channel.close(),
  });
  return {
    supports: (key, id) => modules.get(key)?.id === id,
    spawn() {
      const { a, b } = channelPair();
      const done = Promise.withResolvers<void>();
      const peer = serveExtensions(port(b), modules, done.resolve);
      return { port: port(a), exited: done.promise, kill: () => peer.close() };
    },
  };
}
