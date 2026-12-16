// The web UI's plugin boundaries (docs/features/27-plugins.md), checked by
// scripts/check.sh:
//
// 1. Each UI owns its package. Plugins use @host entries, checked against
//    the renderer manifest by renderer-layers. Platform contracts cannot
//    depend on a concrete plugin or the assembled host entrypoint.
// 2. Only generated host modules wire implementations and dictionaries. Mobile uses shared packages exclusively.
// 3. String-level plugin boundaries (P3 #9):
//    a) Plugin i18n prefix ownership: `<pluginId>.*` message keys defined in
//       `plugins/<pluginId>/ui/i18n/en.ts` may only be referenced inside
//       that plugin or `renderer/src/i18n/`. Exceptions:
//       `spec/allowlists/plugin-core-i18n.json` (shrink-only).
//    b) Plugin CSS prefix ownership: CSS classes owned by a plugin's prefix
//       (`<pluginId>-` or declared extra prefix) and not defined in core
//       component stylesheets may only be referenced (selectors, `classList`,
//       `className`) inside that plugin. Exceptions:
//       `spec/allowlists/plugin-core-css.json` (shrink-only, 0 entries).
//    c) Core plugin-ID string literals: core code (`renderer/src` outside `plugin-host/`,
//       `mobile/src`) must not hardcode plugin IDs in plugin host API calls,
//       `plugin === '<id>'` checks, `{ plugin: '<id>' }` descriptors, or
//       `'plugins.<id>.enabled'` setting keys. Exceptions:
//       `spec/allowlists/plugin-core-ids.json` (shrink-only).
//
// Usage:
//   bun backend/scripts/plugin-boundaries.ts --check
//   bun backend/scripts/plugin-boundaries.ts --check --root <repo-root>
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { pluginUiTarget, rendererEntries } from '../../scripts/lib/workspace.mts';
import { loadAllowlist, reconcileAllowlist } from './allowlists.ts';
import { traverse, traverseFast, type Node, type TraversalAncestors, type File } from '@babel/types';
import { extractImports as extractAllImports, literal, propertyName, parseSource } from './import-graph.ts';
import { translationDictionary } from './translation-dictionary.ts';

export const HOST_ROOT = 'renderer/src/plugin-host';
export const PLATFORM_DIR = 'platform';

export const CORE_IMPORTS_ALLOWLIST = 'plugin-core-imports';
export const CORE_I18N_ALLOWLIST = 'plugin-core-i18n';
export const CORE_CSS_ALLOWLIST = 'plugin-core-css';
export const CORE_IDS_ALLOWLIST = 'plugin-core-ids';

const DEFAULT_REPO_ROOT = resolve(dirname(import.meta.path), '../..');

/** Extra plugin-owned CSS class prefixes beyond `<pluginId>-`. */
export const PLUGIN_EXTRA_CSS_PREFIXES: Readonly<Record<string, readonly string[]>> = {
  browser: ['forwards-', 'webapps-'],
  databases: ['db-'],
  files: ['qd-'],
  transfers: ['transfer-'],
  vscode: ['code-'],
};

/** Extra plugin-owned i18n key prefixes beyond `<pluginId>.`. */
export const PLUGIN_EXTRA_I18N_PREFIXES: Readonly<Record<string, readonly string[]>> = {
  vscode: ['code.'],
};

/** Global theme-override stylesheets that style plugin surfaces without owning
 * their class prefixes. */
const THEME_OVERRIDE_SHEETS = new Set(['renderer/src/styles/material.css', 'renderer/src/styles/narrow.css']);

/** Shared core shell/slot classes in `renderer/src/styles/*.css` whose names begin
 * with a plugin prefix (toolbar slots, tray anchors, shared agent badges). */
const SHARED_CORE_CSS_CLASSES = new Set([
  'ai-logo',
  'chat-agent',
  'chat-side-pill',
  'chat-state',
  'gui-count',
  'gui-menu',
  'gui-menu-anchor',
  'gui-tray',
  'transfer-bar',
]);

