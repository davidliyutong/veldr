import { z } from 'zod';
import { MAX_ZIP, type Distribution } from '#shared/plugins/archive.ts';
import { requirements } from '#shared/plugins/dependencies.ts';
import { HOST_API, sides, dependencies, version } from '#shared/plugins/package.ts';
import { InvalidPluginSignature } from '#shared/plugins/signing.ts';
import { pluginId } from '#shared/plugins/manifest.ts';
import { Fail } from '../../fail.ts';
import { readBody, routeMeta, type Http } from '../../http/app.ts';
import type { Ctx } from '../../http/env.ts';
import type { Machines } from '../../machines/manager.ts';
import type { PluginRuntime } from '../runtime.ts';
import {
  packageRoutes,
  maxPackageSelection,
  type PackagePick,
  type PackagePreview,
  type PackageChange,
  type PackageIssue,
  type DependencyProblem,
  type PackagePlan,
  type PackageSpec,
  type PluginSource,
  type SourceRequest,
  type PackageSnapshot,
  type InstalledPackage,
  type PluginNode,
} from '../../../../packages/hub-contract/src/plugins.ts';
export type { PackageChange };

export class PackageFailure extends Error {
  readonly issue: PackageIssue;
  readonly problem?: DependencyProblem;
  constructor(issue: PackageIssue, message?: string, problem?: DependencyProblem) {
    super(message ?? issue);
    this.issue = issue;
    this.problem = problem;
  }
}

export function describePackage({ manifest, digest, signer }: Distribution): PackagePreview {
  return {
    id: manifest.id,
    version: manifest.version,
    ...(manifest.hub?.defaultOff && { defaultOff: true }),
    dependencies: requirements(manifest),
    title: manifest.title,
    digest,
    signer: signer ?? null,
    entries: sides.filter((side) => !!manifest.entrypoints[side]),
  };
}

export interface PackageManager {
  installed(): InstalledPackage[];
  inspect(bytes: Uint8Array): Promise<PackagePreview>;
  plan(spec: PackageSpec, also?: PackagePick[]): Promise<PackagePlan>;
  sources(query: SourceRequest): Promise<PluginSource[]>;
  run(
    request: { action: 'uninstall'; id: string } | z.output<typeof installAction>,
    bytes: Uint8Array | undefined,
    review: PackageChange,
  ): Promise<unknown>;
}

const hash = z.string().regex(/^[0-9a-f]{64}$/);
const sourceId = z.union([hash, z.enum(['builtin', 'registry'])]);
const picks = z
  .array(z.strictObject({ source: sourceId, digest: hash }))
  .min(1)
  .max(maxPackageSelection - 1);
const installFile = z.strictObject({ action: z.enum(['install', 'update']), unsigned: hash.optional(), approval: hash.optional() });
export const installAction = z.union([
  installFile,
  installFile
    .extend({ id: pluginId, version: version.optional(), source: sourceId.optional(), digest: hash.optional(), also: picks.optional() })
    .refine((r) => !r.also || (r.action === 'install' && r.source && r.digest && r.approval)),
]);
export const sourceRequest = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('sources'), registry: z.boolean().optional() }),
  z.strictObject({ action: z.literal('addSource'), directory: z.string().min(1).max(4096) }),
  z.strictObject({ action: z.literal('removeSource'), source: hash }),
]) satisfies z.ZodType<SourceRequest>;
const query = z.strictObject({
  hubId: z.string(),
  bootId: z.string(),
  catalogRevision: z.int().nonnegative(),
  request: z.union([
    sourceRequest,
    z.strictObject({
      action: z.literal('plan'),
      also: picks.optional(),
      spec: z.strictObject({ id: pluginId, version, digest: hash, dependencies: dependencies.optional() }),
    }),
  ]),
});
const installedSelection = z.strictObject({
  id: pluginId,
  previous: hash.nullable(),
  pending: z.union([hash, z.literal('remove'), z.null()]),
});
const target = {
  hubId: z.string().min(1).max(256),
  bootId: z.string().min(1).max(128),
  catalogRevision: z.int().nonnegative(),
  ...installedSelection.shape,
};
const change = z
  .discriminatedUnion('action', [
    z.strictObject({
      ...target,
      action: z.enum(['install', 'update']),
      digest: hash,
      unsigned: hash.optional(),
      source: sourceId.optional(),
      also: picks.optional(),
      approval: hash.optional(),
    }),
    z.strictObject({
      ...target,
      action: z.literal('uninstall'),
      digest: z.null(),
      also: z
        .array(installedSelection)
        .min(1)
        .max(maxPackageSelection - 1)
        .optional(),
    }),
  ])
  .refine(
    (r) => r.action === 'uninstall' || !r.also || (r.action === 'install' && !!r.source && !!r.approval),
  ) satisfies z.ZodType<PackageChange>;

