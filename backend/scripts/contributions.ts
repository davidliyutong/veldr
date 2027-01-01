// Inputs are repository files only. A descriptor supplies names, never
// import paths or code. Build the three hosts independently.
import { openSync, closeSync, readFileSync, readdirSync, realpathSync, writeFileSync, lstatSync, renameSync, unlinkSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join, resolve, posix, dirname } from 'node:path';
import { parseArgs } from 'node:util';
import {
  buildCatalog,
  hostExports,
  workspaceExports,
  hostImportAllowed,
  pluginUiTarget,
  rendererCatalogs,
  rendererEntries,
  sdkGroups,
  sdkModule,
} from '../../scripts/lib/workspace.mts';
import { manifestSource } from '../../scripts/lib/workbench-manifests.mts';
import { packageRuntime } from '../../scripts/client-boundaries.mts';
import { extractImports, literal, parseSource, propertyName, resolveTsSpecifier, type SourceNode } from './import-graph.ts';
import { translationDictionary } from './translation-dictionary.ts';
import { traverseFast } from '@babel/types';
import { format } from 'prettier';
import { z } from 'zod';
import { inUiOrder } from '../../packages/hub-contract/src/plugins.ts';
import { HOST_ENDPOINT_LIST } from '../../packages/desktop-contract/src/contract/endpoints.ts';
import { assembleSections, pluginShortcuts, validateShortcuts, type Shortcut } from '#kernel/config/keybindings/core.ts';
import { activationOrder } from '#kernel/plugins/manifest.ts';
import { pluginManifest } from '#shared/plugins/manifest.ts';
import { backendModules } from '#shared/plugins/workbench.ts';
import { packageHost, uiRequirements, validateDistribution } from '#shared/plugins/dependencies.ts';
import { projectManifest } from '#shared/plugins/package.ts';
import { REPO_ROOT } from '#shared/lib/repo.ts';

const sides = (entry: z.ZodString) => {
  const list = z
    .array(entry)
    .refine((ids) => new Set(ids).size === ids.length)
    .optional();
  return z.strictObject({ hub: list, machine: list }).optional();
};

const descriptor = pluginManifest.extend({
  ...projectManifest
    .pick({
      api: true,
      service: true,
      dependencies: true,
      defaultInstall: true,
      title: true,
      category: true,
      libraries: true,
      version: true,
      engines: true,
      entrypoints: true,
      contributes: true,
      panel: true,
      shortcutSection: true,
    })
    .partial().shape,
  shortcuts: projectManifest.shape.shortcuts.default([]),
  build: z.literal(true).optional(),
  windowEntry: z.literal(true).optional(),
  publicContract: z.literal(true).optional(),
  ui: z.enum(['startup', 'lazy', 'core', 'settings', 'resident']).optional(),
  desktop: z.literal(true).optional(),
  messageNamespaces: z
    .array(
      z
        .string()
        .max(64)
        .regex(/^[a-z][a-zA-Z0-9]*$/),
    )
    .default([]),
  providerOrder: z.int().nonnegative().optional(),
  commands: z
    .array(
      z
        .string()
        .regex(/^[a-z][a-zA-Z0-9]*$/)
        .refine((k) => !Object.hasOwn(Object.prototype, k)),
    )
    .max(64)
    .default([]),
  editorExtensions: z.array(z.string().regex(/^[a-z0-9]+$/)).optional(),
  machine: z.union([z.boolean(), z.enum(['options', 'lazy'])]).optional(),
  machineOrder: z.int().nonnegative().optional(),
  machineService: z
    .strictObject({
      socket: z.string().regex(/^[a-z][a-z0-9-]{0,5}\.sock$/),
      connect: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]*$/),
    })
    .optional(),
  machineLinks: z
    .array(z.string().regex(/^[a-z][a-z0-9-]{0,31}$/))
    .max(8)
    .optional(),
  machineSockets: z
    .array(z.string().regex(/^[a-z][a-z0-9-]{0,5}\.sock$/))
    .max(8)
    .optional(),
  exports: sides(z.string().regex(/^(?:protocol|hub\/contract|shared\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+)\.ts$/)),
  contracts: sides(z.string()),
  uiRequires: projectManifest.shape.uiRequires.default([]),
});
type Builtin = z.output<typeof descriptor>;

const RESERVED_NATIVE_IDS = new Set(['native', 'vt', 'termcore', 'gpupick']);

export function ordered(inputs: unknown[], side?: 'hub' | 'machine'): Builtin[] {
  const rank = (e: Builtin) => (side === 'machine' ? (e.machineOrder ?? e.order) : e.order);
  const entries = inputs.map((v) => descriptor.parse(v)).sort((a, b) => rank(a) - rank(b) || (a.id < b.id ? -1 : 1));
  const byId = new Map(entries.map((e) => [e.id, e]));
  if (byId.size !== entries.length) throw new Error('duplicate builtin id');
  activationOrder(entries.map((m) => (m.api && !m.service ? { ...m, hub: packageHost(m, !!m.entrypoints?.hub) } : m)));
  validateDistribution(entries);
  const namespaces = new Set(byId.keys());
  const commandLinks = new Set<string>();
  const localSockets = new Set(['hc.sock', 'node.sock', 'env.sock', 'open.sock']);
  for (const e of entries) {
    if (e.api && !!e.desktop !== !!e.entrypoints?.desktop) throw Error('desktop entry mismatch: ' + e.id);
    if (!!e.api !== !!(e.version && e.engines && e.entrypoints)) throw Error('incomplete package description: ' + e.id);
    for (const target of ['hub', 'machine'] as const) {
      for (const id of e.contracts?.[target] ?? []) {
        if (id === e.id || !byId.get(id)?.exports?.[target]?.length) throw Error('missing ' + target + ' contract: ' + e.id + ' -> ' + id);
      }
    }
    if (e.exports?.machine?.includes('hub/contract.ts')) throw Error('machine cannot export hub contract: ' + e.id);
    if (e.hub?.stateWorker && (!e.operation || e.id === 'maintenance')) throw Error('invalid hub state worker: ' + e.id);
    if (e.build && !e.ui) throw Error('build contribution requires a desktop plugin: ' + e.id);
    if (e.windowEntry && e.ui !== 'startup') throw Error('window entry requires startup UI: ' + e.id);
    if (e.publicContract && e.ui !== 'core') throw Error('public contract requires core UI: ' + e.id);
    for (const alias of e.messageNamespaces) {
      if (!e.ui || namespaces.has(alias)) throw Error('invalid or duplicate message namespace: ' + alias);
      namespaces.add(alias);
    }
    const { id } = e;
    if (e.machineService) {
      const { socket } = e.machineService;
      if (e.machine !== true || (e.api && !e.service) || e.machineSockets?.length || localSockets.has(socket))
        throw Error('invalid service: ' + id);
      localSockets.add(socket);
    }
    for (const name of e.machineLinks ?? []) {
      if (e.machine !== true || (e.api && !e.service) || commandLinks.has(name))
        throw Error('invalid command link for ' + id + ': ' + name);
      commandLinks.add(name);
    }
    for (const name of e.machineSockets ?? []) {
      if (e.machine !== true || (e.api && !e.service) || localSockets.has(name)) throw Error('invalid socket for ' + id + ': ' + name);
      localSockets.add(name);
    }
    if (!!e.hub !== !!e.operation || (e.machineOrder !== undefined && !e.machine)) throw Error('missing host declaration: ' + id);
    if (e.shortcutSection && !e.shortcuts.some((shortcut) => shortcut.section === e.shortcutSection?.id))
      throw Error('unused keyboard section: ' + id);
    if (e.shortcuts.length && e.ui !== 'core' && e.ui !== 'startup' && e.ui !== 'lazy')
      throw Error('shortcuts require a desktop plugin: ' + id);
    if (e.ui === 'core' && !e.hub) throw Error('core UI requires a hub plugin: ' + id);
    if ((e.ui === 'settings' || e.ui === 'resident') && e.operation) throw Error('renderer-only UI cannot declare a Hub operation: ' + id);
    if (e.providerOrder !== undefined && (!e.ui || isResident(e))) throw Error('provider panels require a desktop plugin: ' + id);
    if (e.ui && (e.panel || e.commands.length || e.editorExtensions)) throw Error('mixed UI declarations: ' + id);
    if ((!e.ui && !e.panel && !e.operation && !e.commands.length && !e.desktop) || (e.machine && !e.operation))
      throw new Error('missing contribution or operation: ' + id);
    if (new Set(e.commands).size !== e.commands.length) throw Error('duplicate command contribution: ' + id);
    if (e.editorExtensions?.length && !e.panel) throw Error('editor extensions require a panel: ' + id);
    if (e.native) {
      if (!e.api) throw Error('native addon requires a packaged api plugin: ' + id);
      if (RESERVED_NATIVE_IDS.has(id)) throw Error('reserved native helper id: ' + id);
      if (e.native.targets.includes('machine') && !e.machine) throw Error('native machine target requires machine contribution: ' + id);
      if (e.native.targets.includes('hub') && !e.hub) throw Error('native hub target requires hub contribution: ' + id);
    }
  }
  const primary = (e: Builtin) =>
    side === 'hub' ? e.operation : side === 'machine' ? e.machine : e.ui || e.panel || e.commands.length || e.desktop;
  const result = [...entries.filter(primary), ...entries.filter((e) => !primary(e))];
  return side ? result : inUiOrder(result, (e) => (e.api ? { uiRequires: uiRequirements(e) } : e));
}