/** Switch discriminants that name a plugin ID or settings page ID in core code. */
const PLUGIN_API_FNS = new Set([
  'usePluginOn',
  'isPluginOn',
  'ensurePluginLoaded',
  'enablePlugin',
  'isPluginPending',
  'isPluginSuspended',
  'findPanel',
  'paneView',
  'currentPlugin',
]);

export interface ImportRef {
  specifier: string;
  line: number;
}

export interface BoundaryViolation {
  file: string;
  line: number;
  plugin: string;
  specifier: string;
  target: string;
  reason: string;
}

export interface BoundaryReport {
  files: number;
  plugins: string[];
  violations: BoundaryViolation[];
}

/** Where the core's modules are (rule 2), from the repository's root. */
export const CORE_ROOTS: readonly string[] = ['renderer/src', 'packages/ui/src', 'mobile/src'];

/** Loads the shrink-only allowlist of known core->plugin imports from
 * `spec/allowlists/plugin-core-imports.json`. */
export function loadKnownCoreImports(repoRoot: string = DEFAULT_REPO_ROOT): ReadonlySet<string> {
  return loadAllowlist(repoRoot, CORE_IMPORTS_ALLOWLIST).keys;
}

/** Pre-existing core->plugin imports loaded from `spec/allowlists/plugin-core-imports.json`. */
export const KNOWN_CORE_IMPORTS: ReadonlySet<string> = loadKnownCoreImports(DEFAULT_REPO_ROOT);

export interface CoreReport {
  files: number;
  violations: BoundaryViolation[];
  /** Allowlisted entries that no longer occur. */
  stale: string[];
  allowlistedCount: number;
}

export interface StringViolation {
  file: string;
  line: number;
  plugin: string;
  value: string;
  key: string;
  reason: string;
}

export interface StringBoundaryReport {
  files: number;
  findings: StringViolation[];
  violations: StringViolation[];
  stale: string[];
  allowlistedCount: number;
}

/** Extracts all static, type-only, side-effect, re-export, dynamic `import()`,
 * `import('...').Type`, and `require()` module specifiers with exact 1-based lines. */
export function extractImports(src: string): ImportRef[] {
  return extractAllImports(src).map(({ specifier, line }) => ({ specifier, line }));
}

function stripExt(name: string): string {
  return name.replace(/\.(?:[cm]?[jt]sx?|css)$/i, '');
}

const isTestFile = (rel: string) => /(^|\/)__tests__\//.test(rel) || /\.test\.tsx?$/.test(rel) || /(^|\/)testdata\//.test(rel);

function collectSourceFiles(dir: string, extRe: RegExp = /\.(?:ts|tsx)$/): string[] {
  const out: string[] = [];
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'dist') continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectSourceFiles(full, extRe));
    else if (extRe.test(entry.name) && !entry.name.endsWith('.d.ts')) out.push(full);
  }
  return out.sort();
}

// UI packages are discovered independently of the renderer's test folders.
export function discoverPluginIds(root: string): string[] {
  const dir = join(root, 'plugins');
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name !== 'node_modules' && existsSync(join(dir, entry.name, 'ui')))
    .map((entry) => entry.name)
    .sort();
}

/** Checks every non-test `.ts`/`.tsx` file under `<root>/plugins/<pluginId>/ui/`
 * and `<root>/renderer/src/plugin-host/platform/` for forbidden cross-plugin imports. */
