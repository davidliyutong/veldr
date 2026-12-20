import type { LocalContext, PluginStorage } from './plugin';
import { RpcPeer, RpcError, type BinaryPort, type Method } from './rpc';

export type LocalActions = {
  invoke: Method<{ action: string; params?: unknown }, unknown>;
};
export type WorkbenchActions = {
  showInformationMessage: Method<string>;
};

// A workbench module can own a typed duplex protocol (including mirrors
// and reverse calls). Start reading its port only after loading the code.
export async function attachModule(
  port: BinaryPort,
  load: () => Promise<{ connect: (p: BinaryPort, storage?: PluginStorage) => void } | { actions: Record<string, unknown> }>,
  storage?: PluginStorage,
) {
  try {
    const module = await load();
    if ('connect' in module) module.connect(port, storage);
    else connectModule(port, async () => module, storage);
  } catch {
    port.close();
  }
}

/** The device host and a browser worker expose the same client API.
 * The action table and its connection belong to the requesting window. */
export function connectModule(port: BinaryPort, load: () => Promise<{ actions: Record<string, unknown> }>, storage?: PluginStorage) {
  let module: ReturnType<typeof load> | undefined;
  const peer = new RpcPeer<WorkbenchActions, LocalActions>(port, {
    async invoke({ action, params }, { signal }) {
      const { actions } = await (module ??= load());
      signal.throwIfAborted();
      if (!actions || !Object.hasOwn(actions, action)) throw new RpcError('method_not_found');
      const run = actions[action];
      if (typeof run !== 'function') throw new RpcError('method_not_found');
      const showInformationMessage = async (text: string) => {
        await peer.call('showInformationMessage', text, { signal });
      };
      const value = await run(params, { signal, showInformationMessage, storage } satisfies LocalContext);
      return { value };
    },
  });
}
