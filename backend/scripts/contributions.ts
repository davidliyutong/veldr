// Inputs are repository files only. A descriptor supplies names, never
// import paths or code. Build the three hosts independently.
import { openSync, closeSync, readFileSync, readdirSync, realpathSync, writeFileSync, lstatSync, renameSync, unlinkSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join, resolve, posix, dirname } from 'node:path';
import { parseArgs } from 'node:util';
import {
  buildCatalog,
  hostExports,
  hostImportAllowed,
  pluginUiTarget,
  rendererCatalogs,
  rendererEntries,
} from '../../scripts/lib/workspace.mts';
import { extractImports, literal, parseSource, propertyName, resolveTsSpecifier, type SourceNode } from './import-graph.ts';
import { translationDictionary } from './translation-dictionary.ts';
import { traverseFast } from '@babel/types';
import { format } from 'prettier';
import { z } from 'zod';
import { HOST_ENDPOINT_LIST } from '../../packages/desktop-contract/src/contract/endpoints.ts';
import {
  assembleCommands,
  assembleSections,
  coreSections,
  validateCommands,
  conflicts,
  platformBindings,
  PLATFORMS,
  WHENS,
  type Shortcut,
} from '#kernel/config/keybindings/core.ts';
import { OPERATIONS } from '#kernel/http/operations.ts';
import { REPO_ROOT } from '#shared/lib/repo.ts';

const descriptor = z.strictObject({
  id: z
    .string()
    .max(64)
    .regex(/^[a-z][a-z0-9]*$/)
    .refine((id) => !Object.hasOwn(Object.prototype, id) && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/.test(id)),
  order: z.int().nonnegative(),
  build: z.literal(true).optional(),
  windowEntry: z.literal(true).optional(),
  stateWorker: z.literal(true).optional(),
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
    .default([]),
  panel: z
    .string()
    .regex(/^[A-Z][A-Za-z0-9]*$/)
    .optional(),
  commands: z
    .array(
      z
        .string()
        .regex(/^[a-z][a-zA-Z0-9]*$/)
        .refine((k) => !Object.hasOwn(Object.prototype, k)),
    )
    .max(64)
    .default([]),
  operation: z.enum(OPERATIONS).optional(),
  editorExtensions: z.array(z.string().regex(/^[a-z0-9]+$/)).optional(),
  hub: z.enum(['factory', 'provided']).optional(),
  hubOrder: z.int().nonnegative().optional(),
  machine: z.union([z.boolean(), z.literal('options')]).optional(),
  machineOrder: z.int().nonnegative().optional(),
  requires: z.array(z.string()).default([]),
});
type Builtin = z.output<typeof descriptor>;