const key = z.string().min(1);
const keys = z.array(key).optional();
const languages = z.array(
  z.strictObject({
    id: key,
    names: keys,
    prefixes: keys,
    extensions: keys,
    interpreters: keys,
    line: key.optional(),
    block: z.tuple([key, key]).optional(),
  }),
);
export function validateLanguages(input: unknown) {
  const rows = languages.parse(input);
  for (const field of ['id', 'names', 'prefixes', 'extensions', 'interpreters'] as const) {
    const seen = new Set<string>();
    for (const row of rows)
      for (const value of field === 'id' ? [row.id] : (row[field] ?? [])) {
        if (seen.has(value) || value !== value.toLowerCase()) throw new Error('ambiguous ' + field + ': ' + value);
        seen.add(value);
      }
  }
}

function read(root: string, path: string) {
  const file = resolve(root, path);
  if (realpathSync(file) !== file || !lstatSync(file).isFile()) throw new Error('linked input: ' + path);
  return readFileSync(file, 'utf8');
}

// Check the actual exported keys before assembling the renderer. A package
// cannot silently shadow a different package through object spread order.
function translationKeys(root: string, id: string, owners: Map<string, string>) {
  const dir = 'plugins/' + id + '/ui/i18n/';
  const en = dictionary(root, dir + 'en.ts', 'en');
  const zh = dictionary(root, dir + 'zh-CN.ts', 'zhCN');
  if (!en.size || en.size !== zh.size) throw Error('missing translation: ' + id);
  for (const [key, params] of en) {
    if (!zh.has(key)) throw Error('missing translation: ' + key);
    if (zh.get(key) !== params) throw Error('translation placeholders differ: ' + key);
    const previous = owners.get(key);
    if (previous) throw Error('duplicate message: ' + key + ' in ' + previous + ' and ' + id);
    owners.set(key, id);
  }
  return [...en.keys()].sort();
}

function validateMessageNames(entry: Builtin, keys: readonly string[]) {
  const { id, messageNamespaces, shortcuts, shortcutSection } = entry;
  const explicit = new Set([
    'command.view.panel.' + id,
    'settings.plugins.' + id + '.enabled',
    'settings.plugins.' + id + '.enabled.desc',
    ...shortcuts.map((s) => 'command.' + s.id),
  ]);
  if (shortcutSection) explicit.add('command.section.' + shortcutSection.id);
  const names = [id, ...messageNamespaces];
  for (const key of keys) {
    if (explicit.has(key) || key.startsWith('plugins.' + id + '.')) continue;
    if (
      names.some(
        (name) =>
          key.startsWith(name + '.') ||
          key.startsWith('settings.' + name + '.') ||
          key.startsWith('settings.purpose.' + name + '.') ||
          key === 'settings.section.' + name ||
          key.startsWith('command.' + name + '.') ||
          (key.startsWith('settings.group.' + name) && /^[A-Z]/.test(key.slice('settings.group.'.length + name.length))),
      )
    )
      continue;
    throw Error('foreign message: ' + key + ' in ' + id);
  }
}

function dictionary(root: string, filepath: string, name: string) {
  return translationDictionary(read(root, filepath), filepath, name);
}

function validateContract(root: string, path: string) {
  // Only this package's dependency-free contract can cross into the renderer.
  const file = parseSource(read(root, path), path);
  if (file.errors?.length) throw file.errors[0];
  traverseFast(file, (node) => {
    if (
      node.type.startsWith('Import') ||
      node.type.startsWith('TSImport') ||
      node.type === 'TSExternalModuleReference' ||
      ((node.type === 'ExportNamedDeclaration' || node.type === 'ExportAllDeclaration') && node.source) ||
      (node.type === 'Identifier' && node.name === 'require')
    )
      throw Error('plugin contract must have zero imports: ' + path);
  });
}

const coreDesktopChannels = new Set<string>(HOST_ENDPOINT_LIST.map((ep) => ep.channel));
const coreDesktopNames = new Set<string>(HOST_ENDPOINT_LIST.map((ep) => ep.name));

function unwrapTs(node: SourceNode | null | undefined): SourceNode | undefined {
  let cur = node ?? undefined;
  while (
    cur &&
    (cur.type === 'TSAsExpression' ||
      cur.type === 'TSSatisfiesExpression' ||
      cur.type === 'TSTypeAssertion' ||
      cur.type === 'ParenthesizedExpression')
  ) {
    cur = cur.expression;
  }
  return cur;
}

// Desktop plugin contracts are loaded by the main process, sandboxed preload,
// and renderer. Restrict them to sandbox-safe @workspace/desktop-contract
// imports and verify channel/name ownership statically.
function validateDesktopContract(root: string, id: string, path: string, seenChannels: Set<string>, seenNames: Set<string>) {
  const file = parseSource(read(root, path), path);
  if (file.errors?.length) throw file.errors[0];
  traverseFast(file, (node) => {
    if (
      node.type === 'ImportExpression' ||
      node.type === 'TSImportType' ||
      node.type === 'TSExternalModuleReference' ||
      ((node.type === 'ExportNamedDeclaration' || node.type === 'ExportAllDeclaration') && node.source) ||
      (node.type === 'Identifier' && node.name === 'require')
    )
      throw Error('desktop plugin contract forbids dynamic imports or re-exports: ' + path);
    if (node.type === 'ImportDeclaration') {
      const spec = node.source.value;
      if (
        !node.specifiers.length ||
        (spec !== '@workspace/desktop-contract' && !spec.startsWith('@workspace/desktop-contract/')) ||
        spec.split('/').includes('..')
      )
        throw Error('invalid desktop plugin contract import: ' + path + ' -> ' + spec);
    }
  });
  let tableExpr: SourceNode | undefined;
  for (const stmt of file.program.body) {
    if (stmt.type !== 'ExportNamedDeclaration' || stmt.declaration?.type !== 'VariableDeclaration') continue;
    for (const decl of stmt.declaration.declarations) {
      if (decl.id.type === 'Identifier' && decl.id.name === 'desktopEndpoints') tableExpr = unwrapTs(decl.init);
    }
  }
  if (!tableExpr || tableExpr.type !== 'ObjectExpression')
    throw Error('invalid desktop plugin contract: expected exported desktopEndpoints object in ' + path);
  const keys = new Set<string>();
  const prefix = `desktop:plugin:${id}:`;
  for (const prop of tableExpr.properties) {
    if (prop.type !== 'ObjectProperty' || prop.computed)
      throw Error('invalid desktop plugin contract entry (no spread or computed keys): ' + path);
    const key = propertyName(prop.key);
    if (!key || !/^[a-z][A-Za-z0-9_-]*$/.test(key) || Object.hasOwn(Object.prototype, key))
      throw Error('invalid desktop plugin endpoint key: ' + String(key) + ' in ' + path);
    if (keys.has(key)) throw Error('duplicate desktop plugin endpoint key: ' + key + ' in ' + path);
    keys.add(key);
    const spec = unwrapTs(prop.value);
    if (!spec || spec.type !== 'ObjectExpression') throw Error('invalid desktop plugin endpoint spec: ' + key + ' in ' + path);
    const fields = new Map<string, SourceNode>();
    for (const item of spec.properties) {
      if (item.type === 'ObjectProperty' && !item.computed) {
        const field = propertyName(item.key);
        if (field) fields.set(field, item.value);
      }
    }
    const name = literal(fields.get('name'));
    const channel = literal(fields.get('channel'));
    const kind = literal(fields.get('kind'));
    if (!name || !channel || !kind) throw Error('desktop plugin endpoint requires literal name, channel and kind: ' + key + ' in ' + path);
    if (coreDesktopNames.has(name)) throw Error('desktop plugin endpoint name collides with core: ' + name);
    if (name !== `${id}.${key}`) throw Error(`desktop plugin endpoint name must be '${id}.${key}' (got '${name}') in ${path}`);
    if (seenNames.has(name)) throw Error('duplicate desktop plugin endpoint name: ' + name);
    seenNames.add(name);
    if (coreDesktopChannels.has(channel)) throw Error('desktop plugin channel collides with core: ' + channel);
    if (!channel.startsWith(prefix) || !/^[a-z][A-Za-z0-9_-]*$/.test(channel.slice(prefix.length)))
      throw Error(`desktop plugin channel outside namespace '${prefix}*': ${channel}`);
    if (seenChannels.has(channel)) throw Error('duplicate desktop plugin channel: ' + channel);
    seenChannels.add(channel);
    if (kind !== 'call' && kind !== 'send') throw Error('invalid desktop plugin endpoint kind: ' + kind + ' in ' + path);
    if (kind === 'call' && !fields.has('result')) throw Error('desktop plugin call endpoint requires result schema: ' + name);
  }
}

