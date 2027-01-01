import * as z from 'zod/mini';
import {
  pluginEntryPoints,
  packageIssues,
  type DependencyProblem,
  type PackagePlan,
  type PluginSource,
  type PackagePreview,
  type PackageSnapshot,
  type PluginsDocument,
  type RestartRequest,
  type PluginState,
} from '@workspace/hub-contract/plugins';

export type { PluginsDocument, RestartRequest, PluginState };

const id = z.string().check(z.minLength(1));
const count = z.int().check(z.positive());
const digest = z.string().check(z.regex(/^[0-9a-f]{64}$/));
const activation = z.object({ plugin: id, seq: count, generation: count });
const variants = [
  z.object({ kind: z.literal('active'), activation }),
  z.object({ kind: z.literal('off') }),
  z.object({ kind: z.literal(['activating', 'retiring']), activation }),
  z.object({ kind: z.literal('blocked'), by: z.union([z.literal('hubRestart'), z.object({ plugin: id })]) }),
  z.object({ kind: z.literal('failed'), code: z.literal(['activate_failed', 'activate_timeout', 'commit_invalid']) }),
] as const;
const state = z.discriminatedUnion('kind', variants) satisfies z.ZodMiniType<PluginState>;
const request = z.object({
  hubId: id,
  bootId: id,
  catalogRevision: z.int().check(z.nonnegative()),
  generation: count,
  applied: z.record(id, z.boolean()),
}) satisfies z.ZodMiniType<RestartRequest>;
const progress = z.object({
  id,
  phase: z.literal(['pending', 'retiring', 'activating', 'finished']),
  request,
});
const row = z.object({
  id,
  requiredBy: z.optional(z.array(id)),
  desired: z.boolean(),
  applied: z.boolean(),
  reload: z.boolean(),
  version: z.optional(z.string()),
  digest: z.optional(digest),
  pending: z.optional(z.literal(['remove', 'replace'])),
  state,
});
const schema = z.object({
  hubId: id,
  bootId: id,
  revision: z.int().check(z.nonnegative()),
  catalogRevision: z.int().check(z.nonnegative()),
  capabilities: z.array(id),
  generation: count,
  hubRestartRequired: z.boolean(),
  restart: z.optional(progress),
  plugins: z.array(row),
}) satisfies z.ZodMiniType<PluginsDocument>;

/** Wire names for the API snapshot, taken from the schemas the clients read. */
export function pluginProtocol() {
  return {
    documentFields: Object.keys(schema.shape).sort(),
    pluginFields: Object.keys(row.shape).sort(),
    activationFields: Object.keys(activation.shape).sort(),
    states: variants.flatMap((v) => [...v.shape.kind.def.values]).sort(),
    restartFields: Object.keys(progress.shape).sort(),
    restartPhases: [...progress.shape.phase.def.values].sort(),
    requestFields: Object.keys(request.shape).sort(),
  };
}

/** One connection owns one boot. A push can outrun the initial GET. */
export function acceptPlugins(previous: PluginsDocument | undefined, raw: unknown, hubId?: string): PluginsDocument | undefined {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) return previous;
  const next = parsed.data;
  if (hubId !== undefined && next.hubId !== hubId) return previous;
  if (previous && (previous.hubId !== next.hubId || previous.bootId !== next.bootId || previous.revision >= next.revision)) return previous;
  if (new Set(next.plugins.map((p) => p.id)).size !== next.plugins.length) return previous;
  if (next.plugins.some((p) => 'activation' in p.state && p.state.activation.plugin !== p.id)) return previous;
  return next;
}

export const activePlugin = (document: PluginsDocument | undefined, id: string) =>
  document?.plugins.find((p) => p.id === id)?.state.kind === 'active';

export { restartRequest } from '@workspace/hub-contract/plugins';

