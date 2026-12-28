// The host finishes registering its routes synchronously. The first
// lifecycle turn then reserves every plugin route before activating any.
import type { Logger } from '#shared/lib/log.ts';
import type { Audit } from './audit.ts';
import { DiagnosticHub } from './diagnostics/ring.ts';
import { PresenceArbitrator } from './devices/presence.ts';
import type { Keybindings } from './config/keybindings/index.ts';
import type { Settings } from './config/settings/index.ts';
import type { ExtensionHostProvider } from './plugins/extensions/contract.ts';
import type { CatalogEntry } from './plugins/catalog.ts';
import { Fail } from './fail.ts';
import { type Http, routeMeta } from './http/app.ts';
import type { Peer } from './http/env.ts';
import type { ForwardProvider } from './hublink/forward.ts';
import type { Guard } from './http/guard.ts';
import type { Machines } from './machines/manager.ts';
import { Pages } from './pages.ts';
import { followMachinePackages } from './machines/package-sync.ts';
import { projectUi } from './plugins/ui.ts';
import { servePackageManagement, type PackageManager } from './plugins/packages/management.ts';
import { PluginRuntime } from './plugins/runtime.ts';
import type { HostInputs } from './plugins/host.ts';

export interface HubOptions {
  guard: Guard;
  audit: Audit;
  logger: Logger;
  machines: Machines;
  settings: Settings;
  keybindings?: Keybindings;
  catalog: readonly CatalogEntry[] | ((runtime: PluginRuntime) => Promise<void>);
  packages?: { manager: PackageManager; headless: boolean };
  extensionHost?: ExtensionHostProvider;
  hubId?: string;
  host?: HostInputs;
  /** Optional shared bounded diagnostic ring buffer (created if omitted). */
  diagnostics?: DiagnosticHub;
  /** Optional shared human-presence arbitrator (created if omitted). */
  presence?: PresenceArbitrator;
}

export interface Hub {
  readonly http: Http;
  readonly plugins: PluginRuntime;
  readonly ready: Promise<void>;
  readonly pages: Pages;
  /** The local UI's event channel, independent of the selected backend. */
  readonly uiPages: Pages;
  readonly presence: PresenceArbitrator;
  readonly machines: Machines;
  /** Bounded diagnostic ring buffer for hub, machine, feature, and audit events. */
  readonly diagnostics: DiagnosticHub;
  readonly forward?: ForwardProvider;
  /** Answers a request. */
  fetch(req: Request, peer: Peer): Promise<Response>;
  /** Stop plugins while their nodes can still acknowledge releases. */
  run(signal: AbortSignal): Promise<void>;
  /** Drops what plugins keep for a removed machine. */
  forget(machine: string): Promise<void>;
}

export function createHub(o: HubOptions): Hub {
  const diagnostics = o.diagnostics ?? new DiagnosticHub();
  const audit = diagnostics.wrapAudit(o.audit);
  const options = {
    guard: o.guard,
    audit,
    logger: o.logger,
    machine: (id: string) => o.machines.get(id),
    diagnostics,
  };
  const presence = o.presence ?? new PresenceArbitrator();
  const pages = new Pages({ logger: o.logger, audit, presence, defaultOwner: 'backend' });
  const uiPages = new Pages({ logger: o.logger, audit, trackActive: false, defaultOwner: 'ui' });
  pages.declareOutbound('plugin', 'backend');
  pages.declareOutbound('plugins', 'backend');
  let modules: ReturnType<typeof followMachinePackages> | undefined;
  const sync = () =>
    modules?.update(
      plugins.document().plugins.flatMap((row) => {
        const dist = row.applied && (row.state.kind === 'active' || row.state.kind === 'activating') && plugins.distribution(row.id);
        return dist && dist.modules.machine ? [dist] : [];
      }),
    );
  const plugins = new PluginRuntime({
    hubId: o.hubId ?? '',
    extensionHost: o.extensionHost,
    kernel: {
      logger: o.logger,
      audit,
      presence,
      pages,
      uiPages,
      machines: o.machines,
      settings: o.settings,
      keybindings: o.keybindings,
      host: o.host ?? { offline: true, home: () => '', controlDir: '', verifyKey: '' },
    },
    deadline: () => AbortSignal.timeout(10_000),
    changed: (document) => {
      pages.broadcast({ t: 'plugins', document });
      capabilities.update(document);
      sync();
    },
    report: (id, error) => diagnostics.asLogger('plugin:' + id, { source: 'feature', pluginId: id }, o.logger)(String(error)),
  });
  pages.onOpen((page) => page.send({ t: 'plugins', document: plugins.document() }));
  const router = plugins.http(options, o.machines);
  const http = router.base;
  servePackageManagement(http, plugins, o.machines, o.packages);
  // The pages' event channel (pages.ts).
  http.app.get('/ws', routeMeta({ owner: 'backend', kind: 'ws', operation: 'hub' }), (c) => {
    if (!c.env.upgrade) throw new Fail('upgrade_required', 426);
    return c.env.upgrade(
      (ch) =>
        pages.connect(ch, {
          client: c.var.client,
          who: c.var.who,
          deviceClass: c.var.deviceClass,
          deviceId: c.env.deviceId,
        }),
      { compress: true },
    );
  });

  o.machines.setStreamHandler(plugins.serveAgent);
  const capabilities = projectUi(
    () => plugins.uiCapabilities,
    o.settings,
    uiPages,
    (id) => plugins.distribution(id),
  );
  const stopCapabilities = capabilities.serve(http, () => plugins.document());
  const startup = typeof o.catalog === 'function' ? o.catalog(plugins) : plugins.change({ add: o.catalog });
  const ready = startup.then(() => {
    if (o.hubId && typeof o.catalog === 'function') {
      modules = followMachinePackages(o.machines, o.hubId, o.logger);
      sync();
    }
  });
  return {
    plugins,
    ready,
    get http() {
      return router.current;
    },
    pages,
    uiPages,
    presence,
    machines: o.machines,
    diagnostics,
    get forward() {
      return plugins.forward;
    },
    fetch: async (req, peer) => {
      await ready;
      return router.current.app.fetch(req, peer);
    },
    async run(signal) {
      try {
        const machines = new AbortController();
        const done = o.machines.run(machines.signal);
        await new Promise<void>((resolve) =>
          signal.aborted ? resolve() : signal.addEventListener('abort', () => resolve(), { once: true }),
        );
        // An immediate stop may race the host handshake and catalog restore.
        // Leave startup errors visible to ready's callers and join the last
        // registration before tearing down its resources.
        await ready.catch(() => {});
        // Ending the hub is a disconnect, not a change to the user's
        // switches. Keep the last live bindings in offline editors.
        pages.shutdown();
        uiPages.shutdown();
        try {
          await plugins.shutdown(AbortSignal.timeout(3500));
        } finally {
          machines.abort();
          await done;
        }
      } finally {
        modules?.close();
        stopCapabilities();
        presence.close();
      }
    },
    forget: (machine) => o.machines.forget(machine),
  };
}