export function checkPluginBoundaries(root: string): BoundaryReport {
  const pluginsRoot = resolve(root, HOST_ROOT);
  const violations: BoundaryViolation[] = [];
  let files = 0;

  const pluginDirs = discoverPluginIds(root);
  const checkDir = (owner: string, isPlatform: boolean, dirPath: string) => {
    for (const absFile of collectSourceFiles(dirPath)) {
      const relFile = relative(root, absFile).replaceAll('\\', '/');
      if (isTestFile(relFile)) continue;
      files++;
      for (const ref of extractAllImports(sourceFile(absFile))) {
        const spec = ref.specifier;
        if (!spec.startsWith('.') && !spec.startsWith('plugins/') && !spec.startsWith('renderer/')) continue;
        const absTarget = resolve(spec.startsWith('.') ? dirname(absFile) : root, spec);
        const target = relative(root, absTarget).replaceAll('\\', '/');
        const pkg = target.startsWith('plugins/');
        const host = target.startsWith('renderer/');
        if (isPlatform) {
          if (!pkg && stripExt(target) !== 'renderer/src/app/plugins') continue;
        } else {
          if (spec.startsWith('.') && pluginUiTarget(owner, target)) continue;
          if (!pkg && !host) continue;
        }
        violations.push({
          file: relFile,
          line: ref.line,
          plugin: owner,
          specifier: spec,
          target,
          reason: isPlatform
            ? 'platform contracts must be independent of plugin implementations'
            : 'use a public @host entry or a plugin service',
        });
      }
    }
  };

  checkDir(PLATFORM_DIR, true, join(pluginsRoot, PLATFORM_DIR));
  for (const pluginId of pluginDirs) checkDir(pluginId, false, join(root, 'plugins', pluginId, 'ui'));

  return { files, plugins: pluginDirs, violations };
}

/** Checks rule 2 over the core's modules (CORE_ROOTS); known defaults to
 * `spec/allowlists/plugin-core-imports.json`. */
export function checkCoreImports(root: string, known?: ReadonlySet<string>): CoreReport {
  const allowed = known ?? loadKnownCoreImports(root);
  const pluginsRoot = resolve(root, HOST_ROOT);
  const foundKeys = new Set<string>();
  const allFindings: Array<BoundaryViolation & { key: string }> = [];
  let files = 0;

  for (const coreRoot of CORE_ROOTS) {
    const sources = collectSourceFiles(resolve(root, coreRoot));
    for (const absFile of sources) {
      const relFile = relative(root, absFile).replaceAll('\\', '/');
      if (rendererEntries.includes(relFile) || isTestFile(relFile)) continue;
      files++;
      const isMobile = relFile.startsWith('mobile/src/');
      for (const ref of extractAllImports(sourceFile(absFile))) {
        if (!ref.specifier.startsWith('.')) continue;
        const path = resolve(dirname(absFile), ref.specifier);
        const pkg = relative(root, path).replaceAll('\\', '/');
        const relToPlugins = pkg.startsWith('plugins/') ? pkg.slice('plugins/'.length) : relative(pluginsRoot, path).replaceAll('\\', '/');
        if (relToPlugins.startsWith('..')) continue;
        if (relToPlugins === '' && !isMobile) continue;
        const normalizedRel = relToPlugins === '' ? 'index' : relToPlugins;
        const segments = normalizedRel.split('/');
        // Renderer modules may depend on their own host.
        // The Mobile PWA runs no plugin host and must not import anything under renderer/src/plugin-host/.
        if (!isMobile && !pkg.startsWith('plugins/')) continue;
        const target = stripExt(normalizedRel);
        const key = `${relFile} -> ${target}`;
        foundKeys.add(key);
        allFindings.push({
          file: relFile,
          line: ref.line,
          plugin: segments[0]!,
          specifier: ref.specifier,
          target: normalizedRel,
          reason: isMobile
            ? `the Mobile PWA must not import anything under ${HOST_ROOT}/ (use shared workspace packages)`
            : `the core imports plugin '${segments[0]}'s own module (use a PluginDef member or a plugin service, or move what both need into the core)`,
          key,
        });
      }
    }
  }

  const reconciled = reconcileAllowlist(allowed, foundKeys);
  const unexpectedSet = new Set(reconciled.unexpected);
  const violations: BoundaryViolation[] = allFindings
    .filter((f) => unexpectedSet.has(f.key))
    .map(({ file, line, plugin, specifier, target, reason }) => ({ file, line, plugin, specifier, target, reason }));
  return {
    files,
    violations,
    stale: reconciled.stale,
    allowlistedCount: reconciled.matched.length,
  };
}