export function ordered(inputs: unknown[], side?: 'hub' | 'machine'): Builtin[] {
  const rank = (e: Builtin) => (side === 'hub' ? e.hubOrder : side === 'machine' ? e.machineOrder : undefined) ?? e.order;
  const entries = inputs.map((v) => descriptor.parse(v)).sort((a, b) => rank(a) - rank(b) || (a.id < b.id ? -1 : 1));
  const byId = new Map(entries.map((e) => [e.id, e]));
  if (byId.size !== entries.length) throw new Error('duplicate builtin id');
  const namespaces = new Set(byId.keys());
  for (const e of entries) {
    if (e.stateWorker && (!e.operation || e.id === 'maintenance')) throw Error('invalid hub state worker: ' + e.id);
    if (e.build && !e.ui) throw Error('build contribution requires a desktop plugin: ' + e.id);
    if (e.windowEntry && e.ui !== 'startup') throw Error('window entry requires startup UI: ' + e.id);
    if (e.publicContract && e.ui !== 'core') throw Error('public contract requires core UI: ' + e.id);
    for (const alias of e.messageNamespaces) {
      if (!e.ui || namespaces.has(alias)) throw Error('invalid or duplicate message namespace: ' + alias);
      namespaces.add(alias);
    }
  }
  const result: Builtin[] = [];
  const stack = new Set<string>();
  function visit(id: string) {
    const e = byId.get(id);
    if (!e || stack.has(id)) throw new Error('unknown or cyclic dependency: ' + id);
    if (result.includes(e)) return;
    if (((e.hub || e.hubOrder !== undefined) && !e.operation) || (e.machineOrder !== undefined && !e.machine))
      throw Error('missing host declaration: ' + id);
    if (e.shortcutSection && !e.shortcuts.some((shortcut) => shortcut.section === e.shortcutSection?.id))
      throw Error('unused keyboard section: ' + id);
    if (e.shortcuts.length && e.ui !== 'core' && e.ui !== 'startup' && e.ui !== 'lazy')
      throw Error('shortcuts require a desktop plugin: ' + id);
    if (e.ui === 'core' && e.hub !== 'provided') throw Error('core UI requires a host-provided feature: ' + id);
    if ((e.ui === 'settings' || e.ui === 'resident') && e.operation) throw Error('renderer-only UI cannot declare a Hub operation: ' + id);
    if (e.providerOrder !== undefined && (!e.ui || isResident(e))) throw Error('provider panels require a desktop plugin: ' + id);
    if (e.ui && (e.panel || e.commands.length || e.editorExtensions)) throw Error('mixed UI declarations: ' + id);
    if ((!e.ui && !e.panel && !e.operation && !e.commands.length && !e.desktop) || (e.machine && !e.operation))
      throw new Error('missing contribution or operation: ' + id);
    if (new Set(e.commands).size !== e.commands.length) throw Error('duplicate command contribution: ' + id);
    if (e.editorExtensions?.length && !e.panel) throw Error('editor extensions require a panel: ' + id);
    stack.add(id);
    for (const dep of e.requires) visit(dep);
    stack.delete(id);
    result.push(e);
  }
  // A renderer-only dependency must not bring a hub factory forward.
  // Walk the current host's roots first, then validate the other packages.
  // Dependencies of participating packages still impose transitive order.
  for (const e of entries) {
    if (side === 'hub' ? e.operation : side === 'machine' ? e.machine : e.ui || e.panel || e.commands.length || e.desktop) visit(e.id);
  }
  for (const e of entries) visit(e.id);
  return result;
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
    if (kind !== 'call' && kind !== 'send' && kind !== 'event')
      throw Error('invalid desktop plugin endpoint kind: ' + kind + ' in ' + path);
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

// Apply the same ownership boundary to helpers below a desktop plugin entry.
function validateDesktopImports(root: string, id: string, dir: string, dependencies: ReadonlySet<string>) {
  for (const file of readdirSync(join(root, dir), { withFileTypes: true })) {
    const entry = dir + '/' + file.name;
    if (file.isSymbolicLink()) throw Error('linked input: ' + entry);
    if (file.isDirectory()) {
      if (file.name === '__tests__') continue;
      validateDesktopImports(root, id, entry, dependencies);
      continue;
    }
    if (!/\.tsx?$/.test(entry)) continue;
    for (const { specifier } of extractImports(parseSource(read(root, entry), entry))) {
      if (specifier === 'electron' || specifier.startsWith('node:')) continue;
      const pkg = specifier
        .split('/')
        .slice(0, specifier.startsWith('@') ? 2 : 1)
        .join('/');
      if (dependencies.has(pkg) && !specifier.split('/').includes('..')) continue;
      const path = posix.join(dir, specifier);
      if (specifier.startsWith('.') && !specifier.includes('\\')) {
        if (path.startsWith('plugins/' + id + '/desktop/')) continue;
        if (path === 'desktop/src/pluginHost' || path === 'desktop/src/pluginHost.ts') continue;
        if (path.startsWith('backend/shared/')) continue;
        if (path === 'plugins/' + id + '/shared/contract.ts') {
          validateContract(root, path);
          continue;
        }
      }
      throw Error('invalid desktop plugin import: ' + entry + ' -> ' + specifier);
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

export function discover(root: string) {
  checkFeatureLocations(root);
  const entries = ordered(
    readdirSync(join(root, 'plugins'), { withFileTypes: true })
      .filter((e) => e.isDirectory() || e.isSymbolicLink())
      .map(({ name: id }) => {
        const item = descriptor.parse(JSON.parse(read(root, 'plugins/' + id + '/manifest.json')));
        if (item.id !== id) throw new Error('directory and id differ: ' + id);
        return item;
      }),
  );
  const dependencies = new Set<string>(
    lstatSync(join(root, 'renderer/package.json'), { throwIfNoEntry: false })
      ? Object.keys(JSON.parse(read(root, 'renderer/package.json')).dependencies ?? {})
      : [],
  );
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
    if (
      legacy.has(id) ||
      (operation && hub !== 'provided' && hubIds.has(id)) ||
      (machine && machineIds.has(id)) ||
      (hasDesktop && desktopIds.has(id))
    )
      throw new Error('already registered: ' + id);
    const desktopDir = 'plugins/' + id + '/desktop/';
    if (hasDesktop) {
      read(root, desktopDir + 'index.ts');
      validateDesktopImports(root, id, desktopDir.slice(0, -1), desktopDependencies);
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
    if (operation && hub !== 'provided') read(root, 'plugins/' + id + '/hub/index.ts');
    const worker = 'plugins/' + id + '/hub/state-worker.ts';
    if (contribution.stateWorker) read(root, worker);
    else if (lstatSync(join(root, worker), { throwIfNoEntry: false })) throw Error('undeclared hub state worker: ' + id);
    if (machine) read(root, 'plugins/' + id + '/machine/index.ts');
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
  return entries;
}

// A template command has no default key and joins its peers in catalog
// order. Existing plugin commands can occupy their historical positions.
export function commandContributions(entries: readonly Builtin[]): Shortcut[] {
  const sections = assembleSections(entries.flatMap((e) => e.shortcutSection ?? []));
  const ranked: { order: number; entry: Shortcut }[] = [];
  for (const { id: owner, shortcuts, panel, commands, shortcutSection } of entries) {
    for (const { order, before, ...command } of shortcuts) {
      if (!coreSections.some((s) => s.id === command.section) && shortcutSection?.id !== command.section)
        throw Error('unknown shortcut section: ' + command.section);
      ranked.push({ order, entry: { owner, before, command } });
    }
    const simple = [...(panel ? ['view.panel.' + owner] : []), ...commands.map((name) => owner + '.' + name)];
    for (const id of simple)
      ranked.push({ order: 100, entry: { owner, command: { id, section: 'view', when: 'terminal', defaults: [] } } });
  }
  const result = ranked.sort((a, b) => a.order - b.order).map(({ entry }) => entry);
  const commands = assembleCommands(result, sections);
  validateCommands(commands);
  for (const platform of PLATFORMS) {
    const [conflict] = conflicts(platformBindings(commands, platform));
    if (conflict)
      throw Error('conflicting default shortcut on ' + platform + ': ' + conflict.key + ' (' + conflict.commands.join(', ') + ')');
  }
  return result;
}

function isResident(entry: Builtin) {
  return entry.ui === 'core' || entry.ui === 'settings' || entry.ui === 'resident';
}

export async function generate(root: string, check: boolean) {
  root = realpathSync(root);
  const entries = discover(root);
  const desktop = entries.filter((e) => e.ui || e.panel || e.commands.length);
  const ui = desktop.filter((e) => !isResident(e));
  const providers = ui
    .filter((e) => e.providerOrder !== undefined)
    .sort((a, b) => a.providerOrder! - b.providerOrder! || (a.id < b.id ? -1 : 1));
  const simple = ui.filter((e) => !e.ui);
  const outputs: Record<string, string> = {};
  const builds = desktop.filter((e) => e.build);
  outputs[buildCatalog] = [
    "import type { BuildContribution } from './build';",
    ...builds.map(({ id }) => 'import build_' + id + " from '../plugins/" + id + "/build.ts';"),
    'export const builds: readonly (BuildContribution & { id: string })[] = [' +
      builds.map(({ id }) => '{...build_' + id + ",id:'" + id + "'}").join(',') +
      '];',
  ].join('\n');
  // A pure contract has no UI or activation edge. Namespace each one
  // by its package so independent contributors cannot shadow each other.
  outputs['renderer/src/core/builtinContracts.ts'] =
    desktop
      .filter((e) => e.publicContract)
      .map(({ id }) => `export * as ${id} from '../../../plugins/${id}/shared/contract';`)
      .join('\n') || 'export {};';
  for (const side of ['hub', 'machine'] as const) {
    const hub = side === 'hub';
    const hosts = ordered(entries, side).filter((e) => (hub ? e.operation : e.machine));
    const prop = hub ? 'Feature' : 'Machine';
    const injected = hosts.filter((e) => (hub ? e.hub === 'provided' : e.machine === 'options'));
    const imports = hosts
      .filter((e) => !hub || e.hub !== 'provided')
      .map(({ id }) => `import { ${id}${prop} } from '../../../plugins/${id}/${side}/index.ts';`);
    const policy = hub && hosts.some((e) => !e.hub);
    const args = [];
    if (injected.length) {
      const fields = injected.map(({ id }) => id + ':' + (hub ? 'FeatureDef' : `NonNullable<Parameters<typeof ${id}Machine>[0]>`));
      args.push(`provided:{${fields.join(',')}}`);
    }
    if (policy) args.push('policy:{offline:boolean}={offline:true}');
    const rows = hosts.map((e) => {
      const { id, operation } = e;
      const mismatched = hub ? `feature.id!=='${id}'||feature.operation!=='${operation}'` : `feature.protocol.id!=='${id}'`;
      const factory = id + prop;
      const call = hub
        ? e.hub === 'provided'
          ? 'provided.' + id
          : e.hub === 'factory'
            ? factory + '()'
            : 'create(' + factory + ')'
        : factory + '(' + (e.machine === 'options' ? 'provided.' + id : '') + ')';
      return `{
        const feature=${call};
        if(${mismatched}) throw new Error('invalid builtin ${id}');
        out.push(feature);
      }`;
    });
    const target = hub ? 'common' : 'machine';
    outputs[`backend/hosts/${target}/builtins.ts`] = [
      ...imports,
      ...(hub && (injected.length || policy) ? ["import type {FeatureDef} from '#kernel/feature.ts';"] : []),
      `export function builtins(${args.join(',')}){`,
      policy ? 'const create=(factory:(options:typeof policy)=>FeatureDef)=>factory(policy);' : '',
      hosts.length ? `const out=[];${rows.join('\n')}return out;` : 'return [];',
      '}',
    ].join('\n');
  }
  // Workers must never import the hub composition root or its injected services.
  const workers = entries.filter((e) => e.stateWorker).map((e) => e.id);
  outputs['backend/hosts/common/state-workers.ts'] = [
    ...workers.map((id) => `import {operations as worker_${id}} from '../../../plugins/${id}/hub/state-worker.ts';`),
    'export type PluginWorkerData = ' + (workers.map((id) => `Parameters<typeof worker_${id}>[0]`).join('|') || 'never') + ';',
    'export function pluginOperations(data: PluginWorkerData){',
    ...(workers.length ? ['switch(data.kind){', ...workers.map((id) => `case '${id}':return worker_${id}(data);`), '}'] : []),
    "throw new Error('unknown plugin state worker');",
    '}',
  ].join('\n');
  const shellPlugins = entries.filter((e) => e.desktop);
  if (shellPlugins.length || lstatSync(join(root, 'desktop/src'), { throwIfNoEntry: false })?.isDirectory()) {
    const contractPlugins = shellPlugins.filter((e) =>
      lstatSync(join(root, 'plugins', e.id, 'desktop/contract.ts'), { throwIfNoEntry: false })?.isFile(),
    );
    outputs['desktop/src/pluginEndpoints.ts'] = [
      "import type { PluginEndpointRegistry } from '@workspace/desktop-contract';",
      ...contractPlugins.map(({ id }) => `import { desktopEndpoints as endpoints_${id} } from '../../plugins/${id}/desktop/contract';`),
      'export const builtinDesktopPluginEndpoints: PluginEndpointRegistry = {' +
        contractPlugins.map(({ id }) => `${id}: endpoints_${id}`).join(',') +
        '};',
    ].join('\n');
    outputs['desktop/src/plugins.ts'] = [
      "import type { DesktopPlugin } from './pluginHost';",
      ...shellPlugins.map(({ id }) => `import { desktopPlugin as desktop_${id} } from '../../plugins/${id}/desktop/index';`),
      "export { builtinDesktopPluginEndpoints } from './pluginEndpoints';",
      'export const builtinDesktopPlugins: readonly DesktopPlugin[] = [' + shellPlugins.map(({ id }) => 'desktop_' + id).join(',') + '];',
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
    ...residents.map(
      ({ id, windowEntry }) => `import {install as install_${id}} from '../../../plugins/${id}/ui/${windowEntry ? 'window' : 'index'}';`,
    ),
    'export const builtinResidents=[' + residents.map(({ id }) => 'install_' + id).join(',') + '];',
    ...providers.map(({ id }) => `import {panels as panels_${id}} from '../../../plugins/${id}/ui/providerPanels';`),
    ...(simple.length
      ? ["import {lazyPlugin,manifestBase,type LazyPluginStub} from './lazy';", "import {updateBuiltin} from './registry';"]
      : ui.some((e) => e.ui === 'lazy')
        ? ["import {lazyPlugin} from './lazy';"]
        : []),
    ...ui.flatMap(({ id, ui }) =>
      ui
        ? [
            `import {${id}${ui === 'lazy' ? 'Manifest' : 'Plugin'}} from '../../../plugins/${id}/ui/${ui === 'lazy' ? 'manifest' : 'index'}';`,
          ]
        : [],
    ),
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
      providers.map(({ id }) => `...panels_${id}.map(panel=>({...panel,owner:'${id}'}))`).join(',') +
      '];',
    'export const builtins:PluginDef[]=[',
    ...ui.map(({ id, ui, panel, commands }) => {
      if (ui === 'startup') return `${id}Plugin,`;
      if (ui === 'lazy') {
        const entry = lstatSync(join(root, 'plugins', id, 'ui/entry.ts'), { throwIfNoEntry: false }) ? '/entry' : '';
        if (entry) read(root, 'plugins/' + id + '/ui/entry.ts');
        return `lazyPlugin({...${id}Manifest},()=>import('../../../plugins/${id}/ui${entry}').then((m)=>m.${id}Plugin)),`;
      }
      const handlers = commands.map((name) => `'${id}.${name}':{run:commands.${name}}`).join(',');
      return `lazyPlugin(stub_${id},async()=>{
        ${panel ? `const {default:component}=await import('../../../plugins/${id}/ui');` : ''}
        ${handlers ? `const {commands}=await import('../../../plugins/${id}/ui/commands');` : ''}
        return {...manifestBase(stub_${id}),
          ${handlers ? `commands:{${handlers}},` : ''}
          ${panel ? `panels:[{...stub_${id}.panels[0],component}]` : ''}};
      }),`;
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
      'export const builtinMessages={' + desktop.map(({ id }) => '...messages_' + id).join(',') + '};',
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
