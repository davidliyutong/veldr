import type { EndpointSpecTable } from '@workspace/desktop-contract';
import { localModulePath, type UiCapabilities } from '@workspace/hub-contract/plugins';
import type { HubHost } from './hub';
import type { PluginIpcRegistrar, ResolvedIpcSender } from './ipcContract';
import type { DesktopPlugin, DesktopPluginHost } from './pluginHost';

type Handler = (sender: ResolvedIpcSender<unknown>, params: unknown) => unknown;
type Binding = { digest: string; handlers: Map<string, Handler>; dispose?: () => void };

// Only the device's own hub can select a program. The preloaded contract
// validates IPC before the shell looks up a package or evaluates any code.
export function shellPackage(id: string, contract: EndpointSpecTable, local: () => Pick<HubHost, 'fetch'> | undefined): DesktopPlugin {
  return {
    id,
    install(host) {
      const ipc = host.ipc(contract);
      let current: Binding | undefined;
      let pending: Promise<Binding | undefined> | undefined;
      const stop = new AbortController();
      const drop = () => {
        const binding = current;
        current = undefined;
        binding?.dispose?.();
      };
      async function select() {
        const hub = local();
        if (!hub || stop.signal.aborted) return;
        const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(5000)]);
        const view = await hub.fetch('/api/ui/capabilities', { signal });
        if (!view.ok) return;
        const { packages } = (await view.json()) as UiCapabilities;
        const digest = packages?.find((entry) => entry.id === id)?.digest;
        if (!digest || current?.digest !== digest) drop();
        if (!digest || current) return current;
        const res = await hub.fetch(localModulePath(id, digest, 'desktop'), { signal });
        if (!res.ok) return;
        const url = 'data:text/javascript;base64,' + Buffer.from(await res.arrayBuffer()).toString('base64');
        const { desktopPlugin: plugin } = (await import(url)) as { desktopPlugin: DesktopPlugin };
        signal.throwIfAborted();
        if (plugin.id !== id) throw Error('desktop plugin identity mismatch');
        const handlers = new Map<string, Handler>();
        function bind(name: string, kind: 'call' | 'send', handler: Handler) {
          if (!Object.hasOwn(contract, name) || contract[name]?.kind !== kind || handlers.has(name))
            throw Error('invalid desktop endpoint');
          handlers.set(name, handler);
        }
        const registrar: PluginIpcRegistrar = {
          handle: (name, handler) => bind(name, 'call', handler),
          on: (name, handler) => bind(name, 'send', handler),
        };
        const dispose = plugin.install({ ...host, ipc: (() => registrar) as DesktopPluginHost['ipc'] });
        current = { digest, handlers, dispose: dispose || undefined };
        return current;
      }
      for (const [key, endpoint] of Object.entries(contract)) {
        if (endpoint.kind === 'send') {
          // Revocation and stop must reach the current grant synchronously.
          ipc.on(key, (ctx, params) => current?.handlers.get(key)?.(ctx, params));
        } else {
          ipc.handle(key, async (ctx, params) => {
            pending ??= select().finally(() => {
              pending = undefined;
            });
            try {
              const binding = await pending;
              const fn = binding?.handlers.get(key);
              if (fn && binding === current) return await fn(ctx, params);
            } catch {
              if (!stop.signal.aborted) host.audit('shell:plugins', 'desktop handler unavailable: ' + id + '.' + key);
            }
            return endpoint.fallback;
          });
        }
      }
      return () => {
        stop.abort();
        drop();
      };
    },
  };
}
