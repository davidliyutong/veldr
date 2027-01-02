import { hubWorker } from '#shared/lib/hub-worker.ts';
import { z } from 'zod';
import type { Distribution } from '#shared/plugins/archive.ts';
import { requirements, packageHost } from '#shared/plugins/dependencies.ts';
import { sourceManifest } from '#shared/plugins/package.ts';
import { defineProtocol } from '#shared/proto/protocol.ts';
import { bool, number, text, validate, type Setting } from '../../config/settings/index.ts';
import { declareHub, type Declarations } from '../declarations.ts';
import type { CorePlugin, CatalogEntry } from '../catalog.ts';

// Generate the same pure declarations in the core and in the child. Only
// the child imports the entry point. Device-only packages have no hub code.
export function packageMetadata(m: z.output<typeof sourceManifest>, digest?: string) {
  const { id, contributes: c = {} } = m;
  const manifest = {
    id,
    order: m.order ?? 1000,
    operation: m.operation ?? 'hub',
    hub: packageHost(m, !!m.entrypoints.hub),
    ui: m.entrypoints.ui ? 'startup' : undefined,
    machine: !!m.entrypoints.machine,
    extension: !!m.entrypoints.extension,
  };
  const settings: Record<string, Setting> = {};
  for (const [key, initial] of Object.entries(c.settings ?? {})) {
    const rule = c.rules?.[key];
    const placement = { section: id, owner: rule?.owner ?? ('backend' as const), order: rule?.order };
    const value =
      typeof initial === 'boolean'
        ? bool({ ...placement, default: initial })
        : typeof initial === 'number'
          ? number({ ...placement, default: initial, min: rule?.min, max: rule?.max, integer: rule?.integer })
          : text({ ...placement, default: initial });
    if (!validate(value, initial).ok) throw Error('invalid default: ' + key);
    settings[key] = value;
  }
  const machineProtocol = c.actions && {
    ...defineProtocol(id, Object.fromEntries(c.actions.map((name) => [name, { params: z.json(), result: z.json() }]))),
    packageDigest: digest,
  };
  const fields = (names: string[]) => Object.fromEntries(names.map((name) => [name, z.string().regex(/^[A-Za-z0-9_-]{1,64}$/)]));
  const rejections = Object.fromEntries(
    Object.entries(c.rejections ?? {}).map(([tag, r]) => [
      tag,
      {
        channel: 'plugin' as const,
        type: r.type,
        fields: r.fields,
        request: z.object({ t: z.literal(tag), ...fields(r.required) }),
        response: z.strictObject({ t: z.literal(r.type), ...fields(r.fields), code: z.string(), transient: z.boolean() }),
      },
    ]),
  );
  const info = declareHub(manifest, {
    rejections,
    capabilities: c.capabilities,
    wsEvents: c.wsEvents,
    machineProtocol,
    settings: c.settings && { sections: [{ id, order: c.sectionOrder ?? manifest.order, plugin: id, domain: 'plugins' }], settings },
    routes: (c.routes ?? []).map(({ method, machine, path, events, operation, subOp }) => ({
      method,
      events,
      subOp,
      ...(operation && { operation }),
      path: (machine ? '/api/m/:id/p/' : '/api/p/') + id + (path === '/' ? '' : path),
      ...(machine && { guard: true as const }),
    })),
  });
  return { manifest, declarations: () => info };
}
// A workspace implementation can refine the JSON transport with typed
// codecs. It cannot add a route, setting or machine action at activation.
export function declareWorkbench(input: unknown, codecs: Pick<Declarations, 'machineProtocol' | 'errorCodes' | 'rejections' | 'wsEvents'>) {
  const m = sourceManifest.parse(input);
  const info = packageMetadata(m).declarations();
  const keys = (value: object = {}) => Object.keys(value).sort().join(',');
  if (
    keys(codecs.machineProtocol?.actions) !== keys(info.machineProtocol?.actions) ||
    keys(codecs.rejections) !== keys(info.rejections) ||
    keys(Object.fromEntries((codecs.wsEvents ?? []).map((e) => [e.direction + '.' + e.type, true]))) !==
      keys(Object.fromEntries((info.wsEvents ?? []).map((e) => [e.direction + '.' + e.type, true])))
  )
    throw Error('inconsistent workspace protocol: ' + m.id);
  return { ...info, ...codecs };
}

// Prepare only approved bytes. Inspection and directory scans never evaluate modules.
const services = new WeakMap<Uint8Array, CorePlugin>();
export async function prepareService(distribution: Distribution, sdk: ReadonlyMap<string, unknown>) {
  const { manifest: m, modules } = distribution;
  if (!m.service) return;
  const bytes = modules.hub!;
  if (services.has(bytes)) return;
  const { importModule } = await import('#shared/plugins/loader.ts');
  const module = await importModule(bytes, m.integrity.hub, sdk);
  const plugin: CorePlugin = module.createPlugin();
  if (plugin.manifest.id !== m.id || plugin.declarations().id !== m.id || typeof plugin.load !== 'function')
    throw Error('invalid service entry: ' + m.id);
  services.set(bytes, plugin);
}
export function packageEntry(distribution: Distribution): CatalogEntry {
  const m = distribution.manifest;
  if (m.service) {
    const plugin = services.get(distribution.modules.hub!);
    if (!plugin) throw Error('service was not admitted: ' + m.id);
    const manifest = {
      ...plugin.manifest,
      hub: { ...m.hub!, requires: Object.keys(requirements(m)).filter((id) => !m.hub?.uses?.includes(id)) },
    };
    const worker: typeof hubWorker = (config) => {
      if (!m.hub?.stateWorker || config.kind !== m.id) throw Error('unknown plugin worker');
      return hubWorker({ kind: 'package', config, bytes: distribution.modules.hub!, integrity: m.integrity.hub });
    };
    return {
      manifest,
      distribution,
      declarations: () => plugin.declarations(),
      async load() {
        const instance = await plugin.load();
        return { activate: (ctx) => instance.activate({ ...ctx, host: { ...ctx.host, worker, stateWorkerPool: undefined } }) };
      },
    };
  }
  return { ...packageMetadata(distribution.manifest, distribution.digest), extension: distribution };
}
