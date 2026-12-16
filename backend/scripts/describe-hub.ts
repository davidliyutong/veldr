// Compose a fresh, offline hub for each reader. Keep the three consumers'
// own projections separate: Hono registrations, ownership and wire contracts.
import { Access } from '#kernel/access/index.ts';
import { discard } from '#shared/lib/log.ts';
import { noAudit } from '#kernel/audit.ts';
import { Keybindings } from '#kernel/config/keybindings/index.ts';
import { hubModules } from '#kernel/config/registry.ts';
import { Settings } from '#kernel/config/settings/index.ts';
import { createHub, type Hub } from '#kernel/hub.ts';
import { Guard } from '#kernel/http/guard.ts';
import { Machines } from '#kernel/machines/manager.ts';
import { Registry } from '#kernel/machines/registry.ts';
import { describedFeatures, hostRoutes } from '#hosts/common/compose.ts';

export interface HubDescription {
  hub: Hub;
  features: ReturnType<typeof describedFeatures>;
  modules: ReturnType<typeof hubModules>;
}

/** Readers are synchronous. No transports or background services start. */
export function withHubDescription<T>(read: (description: HubDescription) => T): T {
  const features = describedFeatures();
  const modules = hubModules(features);
  const settings = new Settings('', { modules });
  const hub = createHub({
    guard: new Guard({ allowedOrigins: [], logger: discard }),
    audit: noAudit,
    logger: discard,
    machines: new Machines({
      specs: [],
      registry: Registry.memory(),
      logger: discard,
      dial: () => Promise.reject(new Error('no machines')),
    }),
    settings,
    features,
  });
  try {
    const stop = hostRoutes(hub, { access: new Access(), settings, keybindings: new Keybindings(''), sshLogin: true });
    try {
      return read({ hub, features, modules });
    } finally {
      stop();
    }
  } finally {
    hub.presence.close();
  }
}