// Apply the same ownership boundary to helpers below a package entry.
function validateUiImports(
  root: string,
  id: string,
  dir: string,
  dependencies: ReadonlySet<string>,
  host: ReadonlyMap<string, string>,
  hasDesktop: boolean,
) {
  for (const file of readdirSync(join(root, dir), { withFileTypes: true })) {
    const entry = dir + '/' + file.name;
    if (file.isSymbolicLink()) throw Error('linked input: ' + entry);
    if (file.isDirectory()) {
      if (file.name === '__tests__') continue;
      validateUiImports(root, id, entry, dependencies, host, hasDesktop);
      continue;
    }
    if (!/\.tsx?$/.test(entry)) continue;
    for (const { specifier } of extractImports(parseSource(read(root, entry), entry))) {
      const entryPoint = host.get(specifier);
      if (entryPoint) {
        if (!hostImportAllowed(id, specifier)) throw Error('invalid plugin import: ' + entry + ' -> ' + specifier);
        read(root, entryPoint);
        continue;
      }
      const pkg = specifier
        .split('/')
        .slice(0, specifier.startsWith('@') ? 2 : 1)
        .join('/');
      if (dependencies.has(pkg) && !specifier.split('/').includes('..')) continue;
      const path = posix.join(dir, specifier);
      if (specifier.startsWith('.') && !specifier.includes('\\')) {
        const target = pluginUiTarget(id, path);
        if (target === 'ui') continue;
        if (target === 'contract') {
          validateContract(root, path);
          continue;
        }
        if (target === 'desktopContract' && hasDesktop) {
          read(root, path.endsWith('.ts') ? path : path + '.ts');
          continue;
        }
      }
      throw Error('invalid plugin import: ' + entry + ' -> ' + specifier);
    }
  }
}

// The extension entry and all its helpers also run in a browser worker.
// Native shell dependencies belong exclusively to the desktop side.
function validateLocalImports(
  root: string,
  id: string,
  side: 'desktop' | 'extension',
  dependencies: ReadonlySet<string>,
  dir = 'plugins/' + id + '/' + side,
) {
  for (const file of readdirSync(join(root, dir), { withFileTypes: true })) {
    const entry = dir + '/' + file.name;
    if (file.isSymbolicLink()) throw Error('linked input: ' + entry);
    if (file.isDirectory()) {
      if (file.name === '__tests__') continue;
      validateLocalImports(root, id, side, dependencies, entry);
      continue;
    }
    if (!/\.tsx?$/.test(entry)) continue;
    for (const { specifier } of extractImports(parseSource(read(root, entry), entry))) {
      if (side === 'extension' && specifier === '@workspace/services/rpc') continue;
      if (side === 'desktop' && (specifier === 'electron' || specifier.startsWith('node:'))) continue;
      const pkg = specifier
        .split('/')
        .slice(0, specifier.startsWith('@') ? 2 : 1)
        .join('/');
      if (side === 'desktop' && dependencies.has(pkg) && !specifier.split('/').includes('..')) continue;
      const path = posix.join(dir, specifier);
      if (specifier.startsWith('.') && !specifier.includes('\\')) {
        if (path.startsWith('plugins/' + id + '/' + side + '/')) continue;
        if (
          side === 'desktop' &&
          (path === 'desktop/src/pluginHost' || path === 'desktop/src/pluginHost.ts' || path.startsWith('backend/shared/'))
        )
          continue;
        if (path === 'plugins/' + id + '/shared/contract.ts') {
          validateContract(root, path);
          continue;
        }
      }
      throw Error('invalid ' + side + ' plugin import: ' + entry + ' -> ' + specifier);
    }
  }
}

// Reject stray feature implementations, even unreferenced sources.
function checkFeatureLocations(root: string) {
  function walk(dir: string, web: boolean) {
    for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
      const path = dir + '/' + entry.name;
      if (entry.isSymbolicLink()) throw Error('linked input: ' + path);
      if (web && dir === 'renderer/src/plugin-host' && (!entry.isDirectory() || entry.name === 'platform')) continue;
      if (entry.isDirectory()) {
        walk(path, web);
      } else if (/\.(?:[cm]?[jt]sx?|css)$/i.test(path)) {
        throw Error('plugin implementation belongs under plugins/: ' + path);
      }
    }
  }
  walk('renderer/src/plugin-host', true);
  if (lstatSync(join(root, 'backend/features'), { throwIfNoEntry: false })) walk('backend/features', false);
}

export const distributionPath = 'spec/plugin-distribution.json';

export function distribution(root: string) {
  const ids = z.array(pluginManifest.shape.id);
  const selection = z.strictObject({ linked: ids, bundled: ids }).parse(JSON.parse(read(root, distributionPath)));
  const all = [...selection.linked, ...selection.bundled];
  if (new Set(all).size !== all.length) throw Error('duplicate plugin in distribution');
  return selection;
}

export function manifests(root: string) {
  const { linked, bundled } = distribution(root);
  const expected = new Set([...linked, ...bundled]);
  const entries = readdirSync(join(root, 'plugins'), { withFileTypes: true })
    .filter((e) => e.isDirectory() || e.isSymbolicLink())
    .map(({ name: id }) => {
      const item = descriptor.parse(JSON.parse(read(root, 'plugins/' + id + '/manifest.json')));
      if (item.id !== id) throw new Error('directory and id differ: ' + id);
      if (item.defaultInstall !== undefined) throw Error('select preinstalled plugins in ' + distributionPath);
      if (item.api && linked.includes(id)) throw Error('linked plugin cannot be a ZIP: ' + id);
      if (!item.api && bundled.includes(id)) throw Error('bundled plugin must be a ZIP: ' + id);
      if (!item.api && !linked.includes(id)) throw Error('missing linked plugin in distribution: ' + id);
      expected.delete(id);
      return bundled.includes(id) ? { ...item, defaultInstall: true } : item;
    });
  if (expected.size) throw Error('unknown plugin in distribution: ' + [...expected].join(', '));
  return ordered(entries);
}

export function discover(root: string) {
  return discoverProject(root).entries;
}