function sourceFile(file: string) {
  return parseSource(readFileSync(file, 'utf8'), file);
}

function reportStrings(files: number, findings: StringViolation[], allowed: ReadonlySet<string>): StringBoundaryReport {
  const { unexpected, stale, matched } = reconcileAllowlist(
    allowed,
    findings.map((f) => f.key),
  );
  const keys = new Set(unexpected);
  return { files, findings, violations: findings.filter((f) => keys.has(f.key)), stale, allowlistedCount: matched.length };
}

function collectPluginOwnedI18nKeys(root: string, pluginIds: readonly string[]): Map<string, string> {
  const owned = new Map<string, string>();
  for (const id of pluginIds) {
    const enPath = join(root, 'plugins', id, 'ui', 'i18n', 'en.ts');
    if (!existsSync(enPath)) continue;
    const prefixes = [`${id}.`, ...(PLUGIN_EXTRA_I18N_PREFIXES[id] ?? [])];
    const messages = translationDictionary(readFileSync(enPath, 'utf8'), enPath, 'en');
    for (const key of messages.keys()) if (prefixes.some((p) => key.startsWith(p))) owned.set(key, id);
  }
  return owned;
}

/** Returns true if `src` imports `renderer/src/i18n` (resolved relative to `absFile`). */
function importsWebI18n(absFile: string, src: File, webI18nDir: string): boolean {
  for (const ref of extractAllImports(src)) {
    if (ref.specifier === '@host/i18n') return true;
    if (!ref.specifier.startsWith('.')) continue;
    const resolved = resolve(dirname(absFile), ref.specifier);
    const rel = relative(webI18nDir, resolved).replaceAll('\\', '/');
    if (rel === '' || rel === 'index' || rel === 'index.ts' || (!rel.startsWith('..') && !rel.startsWith('shell'))) {
      return true;
    }
  }
  return false;
}

/** Checks Rule 3a: `<pluginId>.*` i18n keys defined by a plugin may only be
 * referenced inside `plugins/<pluginId>/ui/` or `renderer/src/i18n/`. */
