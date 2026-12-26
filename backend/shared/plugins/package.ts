import { pluginEntryPoints } from '../../../packages/hub-contract/src/plugins.ts';
import { z } from 'zod';
import semver from 'semver';
import { OPERATIONS } from './operations.ts';
import { pluginId, pluginManifest, PLATFORMS, WHENS } from './manifest.ts';
import { HUB_NATIVE_PLATFORMS, MAX_PLUGIN_NATIVE_BYTES, nativePlatformsFor, pluginNativeZipPath } from './native.ts';
import { validCapabilities } from '../proto/hublink/hello.ts';

// The API injected into plugins is versioned independently of the client
// wire protocol, product releases and the ZIP layout.
export const HOST_API = '1.0.0';
export const sides = pluginEntryPoints;
export type Side = (typeof sides)[number];
export const modulePath = (side: Side) => 'dist/' + side + '.mjs';

export const version = z
  .string()
  .min(1)
  .max(128)
  .refine((v) => !!semver.valid(v) && /^\d/.test(v) && v.trim() === v, 'invalid plugin version');
const range = z
  .string()
  .trim()
  .min(1)
  .max(256)
  .refine((v) => !!semver.validRange(v), 'invalid version range');
export const dependencies = z.record(pluginId, range).refine((d) => Object.keys(d).length <= 128, 'too many dependencies');
const side = z.enum(sides);
const entrypoints = z.partialRecord(
  side,
  z
    .string()
    .min(1)
    .max(256)
    .regex(/^(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+\.(?:[cm]?[jt]s|[jt]sx)$/),
);
const label = z.string().trim().min(1).max(160);
const localized = z.strictObject({ en: label, 'zh-CN': label.optional() });
const name = z
  .string()
  .max(112)
  .regex(/^[a-zA-Z][a-zA-Z0-9_-]*(?:\.[a-zA-Z][a-zA-Z0-9_-]*)*$/);
const route = z
  .strictObject({
    method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']),
    path: z
      .string()
      .max(256)
      .regex(/^(?:\/|(?:\/(?:[a-zA-Z0-9_~-]+|:\w+))+)$/),
    machine: z.literal(true).optional(),
    operation: z.enum(OPERATIONS).optional(),
    subOp: name.optional(),
    events: z.array(name).max(32).optional(),
  })
  .refine(({ path, machine }) => {
    const params = path.split('/').filter((s) => s.startsWith(':'));
    if (machine) params.push(':id');
    return new Set(params).size === params.length;
  }, 'duplicate route parameter');
export const actionNames = z.array(name).min(1).max(128);
const contributes = z.strictObject({
  routes: z.array(route).max(128).optional(),
  settings: z.record(name, z.union([z.boolean(), z.number(), z.string().max(4096)])).optional(),
  sectionOrder: z.int().nonnegative().optional(),
  rules: z
    .record(
      name,
      z.strictObject({
        owner: z.enum(['backend', 'ui']),
        order: z.int().nonnegative(),
        min: z.number().optional(),
        max: z.number().optional(),
        integer: z.boolean().optional(),
      }),
    )
    .optional(),
  rejections: z.record(name, z.strictObject({ type: name, fields: z.array(name), required: z.array(name) })).optional(),
  wsEvents: z
    .array(z.strictObject({ type: name, direction: z.enum(['in', 'out']) }))
    .max(128)
    .optional(),
  capabilities: z.array(name).max(64).refine(validCapabilities).optional(),
  actions: actionNames.optional(),
  commands: z
    .array(z.strictObject({ id: name, title: localized }))
    .min(1)
    .max(128)
    .optional(),
});

export const projectManifest = pluginManifest.partial({ order: true }).extend({
  version,
  dependencies: dependencies.optional(),
  defaultInstall: z.boolean().optional(),
  engines: z.strictObject({ host: range }),
  title: localized.optional(),
  shortcutSection: z
    .strictObject({
      id: z
        .string()
        .max(64)
        .regex(/^[a-z][a-z0-9]*$/),
      order: z.int().nonnegative(),
    })
    .optional(),
  shortcuts: z
    .array(
      z.strictObject({
        id: z
          .string()
          .max(128)
          .regex(/^[a-z][a-zA-Z0-9]*(?:[.][a-zA-Z0-9]+)+$/),
        section: z.string().min(1),
        order: z.int().nonnegative(),
        before: z.string().min(1).optional(),
        when: z.enum(WHENS).default('terminal'),
        defaults: z
          .array(
            z.strictObject({
              key: z.string().min(1).max(128),
              platforms: z.array(z.enum(PLATFORMS)).refine((v) => new Set(v).size === v.length),
            }),
          )
          .default([]),
        gestures: z.boolean().optional(),
      }),
    )
    .optional(),
  panel: z
    .string()
    .regex(/^[A-Z][A-Za-z0-9]*$/)
    .optional(),
  api: z.literal('workbench').optional(),
  libraries: z
    .array(
      z
        .string()
        .max(160)
        .regex(/^(?:@[a-z0-9][a-z0-9_-]*\/)?[a-z0-9][a-z0-9_-]*(?:\/[A-Za-z0-9_-][A-Za-z0-9._-]*)*(?:\?url)?$/),
    )
    .max(64)
    .optional(),
  ui: z.enum(['startup', 'lazy', 'resident', 'settings']).optional(),
  editorExtensions: z.array(z.string().regex(/^[a-z0-9]+$/)).optional(),
  build: z.literal(true).optional(),
  uiRequires: z.array(pluginId).max(128).optional(),
  machineOrder: z.int().nonnegative().optional(),
  messageNamespaces: z.array(name).optional(),
  machine: z.literal(true).optional(),
  entrypoints,
  contributes: contributes.optional(),
});

type Source = z.output<typeof projectManifest>;
function check(m: Source, ctx: z.RefinementCtx) {
  const { hub, entrypoints: files, contributes: c = {} } = m;
  const reject = (message: string) => ctx.addIssue({ code: 'custom', message });
  for (const id of Object.keys(m.dependencies ?? {})) {
    if (id === m.id || hub?.requires?.includes(id) || hub?.uses?.includes(id)) reject('invalid plugin dependency: ' + id);
  }
  if (hub?.requires?.includes(m.id) || m.uiRequires?.includes(m.id)) reject('plugin cannot depend on itself');
  if (!files.hub && !files.extension && !files.ui) reject('missing plugin entry');
  if ((hub || c.routes || c.settings || c.wsEvents || c.capabilities || m.operation) && !files.hub) reject('missing hub entry');
  if (
    hub &&
    (hub.host !== 'extension' ||
      hub.owner ||
      (!m.api && (hub.stateWorker || hub.machineState)) ||
      hub.provides ||
      hub.uses ||
      hub.uiCapabilities)
  )
    reject('unsupported workspace host contribution');
  if (m.extension && !files.extension) reject('missing extension entry');
  if (
    !m.api &&
    (m.shortcuts ||
      m.panel ||
      (m.ui && m.ui !== 'startup') ||
      m.build ||
      m.uiRequires ||
      m.editorExtensions ||
      m.messageNamespaces ||
      m.machineOrder !== undefined)
  )
    reject('workbench API required');
  if (m.libraries && (!m.api || !files.ui)) reject('libraries require a workbench entry');
  if ((m.panel || m.shortcuts || m.ui) && !files.ui) reject('missing ui entry');
  if (m.machine && !files.machine) reject('missing machine entry');
  if (!!files.machine !== !!c.actions || (files.machine && !files.hub)) reject('machine actions require hub and machine entries');
  if (m.native?.targets.includes('machine') && !files.machine) reject('native machine target requires machine entry');
  if (m.native?.targets.includes('hub') && !files.hub) reject('native hub target requires hub entry');
  if (files.extension && !files.ui && !c.commands) reject('local extension requires commands or a ui entry');
  if (c.commands && !files.ui && !files.extension) reject('commands require a ui or extension entry');
  for (const ids of [c.commands?.map((command) => command.id), c.actions, c.capabilities])
    if (ids && new Set(ids).size !== ids.length) reject('duplicate contribution');
  for (const key of [
    ...(c.commands?.map((command) => command.id) ?? []),
    ...Object.keys(c.settings ?? {}),
    ...(c.capabilities ?? []),
    ...(c.wsEvents?.map((e) => e.type) ?? []),
  ])
    if (!key.startsWith(m.id + '.')) reject('contribution must start with ' + m.id + '.');
}

const nativePlatformSchema = z.enum(HUB_NATIVE_PLATFORMS);
const nativeArtifactEntry = z.strictObject({
  path: z.string().regex(/^native\/[a-z][a-z0-9]*-[a-z0-9-]+\.node$/),
  integrity: z.string().regex(/^[0-9a-f]{64}$/),
  size: z.int().positive().max(MAX_PLUGIN_NATIVE_BYTES),
});

const panelIconSchema = z.strictObject({
  name: z.string().min(1).max(128),
  size: z.int().positive().max(256),
  node: z.array(z.tuple([z.string().min(1).max(32), z.record(z.string().max(64), z.string().max(2048))])).max(64),
  aliases: z.array(z.string().max(128)).max(32).optional(),
});

export const sourceManifest = projectManifest.superRefine(check);
export const packageManifest = projectManifest
  .omit({ defaultInstall: true })
  .extend({
    format: z.literal(1),
    signingKey: z.string().length(60).optional(),
    imports: z.array(z.string().max(162)).max(512).optional(),
    manifestImports: z.array(z.string().max(162)).max(512).optional(),
    panelIcon: panelIconSchema.optional(),
    description: localized.optional(),
    panelLabel: localized.optional(),
    integrity: z.partialRecord(side, z.string().regex(/^[0-9a-f]{64}$/)),
    nativeArtifacts: z.partialRecord(nativePlatformSchema, nativeArtifactEntry).optional(),
  })
  .superRefine(check)
  .superRefine((m, ctx) => {
    if (m.imports && (!m.api || !m.entrypoints.ui || new Set(m.imports).size !== m.imports.length))
      ctx.addIssue({ code: 'custom', message: 'invalid workbench imports' });
    if (m.manifestImports) {
      const all = new Set(m.imports ?? []);
      if (
        !m.api ||
        !m.entrypoints.ui ||
        new Set(m.manifestImports).size !== m.manifestImports.length ||
        m.manifestImports.some((key) => !all.has(key))
      )
        ctx.addIssue({ code: 'custom', message: 'invalid workbench manifestImports' });
    }
    if ((m.panelIcon || m.panelLabel) && (!m.api || !m.panel))
      ctx.addIssue({ code: 'custom', message: 'panel metadata requires a workbench panel declaration' });
    for (const part of sides) {
      const entry = m.entrypoints[part];
      if (!!entry !== !!m.integrity[part] || (entry && entry !== modulePath(part)))
        ctx.addIssue({ code: 'custom', message: 'invalid compiled entry: ' + part });
    }
    if (m.nativeArtifacts) {
      if (!m.native) {
        ctx.addIssue({ code: 'custom', message: 'nativeArtifacts requires a native declaration' });
      } else {
        const allowed = new Set<string>(nativePlatformsFor(m.native.targets));
        const entries = Object.entries(m.nativeArtifacts);
        if (!entries.length) {
          ctx.addIssue({ code: 'custom', message: 'nativeArtifacts must not be empty' });
        }
        for (const [plat, info] of entries) {
          if (!info) continue;
          if (!allowed.has(plat)) {
            ctx.addIssue({ code: 'custom', message: 'unsupported native artifact platform: ' + plat });
          } else if (info.path !== pluginNativeZipPath(m.id, plat as (typeof HUB_NATIVE_PLATFORMS)[number])) {
            ctx.addIssue({ code: 'custom', message: 'invalid native artifact path: ' + info.path });
          }
        }
      }
    }
  });
export type PackageManifest = z.output<typeof packageManifest>;
export const compatible = (m: Pick<PackageManifest, 'engines'>) => semver.satisfies(HOST_API, m.engines.host);
export function requireCompatible(m: Pick<PackageManifest, 'engines'>) {
  if (!compatible(m)) throw Error('incompatible host API: expected ' + m.engines.host + ', installed ' + HOST_API);
}