function discoverProject(root: string) {
  checkFeatureLocations(root);
  const entries = manifests(root);
  const dependencies = new Set<string>(
    lstatSync(join(root, 'renderer/package.json'), { throwIfNoEntry: false })
      ? Object.keys(JSON.parse(read(root, 'renderer/package.json')).dependencies ?? {})
      : [],
  );
  const vendorDir = 'renderer/src/lib/vendor';
  const vendors = lstatSync(join(root, vendorDir), { throwIfNoEntry: false })
    ? readdirSync(join(root, vendorDir), { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map(({ name }) =>
          z
            .string()
            .regex(/^[a-z][a-z0-9]*$/)
            .parse(name),
        )
        .sort()
    : [];
  const libraries = vendors
    .flatMap((name) => projectManifest.shape.libraries.unwrap().parse(JSON.parse(read(root, vendorDir + '/' + name + '/imports.json'))))
    .sort();
  for (const key of libraries) {
    const parent = key
      .split('/')
      .slice(0, key.startsWith('@') ? 2 : 1)
      .join('/');
    if (!dependencies.has(parent)) throw Error('unknown workbench dependency: ' + key);
  }
  const desktopPkg = lstatSync(join(root, 'desktop/package.json'), { throwIfNoEntry: false })
    ? JSON.parse(read(root, 'desktop/package.json'))
    : undefined;
  const desktopDependencies = new Set<string>(desktopPkg ? Object.keys({ ...desktopPkg.dependencies, ...desktopPkg.devDependencies }) : []);
  const host = hostExports(root);
  const legacy = new Set<string>();
  const hubIds = new Set<string>();
  const machineIds = new Set<string>();
  const desktopIds = new Set<string>();
  for (const entry of ['renderer/src/app/plugins.ts', 'backend/hosts/common/compose.ts', 'backend/hosts/machine/features.ts']) {
    for (const ref of extractImports(parseSource(read(root, entry), entry))) {
      if (ref.typeOnly) continue;
      const path = posix.join(posix.dirname(entry), ref.specifier);
      const pkg = /^plugins\/([a-z][a-z0-9]*)\/(hub|machine|ui)(?:\/(?:index|manifest|entry)(?:\.tsx?)?)?$/.exec(path);
      if (pkg) (pkg[2] === 'ui' ? legacy : pkg[2] === 'hub' ? hubIds : machineIds).add(pkg[1]);
    }
  }
  for (const entry of ['desktop/src/main.ts', 'desktop/src/main/ipc.ts']) {
    if (!lstatSync(join(root, entry), { throwIfNoEntry: false })) continue;
    for (const ref of extractImports(parseSource(read(root, entry), entry))) {
      if (ref.typeOnly) continue;
      const path = posix.join(posix.dirname(entry), ref.specifier);
      const pkg = /^plugins\/([a-z][a-z0-9]*)\/desktop(?:\/index(?:\.ts)?)?$/.exec(path);
      if (pkg) desktopIds.add(pkg[1]);
    }
  }
  let shellLabels: Set<string> | undefined;
  const owners = new Map<string, string>();
  const seenDesktopChannels = new Set<string>();
  const seenDesktopNames = new Set<string>();
  for (const contribution of entries) {
    const {
      id,
      ui,
      desktop: hasDesktop,
      panel,
      operation,
      hub,
      machine,
      commands,
      providerOrder,
      shortcuts,
      shortcutSection,
    } = contribution;
    for (const key of contribution.libraries ?? []) {
      if (!contribution.api || !ui || !libraries.includes(key)) throw Error('unknown workbench library: ' + key);
    }
    if (legacy.has(id) || (operation && hubIds.has(id)) || (machine && machineIds.has(id)) || (hasDesktop && desktopIds.has(id)))
      throw new Error('already registered: ' + id);
    const local = 'plugins/' + id + '/extension/';
    if (contribution.extension) {
      if (!ui && !panel) throw Error('local extension needs a workbench entry: ' + id);
      validateContract(root, 'plugins/' + id + '/shared/contract.ts');
      read(root, local + 'index.ts');
      validateLocalImports(root, id, 'extension', desktopDependencies);
    } else if (lstatSync(join(root, local), { throwIfNoEntry: false })) throw Error('undeclared local extension: ' + id);
    const desktopDir = 'plugins/' + id + '/desktop/';
    if (hasDesktop) {
      read(root, desktopDir + 'index.ts');
      validateLocalImports(root, id, 'desktop', desktopDependencies);
      const desktopContract = desktopDir + 'contract.ts';
      if (lstatSync(join(root, desktopContract), { throwIfNoEntry: false })) {
        validateDesktopContract(root, id, desktopContract, seenDesktopChannels, seenDesktopNames);
      }
    } else if (lstatSync(join(root, desktopDir), { throwIfNoEntry: false })) throw Error('undeclared desktop contribution: ' + id);
    const base = 'plugins/' + id + '/ui/';
    if (ui || panel || commands.length) validateUiImports(root, id, base.slice(0, -1), dependencies, host, !!hasDesktop);
    else if (lstatSync(join(root, base), { throwIfNoEntry: false })) throw Error('undeclared UI contribution: ' + id);
    const build = 'plugins/' + id + '/build.ts';
    if (contribution.build) {
      for (const ref of extractImports(read(root, build))) {
        if (ref.typeOnly && ref.specifier === '../../renderer/build') continue;
        // The build runs in Node before a window exists. Only import leaf
        // data and transforms, never the UI entry or its dependency tree.
        const helper = posix.join('plugins', id, ref.specifier);
        if (
          ref.specifier.startsWith('./ui/') &&
          ref.specifier.endsWith('.ts') &&
          pluginUiTarget(id, helper) === 'ui' &&
          !extractImports(read(root, helper)).length
        )
          continue;
        throw Error('invalid build import: ' + build + ' -> ' + ref.specifier);
      }
    } else if (lstatSync(join(root, build), { throwIfNoEntry: false })) throw Error('undeclared build contribution: ' + id);
    const panels = base + 'providerPanels.ts';
    if (providerOrder !== undefined) read(root, panels);
    else if (lstatSync(join(root, panels), { throwIfNoEntry: false })) throw Error('undeclared provider panels: ' + id);
    if (ui) {
      const entry = 'plugins/' + id + '/ui/' + (ui === 'lazy' ? 'manifest.ts' : 'index.ts');
      read(root, entry);
      if (ui === 'core' && shortcuts.length) read(root, base + 'commands.ts');
      if (contribution.windowEntry) read(root, base + 'window.ts');
      if (contribution.publicContract) validateContract(root, 'plugins/' + id + '/shared/contract.ts');

      const labels = translationKeys(root, id, owners);
      validateMessageNames(contribution, labels);
      if (shortcutSection && !labels.includes('command.section.' + shortcutSection.id)) throw Error('missing section translation: ' + id);
      for (const shortcut of shortcuts) {
        const label = 'command.' + shortcut.id;
        if (labels.includes(label)) continue;
        // Native menu titles must remain available to the shell on its own.
        if (!shellLabels) {
          const en = [...dictionary(root, 'packages/desktop-contract/src/shell.en.ts', 'shellEn').keys()];
          const zh = dictionary(root, 'packages/desktop-contract/src/shell.zh-CN.ts', 'shellZhCN');
          shellLabels = new Set(en.filter((key) => zh.has(key)));
        }
        if (!shellLabels.has(label)) throw Error('missing translation: ' + label);
      }
    }
    if (operation) {
      read(root, 'plugins/' + id + '/hub/index.ts');
      read(root, 'plugins/' + id + '/hub/declarations.ts');
    }
    const storage = 'plugins/' + id + '/hub/machines.ts';
    if (hub?.machineState) read(root, storage);
    else if (lstatSync(join(root, storage), { throwIfNoEntry: false })) throw Error('undeclared persistent machine state: ' + id);
    const worker = 'plugins/' + id + '/hub/state-worker.ts';
    if (contribution.hub?.stateWorker) read(root, worker);
    else if (lstatSync(join(root, worker), { throwIfNoEntry: false })) throw Error('undeclared hub state worker: ' + id);
    if (machine) read(root, 'plugins/' + id + '/machine/index.ts');
    const machineWorker = 'plugins/' + id + '/machine/state-worker.ts';
    if (lstatSync(join(root, machineWorker), { throwIfNoEntry: false })) {
      if (!machine || !contribution.service) throw Error('machine state worker requires a packaged service: ' + id);
      read(root, machineWorker);
    }
    if (contribution.native) {
      const nativeBase = 'plugins/' + id + '/' + contribution.native.rust;
      read(root, nativeBase + '/Cargo.toml');
      read(root, nativeBase + '/Cargo.lock');
    } else if (lstatSync(join(root, 'plugins', id, 'native', 'Cargo.toml'), { throwIfNoEntry: false })) {
      throw Error('undeclared native contribution: ' + id);
    }
    if (panel || commands.length) {
      if (panel) read(root, base + 'index.tsx');
      if (commands.length) read(root, base + 'commands.ts');
      const labels = translationKeys(root, id, owners);
      const required = [id + '.title', id + '.description', ...commands.map((name) => 'command.' + id + '.' + name)];
      if (panel) required.push('command.view.panel.' + id);
      if (operation) required.push('settings.plugins.' + id + '.enabled', 'settings.plugins.' + id + '.enabled.desc');
      if (required.some((k) => !labels.includes(k))) throw new Error('missing translation: ' + id);
      for (const k of labels) if (!k.startsWith(id + '.') && !required.includes(k)) throw new Error('foreign message: ' + k);
    }
  }
  return { entries, dependencies, vendors, libraries };
}

// A template command has no default key and joins its peers in catalog
// order. Existing plugin commands can occupy their historical positions.
export function commandContributions(entries: readonly Builtin[]): Shortcut[] {
  const sections = assembleSections(entries.flatMap((e) => e.shortcutSection ?? []));
  const result = entries.flatMap(({ id, shortcuts, panel, commands, shortcutSection }) =>
    pluginShortcuts(id, shortcuts, [...(panel ? ['view.panel.' + id] : []), ...commands.map((name) => id + '.' + name)], shortcutSection),
  );
  validateShortcuts(result, sections);
  return result;
}

function isResident(entry: Builtin) {
  return entry.ui === 'core' || entry.ui === 'settings' || entry.ui === 'resident';
}

// Follow the window without the SDK itself. Read this generation's bindings
// so removing a plugin cannot leave its imports in the next startup graph.
function windowModules(root: string, outputs: Record<string, string>, workspace: ReadonlyMap<string, string>) {
  const files = new Set(['renderer/src/app/main.tsx']);
  const generated = new Set(Object.keys(outputs));
  const ts = new Bun.Transpiler({ loader: 'ts' });
  const tsx = new Bun.Transpiler({ loader: 'tsx' });
  for (const file of files) {
    if (file.startsWith('renderer/src/app/workbenchSdk.') || !/\.tsx?$/.test(file)) continue;
    // Vite uses the asynchronous dictionaries for window clients.
    if (file === 'renderer/src/i18n/index.ts') {
      files.add('renderer/src/i18n/renderer.ts');
      continue;
    }
    if (file === workspace.get('@workspace/ui/kit')) {
      files.add(workspace.get('@workspace/ui/kit.renderer')!);
      continue;
    }
    const parser = file.endsWith('x') ? tsx : ts;
    for (const { path, kind } of parser.scanImports(outputs[file] ?? read(root, file))) {
      if (kind !== 'import-statement') continue;
      const target = workspace.get(path) ?? resolveTsSpecifier(file, path, generated, undefined, root);
      if (target) files.add(target);
    }
  }
  return files;
}

function sdkDomain(key: string) {
  // A chart or a translated error must not bring in every locale.
  for (const { locale, name } of rendererCatalogs) {
    if (key.endsWith('.' + locale) || key.endsWith('/' + locale)) return name;
  }
  if (key.startsWith('@host/')) return 'host';
  if (key.startsWith('@workspace/ui/')) return 'ui';
  if (/^@workspace\/(session-|conversation\/|terminal\/)/.test(key)) return 'session';
  return 'shared';
}

// Namespace re-exports keep the original module identity, including for
// packages which were not installed when this renderer was built.
function workbenchSdk(root: string, outputs: Record<string, string>, workspace: ReadonlyMap<string, string>, deps: ReadonlySet<string>) {
  const resident = windowModules(root, outputs, workspace);
  const groups = new Map(sdkGroups.map((group) => [group, [] as string[]]));
  const loaders: string[] = [];
  for (const key of [...deps].sort()) {
    const file = workspace.get(key);
    const specifier = file && key.startsWith('@host/') ? posix.relative('renderer/src/app', file).replace(/\.tsx?$/, '') : key;
    const group = !file || resident.has(file) ? 'core' : sdkDomain(key);
    // React's type declarations use export =, requiring a namespace import.
    groups
      .get(group)!
      .push(
        key === 'react'
          ? "import * as react from 'react'; export {react};"
          : 'export * as ' + JSON.stringify(key) + ' from ' + JSON.stringify(specifier) + ';',
      );
    if (group !== 'core') loaders.push('[' + JSON.stringify(key) + ',' + group + '],');
  }
  const imports: string[] = [];
  for (const [group, lines] of groups) {
    const file = sdkModule(group);
    outputs['renderer/src/app/' + file + '.ts'] = lines.join('\n') || 'export {};';
    if (group !== 'core' && lines.length) imports.push('const ' + group + '=()=>import("./' + file + '");');
  }
  outputs['renderer/src/app/workbenchSdk.gen.ts'] = [
    "export * as workbenchCore from './" + sdkModule('core') + "';",
    ...imports,
    'export type LoadGroup = () => Promise<Readonly<Record<string, unknown>>>;',
    'export const workbenchGroups: ReadonlyMap<string,LoadGroup>=new Map<string,LoadGroup>([',
    ...loaders,
    ']);',
  ].join('\n');
}

export async function generate(root: string, check: boolean) {
  root = realpathSync(root);
  const { entries, dependencies, vendors, libraries } = discoverProject(root);
  const desktop = entries.filter((e) => e.ui || e.panel || e.commands.length);
  const ui = desktop.filter((e) => !isResident(e));
  const local = entries.flatMap(({ id, hub, ui }) =>
    Object.keys(hub?.uiCapabilities ?? {}).map((key) => {
      if (ui !== 'lazy' || entries.some((entry) => entry.id === key)) throw Error('invalid UI capability: ' + key);
      return [key, id] as const;
    }),
  );
  if (new Set(local.map(([key]) => key)).size !== local.length) throw Error('duplicate UI capability');
  const providers = ui
    .filter((e) => e.providerOrder !== undefined)
    .sort((a, b) => a.providerOrder! - b.providerOrder! || (a.id < b.id ? -1 : 1));
  const simple = ui.filter((e) => !e.ui);
  const outputs: Record<string, string> = {};
  for (const { id } of entries) {
    const path = 'plugins/' + id + '/manifest';
    outputs[path + '.gen.ts'] = manifestSource(read(root, path + '.json'));
  }
  const builds = [
    ...desktop.filter((e) => e.build).map(({ id }) => ({ id, path: '../plugins/' + id + '/build.ts' })),
    ...vendors.map((key) => ({ id: 'vendor_' + key, path: './build/' + key + '.ts' })),
  ];
  outputs[buildCatalog] = [
    "import type { BuildContribution } from './build';",
    ...builds.map(({ id, path }) => 'import build_' + id + " from '" + path + "';"),
    'export const builds: readonly (BuildContribution & { id: string })[] = [' +
      builds.map(({ id }) => '{...build_' + id + ",id:'" + id + "'}").join(',') +
      '];',
  ].join('\n');
  // A pure contract has no UI or activation edge. Namespace each one
  // by its package so independent contributors cannot shadow each other.
  outputs['renderer/src/core/hubPlugins.gen.ts'] =
    'export const hubPlugins: ReadonlySet<string> = new Set(' +
    JSON.stringify(entries.filter((e) => e.hub && e.hub.owner !== 'ui').map((e) => e.id)) +
    ');\n' +
    'export const localParts: ReadonlyMap<string,string> = new Map(' +
    JSON.stringify(local) +
    ');';
  outputs['renderer/src/core/builtinContracts.ts'] =
    desktop
      .filter((e) => e.publicContract)
      .map(({ id }) => `export * as ${id} from '../../../plugins/${id}/shared/contract';`)
      .join('\n') || 'export {};';
  const hubs = ordered(entries, 'hub').filter((e) => e.hub);
  for (const side of ['hub', 'machine'] as const) {
    const modules = backendModules[side];
    const dir = side === 'hub' ? 'common' : 'machine';
    outputs['backend/hosts/' + dir + '/workbench-sdk.ts'] = [
      ...modules.map((name, i) => 'import * as module' + i + " from '../../" + name + ".ts';"),
      'export const sdk:ReadonlyMap<string,unknown>=new Map<string,unknown>([',
      ...modules.map((name, i) => '[' + JSON.stringify(name) + ',module' + i + '],'),
      ']);',
    ].join('\n');
  }
  const distributed = entries.filter((e) => e.api);
  const deps = new Set([
    'react',
    'react/jsx-runtime',
    'react-dom',
    'react-dom/client',
    'zustand',
    'zustand/vanilla',
    'zustand/react/shallow',
  ]);
  outputs['renderer/src/plugin-host/libraries.gen.ts'] = [
    ...vendors.map((key) => "export * from '../lib/vendor/" + key + "/assets';"),
    'export const libraries={',
    ...libraries.map((key) => JSON.stringify(key) + ':()=>import(' + JSON.stringify(key) + '),'),
    '} as const;',
  ].join('\n');
  // The SDK surface is fixed by the host's public entry points. Removing
  // the last default consumer must not strand an installed ZIP on upgrade.
  const workspace = workspaceExports(root);
  for (const [key, file] of workspace) {
    if (key.startsWith('@host/')) {
      if (!key.startsWith('@host/owned/') || key === '@host/owned/agents') deps.add(key);
    } else if (dependencies.has(key.split('/').slice(0, 2).join('/')) && packageRuntime(file) && /\.tsx?$/.test(file)) deps.add(key);
  }
  outputs['backend/hosts/bun/workbench-exports.ts'] =
    'export const workbenchExports:ReadonlySet<string>=new Set(' +
    JSON.stringify([...deps].sort()) +
    ');\n' +
    'export const workbenchLibraries:ReadonlySet<string>=new Set(' +
    JSON.stringify(libraries) +
    ');';
  outputs['renderer/src/plugin-host/packageOrder.gen.ts'] = [
    "import type { UiPlacement } from '@workspace/hub-contract/plugins';",
    'export const packageOrder: ReadonlyMap<string,UiPlacement>=new Map<string,UiPlacement>(' +
      JSON.stringify(
        desktop.filter((e) => !e.api).map(({ id, order, uiRequires }) => [id, { order, ...(uiRequires.length && { uiRequires }) }]),
      ) +
      ');',
  ].join('\n');
  outputs['backend/hosts/common/distributions.ts'] = [
    'export const packageIds: readonly string[] = ' + JSON.stringify(distributed.map((e) => e.id)) + ';',
    'export const distributedIds: readonly string[] = ' +
      JSON.stringify(distributed.filter((e) => e.defaultInstall).map((e) => e.id)) +
      ';',
  ].join('\n');
  const nativeEntries = entries
    .filter((e) => e.native)
    .map(({ id, native }) => ({
      id,
      rust: 'plugins/' + id + '/' + native!.rust,
      targets: [...native!.targets].sort(),
    }))
    .sort((a, b) => (a.id < b.id ? -1 : 1));
  outputs['backend/hosts/common/native-plugins.ts'] = [
    "import type { NativeTarget } from '#shared/plugins/manifest.ts';",
    'export interface NativePluginContribution {',
    '  readonly id: string;',
    '  readonly rust: string;',
    '  readonly targets: readonly NativeTarget[];',
    '}',
    'export const nativePlugins: readonly NativePluginContribution[] = ' + JSON.stringify(nativeEntries) + ';',
  ].join('\n');
  const owners = hubs.filter((e) => e.hub!.machineState && (!e.api || e.service));
  const nodes = ordered(entries, 'machine').filter((e) => e.machine && !e.api);
  // Registry readers and the maintenance worker never load plugin implementations.
  outputs['backend/hosts/common/declarations.ts'] = [
    "import type { Declarations } from '#kernel/plugins/declarations.ts';",
    ...hubs.map(({ id }) => `import { declarations as plugin_${id} } from '../../../plugins/${id}/hub/declarations.ts';`),
    `export const declarations: readonly Declarations[] = [${hubs.map(({ id }) => 'plugin_' + id).join(',')}];`,
  ].join('\n');
  const stateNames = owners.map(({ id }) => 'state_' + id).join(',');
  outputs['backend/hosts/common/machine-state.ts'] = [
    "import type { MachineEntry } from '#kernel/plugins/machines.ts';",
    ...owners.map(
      ({ id }) =>
        `export const state_${id} = { id: '${id}', machines: () => import('../../../plugins/${id}/hub/machines.ts') } satisfies MachineEntry;`,
    ),
    `export const machineEntries: readonly MachineEntry[] = [${stateNames}];`,
  ].join('\n');
  // Source fixtures exercise contributions without the compiler. The
  // application and the node only link non-distributed implementations.
  const linked = hubs.filter((e) => !e.api);
  const source = hubs.filter((e) => e.api);
  function loaders(items: typeof hubs) {
    return items
      .filter((e) => e.hub?.host === 'extension')
      .map(({ id }) => `['${id}',{id:'${id}',load:async()=>(await import('../../../plugins/${id}/hub/index.ts')).${id}Plugin()}],`);
  }
  outputs['backend/hosts/common/extensions.ts'] = [
    "import type { ExtensionModules } from '#kernel/plugins/extensions/api.ts';",
    'export const extensions:ExtensionModules=new Map([',
    ...loaders(linked),
    ']);',
  ].join('\n');
  function metadata(items: typeof hubs) {
    const states = items.filter((e) => e.hub!.machineState && !e.api).map((e) => 'state_' + e.id);
    return [
      "import type { CatalogEntry } from '#kernel/plugins/catalog.ts';",
      ...items.flatMap(({ id }) => [
        `import { manifest as manifest_${id} } from '../../../plugins/${id}/manifest.gen.ts';`,
        `import { declarations as info_${id} } from '../../../plugins/${id}/hub/declarations.ts';`,
      ]),
      ...(states.length ? [`import { ${states.join(',')} } from './machine-state.ts';`] : []),
    ];
  }
  function entry({ id, hub, api }: (typeof hubs)[number]) {
    return `{
      manifest: manifest_${id},
      declarations: () => info_${id},
      ${hub?.machineState && !api ? `machines: state_${id}.machines,` : ''}${hub?.host === 'extension' ? "extension: '" + id + "'" : "load: async () => (await import('../../../plugins/" + id + "/hub/index.ts'))." + id + 'Plugin().load()'}
    }`;
  }
  outputs['backend/hosts/common/builtins.ts'] = [
    ...metadata(linked),
    'export const builtinIds: ReadonlySet<string> = new Set(' +
      JSON.stringify([...entries.filter((e) => !e.api).map((e) => e.id), ...local.map(([id]) => id)]) +
      ');',
    'export function builtins():CatalogEntry[]{return [' + linked.map(entry).join(',') + '];}',
  ].join('\n');
  outputs['backend/hosts/common/source-fixtures.ts'] = [
    ...metadata(source),
    "import type { ExtensionModules } from '#kernel/plugins/extensions/api.ts';",
    "import {extensions as linked} from './extensions.ts';",
    "import {builtins as core} from './builtins.ts';",
    'export const extensions: ExtensionModules=new Map([...linked,',
    ...loaders(source),
    ']);',
    'export function builtins(): CatalogEntry[]{',
    'const linked=core();',
    'return [' + hubs.map((e) => (e.api ? entry(e) : 'linked[' + linked.indexOf(e) + ']!')).join(',') + '];}',
  ].join('\n');
  const args = nodes.filter((e) => e.machine === 'options').map(({ id }) => `${id}: NonNullable<Parameters<typeof ${id}Machine>[0]>`);
  outputs['backend/hosts/machine/builtins.ts'] = [
    ...(nodes.some((e) => e.machine === 'lazy') ? ["import { onDemand } from '#machine/feature.ts';"] : []),
    ...nodes.flatMap(({ id, machine }) =>
      machine === 'lazy'
        ? [`import { ${id}Protocol } from '../../../plugins/${id}/protocol.ts';`]
        : machine === 'options'
          ? [`import type { ${id}Machine } from '../../../plugins/${id}/machine/index.ts';`]
          : [],
    ),
    `export async function builtins(${args.length ? `options: { ${args.join(',')} }` : ''}) {`,
    'return Promise.all([',
    ...nodes
      .filter((e) => !e.machineService)
      .map(({ id, machine }) => {
        const load = `import('../../../plugins/${id}/machine/index.ts').then(m => m.${id}Machine(${machine === 'options' ? 'options.' + id : ''}))`;
        return machine === 'lazy'
          ? `onDemand(${id}Protocol, () => ${load}),`
          : `${load}.then(feature => {if (feature.protocol.id !== '${id}') throw new Error('invalid builtin ${id}');return feature;}),`;
      }),
    ']); }',
  ].join('\n');
  // Workers must never import the hub composition root or its injected services.
  const workers = linked.filter((e) => e.hub?.stateWorker).map((e) => e.id);
  // Direct source tests can start their worker without a ZIP. A standalone
  // executable only includes the linked stores and the verified ZIP loader.
  const sourceWorkers = source.filter((e) => e.hub?.stateWorker);
  const machineWorkers = source.filter(({ id }) =>
    lstatSync(join(root, 'plugins', id, 'machine/state-worker.ts'), { throwIfNoEntry: false }),
  );
  outputs['backend/hosts/bun/source-machine-worker.ts'] = [
    ...(machineWorkers.length
      ? [
          "import {workerData} from 'node:worker_threads';",
          "import {serveStateWorker} from '#shared/lib/state-worker.ts';",
          'switch(workerData.kind){',
          ...machineWorkers.map(
            ({ id }) =>
              `case '${id}':serveStateWorker((await import('../../../plugins/${id}/machine/state-worker.ts')).operations(workerData));break;`,
          ),
          "default:await import('./state-worker.ts');}",
        ]
      : ["await import('./state-worker.ts');"]),
  ].join('\n');
  outputs['backend/hosts/common/source-state-worker.ts'] = [
    "import {workerData} from 'node:worker_threads';",
    ...(sourceWorkers.length ? ["import {serveStateWorker} from '#shared/lib/state-worker.ts';"] : []),
    "import {serveHubPool} from './hub-state-pool.ts';",
    "import type {Operations} from '#shared/lib/state-worker.ts';",
    'switch(workerData.kind){',
    "case 'pool':serveHubPool(new Map<string,(config:never)=>Operations>([",
    ...sourceWorkers
      .filter((e) => e.service)
      .map(({ id }) => `['${id}', (await import('../../../plugins/${id}/hub/state-worker.ts')).operations],`),
    ']));break;',
    ...sourceWorkers.map(
      ({ id }) =>
        `case '${id}':serveStateWorker((await import('../../../plugins/${id}/hub/state-worker.ts')).operations(workerData));break;`,
    ),
    "default:await import('./hub-state-worker.ts');}",
  ].join('\n');
  outputs['backend/hosts/common/state-workers.ts'] = [
    ...workers.map((id) => `import {operations as worker_${id}} from '../../../plugins/${id}/hub/state-worker.ts';`),
    'export type PluginWorkerData = ' + (workers.map((id) => `Parameters<typeof worker_${id}>[0]`).join('|') || 'never') + ';',
    'export function pluginOperations(data: PluginWorkerData){',
    ...(workers.length ? ['switch(data.kind){', ...workers.map((id) => `case '${id}':return worker_${id}(data);`), '}'] : []),
    "throw new Error('unknown plugin state worker');",
    '}',
  ].join('\n');
  const localExtensions = entries.filter((e) => e.extension && !e.api);
  const localCatalog = (prefix: string) =>
    [
      "import type { BinaryPort } from '@workspace/services/rpc';",
      ...localExtensions.map(
        ({ id }) => 'import { connect as connect_' + id + " } from '" + prefix + 'plugins/' + id + "/extension/index';",
      ),
      'export const localExtensions = new Map<string, (port: BinaryPort) => void>([' +
        localExtensions.map(({ id }) => "['" + id + "',connect_" + id + ']').join(',') +
        ']);',
    ].join('\n');
  outputs['renderer/src/plugin-host/extensionCatalog.ts'] = localCatalog('../../../');
  const shellPlugins = entries.filter((e) => e.desktop);
  if (shellPlugins.length || lstatSync(join(root, 'desktop/src'), { throwIfNoEntry: false })?.isDirectory()) {
    const contractPlugins = shellPlugins.filter((e) =>
      lstatSync(join(root, 'plugins', e.id, 'desktop/contract.ts'), { throwIfNoEntry: false })?.isFile(),
    );
    outputs['desktop/src/extensionCatalog.ts'] = localCatalog('../../');
    outputs['desktop/src/pluginEndpoints.ts'] = [
      "import type { PluginEndpointRegistry } from '@workspace/desktop-contract';",
      ...contractPlugins.map(({ id }) => `import { desktopEndpoints as endpoints_${id} } from '../../plugins/${id}/desktop/contract';`),
      'export const builtinDesktopPluginEndpoints: PluginEndpointRegistry = {' +
        contractPlugins.map(({ id }) => `${id}: endpoints_${id}`).join(',') +
        '};',
    ].join('\n');
    const linkedShell = shellPlugins.filter((e) => !e.api);
    const packagedShell = shellPlugins.filter((e) => e.api);
    outputs['desktop/src/plugins.ts'] = [
      'export const packagedShellIds:readonly string[]=' + JSON.stringify(packagedShell.map((e) => e.id)) + ';',
      "import type { DesktopPlugin } from './pluginHost';",
      ...linkedShell.map(({ id }) => `import { desktopPlugin as desktop_${id} } from '../../plugins/${id}/desktop/index';`),
      "export { builtinDesktopPluginEndpoints } from './pluginEndpoints';",
      'export const localExtensionIds: readonly string[] = ' + JSON.stringify(localExtensions.map((e) => e.id)) + ';',
      'export const builtinDesktopPlugins: readonly DesktopPlugin[] = [' + linkedShell.map(({ id }) => 'desktop_' + id).join(',') + '];',
    ].join('\n');
  }
  const shortcuts = commandContributions(desktop);
  // Core packages are always on. Import just their declared handlers so
  // key dispatch never loads the desktop catalog or a settings page.
  const residents = desktop.filter((e) => isResident(e) || e.windowEntry);
  const core = desktop.filter((e) => e.ui === 'core' && e.shortcuts.length);
  const resident = new Set(core.map((e) => e.id));
  outputs['renderer/src/plugin-host/coreCommands.ts'] = [
    "import type {CommandDef} from './api';",
    ...core.map(({ id }) => 'import {commands as commands_' + id + "} from '../../../plugins/" + id + "/ui/commands';"),
    'export const corePackageCommands: Record<string,CommandDef>={',
    ...shortcuts
      .filter(({ owner }) => resident.has(owner))
      .map(({ owner, command }) => {
        const key = JSON.stringify(command.id);
        return key + ': commands_' + owner + '[' + key + '],';
      }),
    '};',
  ].join('\n');
  outputs['backend/kernel/config/keybindings/builtins.ts'] =
    'export const packagedSections:ReadonlySet<string>=new Set(' +
    JSON.stringify(distributed.flatMap((e) => e.shortcutSection?.id ?? [])) +
    ');\n' +
    'export const packagedOwners:ReadonlySet<string>=new Set(' +
    JSON.stringify(distributed.map((e) => e.id)) +
    ');\n' +
    'export const builtinSections=' +
    JSON.stringify(desktop.flatMap((e) => e.shortcutSection ?? [])) +
    ' as const;\n' +
    'export const builtinCommands=' +
    JSON.stringify(shortcuts) +
    ' as const;';
  outputs['renderer/src/plugin-host/builtins.ts'] = [
    "import type {PluginDef} from './api';",
    'export const builtinCommandOwners: Readonly<Record<string,string>>=' +
      JSON.stringify(Object.fromEntries(shortcuts.map(({ owner, command }) => [command.id, owner]))) +
      ';',
    "import type { ResidentInstaller } from './platform/resident';",
    ...residents
      .filter((e) => !e.api)
      .map(
        ({ id, windowEntry }) => `import {install as install_${id}} from '../../../plugins/${id}/ui/${windowEntry ? 'window' : 'index'}';`,
      ),
    'export const sourceResidents:ReadonlyMap<string,ResidentInstaller>=new Map(import.meta.env.PROD?[]:[' +
      residents
        .filter((e) => e.api)
        .map(({ id, windowEntry }) => `['${id}',(await import('../../../plugins/${id}/ui/${windowEntry ? 'window' : 'index'}')).install]`)
        .join(',') +
      ']);',
    'export const builtinResidents=[' +
      residents
        .filter((e) => !e.api)
        .map(({ id }) => 'install_' + id)
        .join(',') +
      '];',
    ...providers.filter((e) => !e.api).map(({ id }) => `import {panels as panels_${id}} from '../../../plugins/${id}/ui/providerPanels';`),
    ...(simple.length
      ? ["import {lazyPlugin,manifestBase,type LazyPluginStub} from './lazy';", "import {updateBuiltin} from './registry';"]
      : ui.some((e) => e.ui === 'lazy')
        ? ["import {lazyPlugin} from './lazy';"]
        : []),
    ...ui.flatMap(({ id, ui, api }) =>
      ui && !api
        ? [
            `import {${id}${ui === 'lazy' ? 'Manifest' : 'Plugin'}} from '../../../plugins/${id}/ui/${ui === 'lazy' ? 'manifest' : 'index'}';`,
          ]
        : [],
    ),
    ...local
      .filter(([, id]) => !entries.find((e) => e.id === id)?.api)
      .map(([key, id]) => 'import {' + key + "Manifest} from '../../../plugins/" + id + "/ui/manifest';"),
    ...simple.map(({ id, panel }) => `import {${panel ?? 'Command'} as icon_${id}} from 'lucide-react';`),
    ...simple.map(({ id, panel, commands, operation, editorExtensions }) => {
      const extra = editorExtensions ? `editorExtensions:${JSON.stringify(editorExtensions)},` : '';
      const labels = Object.fromEntries(commands.map((name) => [id + '.' + name, {}]));
      return `const stub_${id}={
        id:'${id}', title:'${id}.title', description:'${id}.description', icon:icon_${id},
        ${operation ? '' : 'enableSetting:null,'}
        ${commands.length ? 'commands:' + JSON.stringify(labels) + ',' : ''}
        ${panel ? `panels:[{id:'${id}',title:'${id}.title',command:'view.panel.${id}',icon:icon_${id},${extra}}]` : ''}
      } as const satisfies LazyPluginStub;`;
    }),
    'export const builtinProviderPanels=[' +
      providers
        .map(({ id, api }) =>
          api
            ? `...(import.meta.env.PROD?[]:(await import('../../../plugins/${id}/ui/providerPanels')).panels.map(panel=>({...panel,owner:'${id}'})))`
            : `...panels_${id}.map(panel=>({...panel,owner:'${id}'}))`,
        )
        .join(',') +
      '];',
    'export const sourcePackageIds:ReadonlySet<string>=new Set(import.meta.env.PROD?[]:' +
      JSON.stringify(distributed.flatMap(({ id }) => [id, ...local.filter(([, owner]) => owner === id).map(([key]) => key)])) +
      ');',
    'export const builtins:PluginDef[]=[',
    ...local.map(([key, id]) =>
      entries.find((e) => e.id === id)?.api
        ? `...(import.meta.env.PROD?[]:[lazyPlugin((await import('../../../plugins/${id}/ui/manifest')).${key}Manifest,()=>import('../../../plugins/${id}/ui').then(m=>m.${key}Plugin))]),`
        : 'lazyPlugin(' + key + "Manifest,()=>import('../../../plugins/" + id + "/ui').then(m=>m." + key + 'Plugin)),',
    ),
    ...ui.map(({ id, ui, panel, commands, api }) => {
      const shipped = (code: string) => (api ? '...(import.meta.env.PROD?[]:[' + code + ']),' : code + ',');
      const ref = (file: string, suffix: string) =>
        api ? "(await import('../../../plugins/" + id + '/ui/' + file + "'))." + id + suffix : id + suffix;
      if (ui === 'startup') return shipped(ref('index', 'Plugin'));
      if (ui === 'lazy') {
        const entry = lstatSync(join(root, 'plugins', id, 'ui/entry.ts'), { throwIfNoEntry: false }) ? '/entry' : '';
        if (entry) read(root, 'plugins/' + id + '/ui/entry.ts');
        return shipped(
          `lazyPlugin({...${ref('manifest', 'Manifest')}},()=>import('../../../plugins/${id}/ui${entry}').then((m)=>m.${id}Plugin))`,
        );
      }
      const handlers = commands.map((name) => `'${id}.${name}':{run:commands.${name}}`).join(',');
      return shipped(`lazyPlugin(stub_${id},async()=>{
        ${panel ? `const {default:component}=await import('../../../plugins/${id}/ui');` : ''}
        ${handlers ? `const {commands}=await import('../../../plugins/${id}/ui/commands');` : ''}
        return {...manifestBase(stub_${id}),
          ${handlers ? `commands:{${handlers}},` : ''}
          ${panel ? `panels:[{...stub_${id}.panels[0],component}]` : ''}};
      })`);
    }),
    '];',
    ...(simple.length
      ? [
          'if(import.meta.hot){',
          ...simple.flatMap(({ id, panel, commands }) => [
            `const hot_${id}=builtins.find(p=>p.id==='${id}')!;`,
            ...(panel
              ? [`import.meta.hot.accept('../../../plugins/${id}/ui/index.tsx',next=>updateBuiltin(hot_${id},{component:next?.default}));`]
              : []),
            ...(commands.length
              ? [
                  `import.meta.hot.accept('../../../plugins/${id}/ui/commands.ts',next=>updateBuiltin(hot_${id},{commands:next?.commands}));`,
                ]
              : []),
          ]),
          '}',
        ]
      : []),
  ].join('\n');
  for (const { locale, name, path } of rendererCatalogs) {
    outputs[path] = [
      ...desktop.map(({ id }) => `import {${name} as messages_${id}} from '../../../plugins/${id}/ui/i18n/${locale}';`),
      'export const builtinMessages={' +
        desktop
          .map(({ id, api }) =>
            api ? '...(import.meta.env.PROD?{} as typeof messages_' + id + ':messages_' + id + ')' : '...messages_' + id,
          )
          .join(',') +
        '};',
    ].join('\n');
  }
  // A generated entry can reach only the specific plugin files it names.
  // Record the import kind before Vite aliases and transforms run.
  const edges: Record<string, { eager: string[]; lazy: string[] }> = {};
  const known = new Set<string>();
  for (const source of rendererEntries) {
    if (source === buildCatalog) continue;
    const entry = { eager: [] as string[], lazy: [] as string[] };
    for (const { specifier, typeOnly, dynamic } of extractImports(outputs[source]!)) {
      if (typeOnly || !specifier.startsWith('.') || !posix.join(posix.dirname(source), specifier).startsWith('plugins/')) continue;
      const target = resolveTsSpecifier(source, specifier, known, undefined, root);
      if (!target) throw Error('unresolved plugin import: ' + source + ' -> ' + specifier);
      (dynamic ? entry.lazy : entry.eager).push(target);
    }
    edges[source] = entry;
  }
  outputs[buildCatalog] += '\nexport const pluginImports = ' + JSON.stringify(edges) + ' as const;';
  workbenchSdk(root, outputs, workspace, deps);
  validateLanguages(JSON.parse(read(root, 'spec/languages.json')));
  const changes = [];
  // Reject ambiguous destinations before publishing any of the hosts.
  for (const [path, src] of Object.entries(outputs)) {
    const text = await format('// Generated by backend/scripts/contributions.ts via make tokens.\n' + src, {
      parser: 'typescript',
      printWidth: 140,
      singleQuote: true,
    });
    const target = join(root, path);
    const parent = dirname(target);
    const existing = lstatSync(target, { throwIfNoEntry: false });
    if (realpathSync(parent) !== parent || (existing && (!existing.isFile() || existing.nlink !== 1)))
      throw Error('linked output: ' + path);
    if (existing && read(root, path) === text) continue;
    if (check) throw new Error('stale ' + path + ' (run make tokens)');
    changes.push({ target, text });
  }
  for (const { target, text } of changes) {
    const temp = target + '.' + randomUUID() + '.tmp';
    const fd = openSync(temp, 'wx');
    try {
      try {
        writeFileSync(fd, text);
      } finally {
        closeSync(fd);
      }
      renameSync(temp, target);
    } catch (error) {
      unlinkSync(temp);
      throw error;
    }
  }
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { root: { type: 'string', default: REPO_ROOT }, check: { type: 'boolean' } } });
  await generate(values.root!, !!values.check);
}
