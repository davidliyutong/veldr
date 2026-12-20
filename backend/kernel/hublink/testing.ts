import { hostRoutes } from '#hosts/common/compose.ts';
import { extensions } from '#hosts/common/source-fixtures.ts';
import { testExtensionHost } from '../plugins/extensions/testing.ts';
import { builtins } from '#hosts/common/source-fixtures.ts';
import { discard } from '#shared/lib/log.ts';
import { Access } from '../access/index.ts';
import { Keybindings } from '../config/keybindings/index.ts';
import { catalogModules } from '../config/registry.ts';
import { Settings } from '../config/settings/index.ts';
import { ephemeralHubIdentity } from '../devices/index.ts';
import { createHub } from '../hub.ts';
import { Guard } from '../http/guard.ts';
import { localSpec, memoryAudit, sshSpec, testMachines } from '../testingMachines.ts';
import type { Spec } from '../machines/spec.ts';
import type { ForwardDialer } from './forward.ts';
import type { HubPublisher } from './publisher.ts';
import { HublinkServer, type HublinkServerOptions } from './server.ts';

export const local = localSpec('Local');
export const gpu = sshSpec('m1', 'gpu.example', 'GPU Box');

/** Mount after adding any test routes or constructing a publisher that uses the server. */
export function testHublink(
  opts: {
    now?: () => number;
    specs?: Spec[];
    serverOpts?: Partial<HublinkServerOptions>;
    dialForward?: ForwardDialer;
    allowedOrigins?: string[];
    flags?: Record<string, string>;
    hubName?: () => string;
  } = {},
) {
  const { audit, records } = memoryAudit();
  const access = new Access({ audit, now: opts.now });
  const identity = ephemeralHubIdentity();
  const features = builtins().map((f) =>
    'load' in f && f.declarations().forward && opts.dialForward
      ? {
          ...f,
          load: async () => ({
            activate: async (ctx: import('../plugins/runtime.ts').Context) => {
              const local = await f.load();
              await local.activate({ ...ctx, forward: () => ctx.forward(opts.dialForward!) });
            },
          }),
        }
      : f,
  );
  const settings = new Settings('', { catalog: catalogModules(features), flags: opts.flags });
  const hub = createHub({
    guard: new Guard({ allowedOrigins: opts.allowedOrigins ?? [], logger: discard }),
    audit,
    logger: discard,
    machines: testMachines(opts.specs ?? [], { localSupported: process.platform !== 'win32' }),
    settings,
    catalog: features,
    extensionHost: testExtensionHost(extensions),
  });
  const server = new HublinkServer({ ...opts.serverOpts, hub, identity, access, audit, logger: discard });
  function mount(publisher?: HubPublisher) {
    const stopRoutes = hostRoutes(hub, {
      access,
      settings,
      keybindings: new Keybindings(''),
      identity,
      remote: publisher,
      hubName: opts.hubName,
      online: () => server.onlineDeviceIds(),
      sshLogin: false,
    });
    const close = () =>
      server
        .close()
        .finally(stopRoutes)
        .finally(() => hub.plugins.shutdown(AbortSignal.timeout(3500)));
    return publisher ? () => publisher.close().finally(close) : close;
  }
  return { hub, catalog: features, audit, access, identity, devices: access.devices, server, records, settings, mount };
}