function nodes(machines: Machines): PluginNode[] {
  return machines.list().map((machine): PluginNode => {
    const { id, label, info, enabled } = machine.state();
    if (!machine.ready || !machine.connected) return { id, label, status: enabled ? 'offline' : 'disabled' };
    return machine.live().packages.status({ id, label, pid: info?.pid });
  });
}

export function packageIssue(error: unknown): PackageIssue {
  return error instanceof PackageFailure ? error.issue : error instanceof InvalidPluginSignature ? 'signature' : 'invalid';
}

function failure(c: Ctx, error: unknown): Response {
  if (error instanceof Fail) throw error;
  const code = packageIssue(error);
  return c.json(
    { error: code, problem: error instanceof PackageFailure ? error.problem : undefined },
    ['activation', 'changed', 'conflict', 'exists', 'dependency'].includes(code) ? 409 : 400,
  );
}

// Inspection runs on the local desktop before a byte can leave the device.
// A paired client can manage a headless workspace but cannot grant approval
// for another desktop, including a desktop that publishes its own Hub.
export function servePackageManagement(
  http: Http,
  runtime: PluginRuntime,
  machines: Machines,
  service?: { manager: PackageManager; headless: boolean },
) {
  const { manager, headless } = service ?? {};
  http.app.post(packageRoutes.inspect, routeMeta({ operation: 'hub', owner: 'ui' }), async (c) => {
    if (!c.var.sameHost || !manager) return c.notFound();
    try {
      return c.json(await manager.inspect(await readBody(c.req.raw, MAX_ZIP, c.req.raw.signal)));
    } catch (error) {
      return failure(c, error);
    }
  });
  for (const owner of ['backend', 'ui'] as const) {
    const path = owner === 'backend' ? packageRoutes.workspace : packageRoutes.device;
    http.app.get(path, routeMeta({ owner, operation: 'hub' }), (c) => {
      if (!manager || (owner === 'ui' && !c.var.sameHost)) return c.notFound();
      const { hubId, bootId, catalogRevision } = runtime.document();
      const snapshot: PackageSnapshot = {
        hubId,
        bootId,
        catalogRevision,
        hostAPI: HOST_API,
        canChange: c.var.sameHost || !!headless,
        headless: !!headless,
        plugins: manager.installed(),
        processes: runtime.processes(),
        nodes: nodes(machines),
      };
      c.header('Cache-Control', 'no-store');
      return c.json(snapshot);
    });
    http.app.post(path + '/sources', routeMeta({ owner, operation: 'hub' }), http.mutating('plugins.change'), async (c) => {
      if (!manager || (!c.var.sameHost && (owner === 'ui' || !headless))) return c.notFound();
      try {
        const input = query.parse(JSON.parse(Buffer.from(await readBody(c.req.raw, 64 << 10, c.req.raw.signal)).toString()));
        const { hubId, bootId, catalogRevision } = runtime.document();
        if (input.hubId !== hubId || input.bootId !== bootId || input.catalogRevision !== catalogRevision)
          throw new PackageFailure('changed');
        const { request } = input;
        c.var.audit.action = request.action;
        if (request.action === 'plan') return c.json(await manager.plan(request.spec, request.also));
        c.header('Cache-Control', 'no-store');
        return c.json(await manager.sources(request));
      } catch (error) {
        return failure(c, error);
      }
    });
    http.app.post(path, routeMeta({ owner, operation: 'hub' }), http.mutating('plugins.change'), async (c) => {
      if (!manager || (!c.var.sameHost && (owner === 'ui' || !headless))) return c.notFound();
      let review: PackageChange;
      try {
        review = change.parse(JSON.parse(c.req.header('X-Plugin-Review') ?? ''));
      } catch {
        throw new Fail('bad_request', 400);
      }
      c.var.audit.plugin = review.id;
      c.var.audit.action = review.action;
      const bytes = review.action === 'uninstall' || review.source ? undefined : await readBody(c.req.raw, MAX_ZIP, c.req.raw.signal);
      try {
        const request =
          review.action === 'uninstall'
            ? { action: review.action, id: review.id }
            : {
                action: review.action,
                unsigned: review.unsigned,
                approval: review.approval,
                ...(review.source && { id: review.id, digest: review.digest, source: review.source, also: review.also }),
              };
        await manager.run(request, bytes, review);
        return c.json({ ok: true });
      } catch (error) {
        return failure(c, error);
      }
    });
  }
}