export function checkPluginI18nBoundaries(root: string, known?: ReadonlySet<string>): StringBoundaryReport {
  const pluginIds = discoverPluginIds(root);
  const ownedKeys = collectPluginOwnedI18nKeys(root, pluginIds);
  const webSrcRoot = resolve(root, 'renderer/src');
  const webI18nDir = resolve(webSrcRoot, 'i18n');
  const findings: StringViolation[] = [];
  let files = 0;

  for (const absFile of [
    ...collectSourceFiles(webSrcRoot),
    ...pluginIds.flatMap((id) => collectSourceFiles(resolve(root, 'plugins', id, 'ui'))),
  ]) {
    const relFile = relative(root, absFile).replaceAll('\\', '/');
    if (isTestFile(relFile)) continue;
    if (relFile.startsWith('renderer/src/i18n/')) continue;
    files++;

    const src = sourceFile(absFile);
    if (!importsWebI18n(absFile, src, webI18nDir)) continue;

    const pm = relFile.match(/^plugins\/([^/]+)\/ui\//);
    const fileOwner = pm?.[1];
    traverseFast(src, (node) => {
      if (node.type !== 'StringLiteral' && node.type !== 'TemplateLiteral') return;
      const value = literal(node);
      const owner = value && ownedKeys.get(value);
      if (!value || !owner || owner === fileOwner) return;
      findings.push({
        file: relFile,
        line: node.loc!.start.line,
        plugin: owner,
        value,
        key: `${relFile} -> ${value}`,
        reason: `references plugin '${owner}' i18n key '${value}' outside plugins/${owner}/ui/`,
      });
    });
  }
  return reportStrings(files, findings, known ?? loadAllowlist(root, CORE_I18N_ALLOWLIST).keys);
}

/** Strips CSS comments and string contents while preserving newline counts so
 * selector matches report exact 1-based line numbers. */
function stripCssPreservingLines(cssText: string): string {
  return cssText
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/(['"])(?:\\.|(?!\1).)*\1/g, (m) => `"${m.slice(1, -1).replace(/[^\n]/g, ' ')}"`);
}

/** Extracts all class names appearing in CSS selectors of `cssText` with 1-based lines. */
function extractCssSelectorClassesWithLines(cssText: string): Array<{ cls: string; line: number }> {
  const clean = stripCssPreservingLines(cssText);
  const out: Array<{ cls: string; line: number }> = [];
  for (const m of clean.matchAll(/([^{};]*)\{/g)) {
    const raw = m[1]!;
    if (raw.trim().startsWith('@')) continue;
    const blockStart = m.index!;
    for (const k of raw.matchAll(/\.(-?[_a-zA-Z][\w-]*)/g)) {
      const offset = blockStart + k.index!;
      let line = 1;
      for (let i = 0; i < offset; i++) if (clean.charCodeAt(i) === 10) line++;
      out.push({ cls: k[1]!, line });
    }
  }
  return out;
}

/** Extracts all class names appearing in CSS selectors of `cssText`. */
export function extractCssSelectorClasses(cssText: string): string[] {
  return extractCssSelectorClassesWithLines(cssText).map((x) => x.cls);
}

/** Computes plugin CSS prefix ownership from `renderer/src/**\/*.css` and `mobile/src/**\/*.css`:
 * - `prefixOwners`: prefix (`<pluginId>-` plus `PLUGIN_EXTRA_CSS_PREFIXES`) -> pluginId,
 *   for every plugin prefix defined in that plugin's CSS.
 * - `pluginDefinedClasses`: class -> pluginId for classes defined exclusively in one plugin's CSS.
 * - `coreCssClasses`: classes defined in core/mobile component stylesheets (exempt from plugin
 *   ownership, e.g. `.ai-logo` in `components/agentIcon.css`, `.chat-page` in `mobile/src/styles/`).
 * - `multiPluginClasses`: classes defined by more than one plugin (not exclusively owned). */
export function collectPluginCssOwnership(
  root: string,
  pluginIds: readonly string[],
): {
  prefixOwners: Map<string, string>;
  pluginDefinedClasses: Map<string, string>;
  coreCssClasses: Set<string>;
  multiPluginClasses: Set<string>;
} {
  const coreCssClasses = new Set<string>();
  const pluginCss = new Map<string, Set<string>>();

  for (const coreRoot of [...CORE_ROOTS, ...pluginIds.map((id) => 'plugins/' + id + '/ui')]) {
    for (const absFile of collectSourceFiles(resolve(root, coreRoot), /\.css$/)) {
      const rel = relative(root, absFile).replaceAll('\\', '/');
      if (THEME_OVERRIDE_SHEETS.has(rel)) continue;
      const classes = extractCssSelectorClasses(readFileSync(absFile, 'utf8'));
      const pm = rel.match(/^plugins\/([^/]+)\/ui\//);
      if (pm) {
        for (const c of classes) {
          if (!pluginCss.has(c)) pluginCss.set(c, new Set());
          pluginCss.get(c)!.add(pm[1]!);
        }
      } else if (rel.startsWith('renderer/src/styles/')) {
        // Core theme/layout sheets in renderer/src/styles/ only exempt explicit
        // shared shell classes so plugin CSS leaked into core stylesheets is
        // still flagged.
        for (const c of classes) {
          if (SHARED_CORE_CSS_CLASSES.has(c)) coreCssClasses.add(c);
        }
      } else {
        for (const c of classes) coreCssClasses.add(c);
      }
    }
  }

  const multiPluginClasses = new Set<string>();
  const pluginDefinedClasses = new Map<string, string>();
  for (const [cls, owners] of pluginCss) {
    if (owners.size > 1) multiPluginClasses.add(cls);
    else if (owners.size === 1 && !coreCssClasses.has(cls)) pluginDefinedClasses.set(cls, [...owners][0]!);
  }

  const prefixOwners = new Map<string, string>();
  for (const id of pluginIds) {
    const candidates = [`${id}-`, ...(PLUGIN_EXTRA_CSS_PREFIXES[id] ?? [])];
    for (const pfx of candidates) {
      const usedInPlugin = [...pluginCss.entries()].some(([cls, owners]) => cls.startsWith(pfx) && owners.has(id));
      if (usedInPlugin) prefixOwners.set(pfx, id);
    }
  }

  return { prefixOwners, pluginDefinedClasses, coreCssClasses, multiPluginClasses };
}

/** DOM selector helper names whose string arguments are CSS selectors even for
 * classes not yet defined in a stylesheet. */
const DOM_SELECTOR_FNS = new Set(['querySelector', 'querySelectorAll', 'closest', 'matches']);

function ownerOfCssClass(
  cls: string,
  prefixOwners: ReadonlyMap<string, string>,
  coreCssClasses: ReadonlySet<string>,
  multiPluginClasses: ReadonlySet<string>,
): string | undefined {
  if (coreCssClasses.has(cls) || multiPluginClasses.has(cls)) return undefined;
  for (const [pfx, owner] of prefixOwners) {
    if (cls.startsWith(pfx)) return owner;
  }
  return undefined;
}

const CLASS_WORD_RE = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)+$/;
const CLASSLIST_METHODS = new Set(['add', 'remove', 'toggle', 'contains', 'replace']);

const equality = new Set(['===', '!==', '==', '!=']);

// Walk actual expression parents. A comparison that controls a class
// choice, or a property name in a nested object, isn't a class value.
function cssContext(parents: TraversalAncestors): string | undefined {
  for (let i = parents.length - 1; i >= 0; i--) {
    const { node, key } = parents[i]!;
    if (node.type === 'BinaryExpression' && equality.has(node.operator)) return;
    if (node.type === 'ObjectProperty' && key === 'key') return;
    if (node.type === 'CallExpression' || node.type === 'OptionalCallExpression') {
      const callee = node.callee;
      const name = propertyName(callee);
      if (!name) continue;
      if (DOM_SELECTOR_FNS.has(name)) return 'CSS selector';
      if (
        (callee.type === 'MemberExpression' || callee.type === 'OptionalMemberExpression') &&
        propertyName(callee.object) === 'classList' &&
        CLASSLIST_METHODS.has(name)
      )
        return 'classList.' + name;
    }
    if (
      (node.type === 'JSXAttribute' && propertyName(node.name) === 'className') ||
      (node.type === 'ObjectProperty' && propertyName(node.key) === 'className') ||
      (node.type === 'AssignmentExpression' && propertyName(node.left) === 'className') ||
      (node.type === 'VariableDeclarator' && propertyName(node.id) === 'className')
    )
      return 'className';
  }
}

/** Checks Rule 3b: no core module or other plugin may reference a plugin's owned
 * CSS class prefix via selectors (`.pdf-next`), `classList.*`, or `className`. */
export function checkPluginCssBoundaries(root: string, known?: ReadonlySet<string>): StringBoundaryReport {
  const pluginIds = discoverPluginIds(root);
  const { prefixOwners, pluginDefinedClasses, coreCssClasses, multiPluginClasses } = collectPluginCssOwnership(root, pluginIds);
  const findings: StringViolation[] = [];
  let files = 0;

  for (const coreRoot of [...CORE_ROOTS, ...pluginIds.map((id) => 'plugins/' + id + '/ui')]) {
    for (const absFile of collectSourceFiles(resolve(root, coreRoot))) {
      const relFile = relative(root, absFile).replaceAll('\\', '/');
      if (isTestFile(relFile)) continue;
      files++;

      const pm = relFile.match(/^plugins\/([^/]+)\/ui\//);
      const fileOwner = pm?.[1];
      const seenInFile = new Set<string>();

      const record = (cls: string, line: number, how: string) => {
        const owner = ownerOfCssClass(cls, prefixOwners, coreCssClasses, multiPluginClasses);
        if (!owner || owner === fileOwner) return;
        const dedup = `${line}:${cls}`;
        if (seenInFile.has(dedup)) return;
        seenInFile.add(dedup);
        const key = `${relFile} -> ${cls}`;
        findings.push({
          file: relFile,
          line,
          plugin: owner,
          value: cls,
          key,
          reason: `references plugin '${owner}' CSS class '${cls}' via ${how} outside plugins/${owner}/ui/`,
        });
      };

      traverse(sourceFile(absFile), (node, parents) => {
        const text = node.type === 'StringLiteral' ? node.value : node.type === 'TemplateElement' ? node.value.cooked : null;
        if (!text) return;
        const line = node.loc!.start.line;
        const how = cssContext(parents);
        // Dotfiles can look like class selectors. Outside a selector API
        // require a corresponding definition in a plugin stylesheet.
        for (const match of text.matchAll(/(?:^|[^A-Za-z0-9_-])\.([a-z][a-z0-9]*(?:-[a-z0-9]+)+)(?![A-Za-z0-9_-])/g)) {
          const cls = match[1]!;
          if (how === 'CSS selector' || pluginDefinedClasses.has(cls)) record(cls, line, 'CSS selector');
        }
        if (how && how !== 'CSS selector') for (const word of text.split(/\s+/)) if (CLASS_WORD_RE.test(word)) record(word, line, how);
      });
    }
  }

  // Also scan core stylesheets under `renderer/src/styles/` (outside THEME_OVERRIDE_SHEETS)
  // so plugin-owned CSS selectors cannot leak back into core CSS files.
  const stylesDir = resolve(root, 'renderer/src/styles');
  for (const absCss of collectSourceFiles(stylesDir, /\.css$/)) {
    const relCss = relative(root, absCss).replaceAll('\\', '/');
    if (THEME_OVERRIDE_SHEETS.has(relCss)) continue;
    files++;
    const seenInFile = new Set<string>();
    for (const { cls, line } of extractCssSelectorClassesWithLines(readFileSync(absCss, 'utf8'))) {
      const owner = ownerOfCssClass(cls, prefixOwners, coreCssClasses, multiPluginClasses);
      if (!owner) continue;
      const dedup = `${line}:${cls}`;
      if (seenInFile.has(dedup)) continue;
      seenInFile.add(dedup);
      const key = `${relCss} -> ${cls}`;
      findings.push({
        file: relCss,
        line,
        plugin: owner,
        value: cls,
        key,
        reason: `core stylesheet defines plugin '${owner}' CSS selector '.${cls}' outside plugins/${owner}/ui/`,
      });
    }
  }

  return reportStrings(files, findings, known ?? loadAllowlist(root, CORE_CSS_ALLOWLIST).keys);
}

function pluginTarget(node: Node, inSwitch = false): boolean {
  const name = propertyName(node);
  if (node.type === 'Identifier')
    return name === 'plugin' || name === 'pluginId' || name === 'page' || name === 'section' || (inSwitch && name === 'id');
  return (
    (node.type === 'MemberExpression' || node.type === 'OptionalMemberExpression') &&
    (name === 'plugin' || name === 'pluginId' || name === 'section' || name === 'id')
  );
}

export function checkCorePluginIds(root: string, known?: ReadonlySet<string>): StringBoundaryReport {
  const pluginIds = new Set(discoverPluginIds(root));
  const findings: StringViolation[] = [];
  let files = 0;

  for (const coreRoot of CORE_ROOTS) {
    for (const absFile of collectSourceFiles(resolve(root, coreRoot))) {
      const relFile = relative(root, absFile).replaceAll('\\', '/');
      if (relFile.startsWith(`${HOST_ROOT}/`) || isTestFile(relFile)) continue;
      files++;

      function record(node: Node | undefined, context: string, id = literal(node)) {
        if (!node || !id || !pluginIds.has(id)) return;
        findings.push({
          file: relFile,
          line: node.loc!.start.line,
          plugin: id,
          value: context,
          key: `${relFile} -> ${id}`,
          reason: `core hardcodes plugin id '${id}' in ${context}. Use a PluginDef flag or a platform service.`,
        });
      }
      traverseFast(sourceFile(absFile), (node) => {
        switch (node.type) {
          case 'StringLiteral':
          case 'TemplateLiteral': {
            const match = literal(node)?.match(/^plugins\.([a-z][a-z0-9]*)\.enabled$/);
            if (match) record(node, 'setting ' + match[0], match[1]);
            break;
          }
          case 'CallExpression':
          case 'OptionalCallExpression': {
            const name = propertyName(node.callee);
            if (name && PLUGIN_API_FNS.has(name)) record(node.arguments[0], name);
            break;
          }
          case 'BinaryExpression':
            if (equality.has(node.operator)) {
              if (pluginTarget(node.left)) record(node.right, 'plugin comparison');
              if (pluginTarget(node.right)) record(node.left, 'plugin comparison');
            }
            break;
          case 'ObjectProperty': {
            const key = node.computed ? literal(node.key) : propertyName(node.key);
            if (key === 'plugin' || key === 'pluginId') record(node.value, key);
            break;
          }
          case 'SwitchStatement':
            if (pluginTarget(node.discriminant, true)) for (const branch of node.cases) record(branch.test ?? undefined, 'switch');
            break;
        }
      });
    }
  }

  return reportStrings(files, findings, known ?? loadAllowlist(root, CORE_IDS_ALLOWLIST).keys);
}

if (import.meta.main) {
  const { values } = parseArgs({
    args: Bun.argv.slice(2),
    options: {
      check: { type: 'boolean', default: false },
      root: { type: 'string' },
    },
    strict: true,
    allowPositionals: false,
  });
  const root = values.root ? resolve(values.root) : DEFAULT_REPO_ROOT;
  const report = checkPluginBoundaries(root);
  const core = checkCoreImports(root);
  const i18n = checkPluginI18nBoundaries(root);
  const css = checkPluginCssBoundaries(root);
  const ids = checkCorePluginIds(root);

  for (const v of [...report.violations, ...core.violations]) {
    console.error(`${v.file}:${v.line} -> ${v.specifier} (${v.reason})`);
  }
  for (const v of [...i18n.violations, ...css.violations, ...ids.violations]) {
    console.error(`${v.file}:${v.line} -> ${v.value} (${v.reason})`);
  }
  for (const k of core.stale) {
    console.error(`spec/allowlists/${CORE_IMPORTS_ALLOWLIST}.json: '${k}' no longer occurs — remove it`);
  }
  for (const k of i18n.stale) {
    console.error(`spec/allowlists/${CORE_I18N_ALLOWLIST}.json: '${k}' no longer occurs — remove it`);
  }
  for (const k of css.stale) {
    console.error(`spec/allowlists/${CORE_CSS_ALLOWLIST}.json: '${k}' no longer occurs — remove it`);
  }
  for (const k of ids.stale) {
    console.error(`spec/allowlists/${CORE_IDS_ALLOWLIST}.json: '${k}' no longer occurs — remove it`);
  }

  const failed =
    report.violations.length +
    core.violations.length +
    core.stale.length +
    i18n.violations.length +
    i18n.stale.length +
    css.violations.length +
    css.stale.length +
    ids.violations.length +
    ids.stale.length;

  if (failed > 0) {
    console.error(`plugin-boundaries: ${failed} problem(s) across ${report.files + core.files} files`);
    process.exit(1);
  }
  console.log(
    `plugin-boundaries: checked ${report.files} plugin files (${report.plugins.length} plugins) and ${core.files} core files (0 violations; allowlisted: imports=${core.allowlistedCount}, i18n=${i18n.allowlistedCount}, css=${css.allowlistedCount}, ids=${ids.allowlistedCount})`,
  );
}