const packageId = z.string().check(z.regex(/^[a-z][a-z0-9]{0,63}$/));
const version = z.string().check(z.minLength(1), z.maxLength(128));
const label = z.string().check(z.minLength(1), z.maxLength(160));
const source = z.union([digest, z.literal(['builtin', 'registry'])]);
const range = z.string().check(z.minLength(1), z.maxLength(256));
const metadata = {
  dependencies: z.optional(z.record(packageId, range)),
  id: packageId,
  title: z.optional(z.object({ en: label, 'zh-CN': z.optional(label) })),
  entries: z.array(z.literal(pluginEntryPoints)).check(z.maxLength(pluginEntryPoints.length)),
  signer: z.nullable(digest),
};
const preview = z.object({ ...metadata, version, digest, defaultOff: z.optional(z.boolean()) }) satisfies z.ZodMiniType<PackagePreview>;
const installed = z.object({
  ...metadata,
  version: z.optional(version),
  digest: z.optional(digest),
  requiredBy: z.optional(z.array(packageId)),
  source: z.optional(source),
  applied: z.boolean(),
  shipped: z.boolean(),
  revoked: z.optional(z.boolean()),
  state: z.literal(['active', 'off', 'activating', 'retiring', 'blocked', 'failed', 'unavailable']),
  pending: z.optional(z.literal(['replace', 'remove'])),
  nextDigest: z.optional(z.nullable(digest)),
  nextVersion: z.optional(z.nullable(version)),
  nextSigner: z.optional(z.nullable(digest)),
});
const node = { id, label: z.string() };
const packages = z.object({
  hubId: id,
  bootId: id,
  catalogRevision: z.int().check(z.nonnegative()),
  canChange: z.boolean(),
  headless: z.boolean(),
  hostAPI: version,
  plugins: z.array(installed),
  processes: z.array(z.object({ id, host: z.literal(['hub', 'extension']), pid: count })),
  nodes: z.array(
    z.discriminatedUnion('status', [
      z.object({ ...node, status: z.literal(['offline', 'disabled']) }),
      z.object({
        ...node,
        status: z.literal(['syncing', 'synced', 'retrying']),
        pid: z.optional(count),
        installed: z.array(z.object({ id: packageId, version, digest })),
      }),
    ]),
  ),
}) satisfies z.ZodMiniType<PackageSnapshot>;

const release = {
  ...preview.shape,
  source,
  defaultInstall: z.boolean(),
  category: z.optional(z.literal(['development', 'monitoring', 'documents', 'ai'])),
  description: metadata.title,
  size: z.optional(count),
};
const location = z.string().check(z.minLength(1));
const sources = z.array(
  z.object({
    id: source,
    kind: z.literal(['directory', 'registry']),
    location,
    unavailable: z.boolean(),
    rejected: z.array(z.object({ file: id, issue: z.literal(packageIssues) })),
    packages: z.array(z.object({ ...release, blocked: z.optional(z.literal(['version', 'signer_changed'])) })),
  }),
);
const plan = z.object({
  add: z.array(z.object({ ...release, location })).check(z.maxLength(64)),
  disabled: z.array(packageId),
  approval: digest,
});
const problem = z.union([
  z.object({ kind: z.literal(['cycle', 'limit']), id: packageId, consumer: packageId }),
  z.object({
    kind: z.literal(['missing', 'version', 'pending', 'required']),
    id: packageId,
    consumer: packageId,
    range,
    version: z.optional(version),
  }),
]);
export const readDependencyProblem = (raw: unknown): DependencyProblem | undefined => problem.safeParse(raw).data;
export const readPackagePlan = (raw: unknown): PackagePlan => plan.parse(raw);
export function readPluginSources(raw: unknown): PluginSource[] {
  const items = sources.parse(raw);
  if (new Set(items.map((item) => item.id)).size !== items.length || items.some((s) => s.packages.some((p) => p.source !== s.id)))
    throw Error('inconsistent plugin sources');
  return items;
}

export const readPackagePreview = (raw: unknown): PackagePreview => preview.parse(raw);

export function readPackageSnapshot(raw: unknown): PackageSnapshot {
  const result = packages.parse(raw);
  for (const rows of [result.plugins, result.nodes, result.processes]) {
    if (new Set(rows.map((row) => row.id)).size !== rows.length) throw Error('duplicate package status');
  }
  return result;
}
