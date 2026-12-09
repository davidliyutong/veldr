// The web UI's plugin boundaries (docs/features/27-plugins.md), checked by
// scripts/check.sh:
//
// 1. A plugin under web/src/plugins/<pluginId>/ imports no other plugin's
//    directory, and plugins/platform/ imports none. A plugin may import:
//    - ../platform and ../platform/*
//    - ../api, ../registry, ../lazy, ../monaco, ../monacoHooks, ../monacoLocales,
//      ../monacoMenu, ../saveKey
//    - its own files
//    - the app's modules (../../...) and external packages
// 2. The app's core (web/src outside plugins/, tests aside) reaches a plugin
//    only through the plugin host: the modules directly under web/src/plugins/
//    and platform/. The message catalogs (web/src/i18n) gather every plugin's
//    i18n/. The Mobile PWA (mobile/src) runs no plugin host and must not
//    import anything under web/src/plugins/ (including platform/ and host
//    modules). Pre-existing exceptions are tracked in
//    `spec/allowlists/plugin-core-imports.json` (shrink-only).
// 3. Shared transport-agnostic chat client purity:
//    `web/src/conversation/{chatProtocol,chatSourceCore}.ts` are shared by the
//    desktop chat plugin and the Mobile PWA and must not import `plugins/*`,
//    `host/*`, `lib/transport`, `lib/portSocket`, or `state/store`.
// 4. String-level plugin boundaries (P3 #9):
//    a) Plugin i18n prefix ownership: `<pluginId>.*` message keys defined in
//       `web/src/plugins/<pluginId>/i18n/en.ts` may only be referenced inside
//       that plugin, `web/src/i18n/`, or `web/src/plugins/index.ts`. Exceptions:
//       `spec/allowlists/plugin-core-i18n.json` (shrink-only).
//    b) Plugin CSS prefix ownership: CSS classes owned by a plugin's prefix
//       (`<pluginId>-` or declared extra prefix) and not defined in core
//       component stylesheets may only be referenced (selectors, `classList`,
//       `className`) inside that plugin. Exceptions:
//       `spec/allowlists/plugin-core-css.json` (shrink-only, 0 entries).
//    c) Core plugin-ID string literals: core code (`web/src` outside `plugins/`,
//       `mobile/src`) must not hardcode plugin IDs in plugin host API calls,
//       `plugin === '<id>'` checks, `{ plugin: '<id>' }` descriptors, or
//       `'plugins.<id>.enabled'` setting keys. Exceptions:
//       `spec/allowlists/plugin-core-ids.json` (shrink-only).
//
// Usage:
//   bun backend/scripts/plugin-boundaries.ts --check
//   bun backend/scripts/plugin-boundaries.ts --check --root <repo-root>
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { loadAllowlist, reconcileAllowlist } from './allowlists.ts';
import { extractImports as extractAllImports, tokenize, type Token } from './import-graph.ts';

export const PLUGINS_REL_ROOT = 'web/src/plugins';
export const PLATFORM_DIR = 'platform';

export const CORE_IMPORTS_ALLOWLIST = 'plugin-core-imports';
export const CORE_I18N_ALLOWLIST = 'plugin-core-i18n';
export const CORE_CSS_ALLOWLIST = 'plugin-core-css';
export const CORE_IDS_ALLOWLIST = 'plugin-core-ids';

const DEFAULT_REPO_ROOT = resolve(dirname(import.meta.path), '../..');

/** Shared host modules directly under web/src/plugins/ that plugins may import. */
export const ALLOWED_HOST_FILES: ReadonlySet<string> = new Set([
  'api',
  'registry',
  'lazy',
  'monaco',
  'monacoHooks',
  'monacoLocales',
  'monacoMenu',
  'saveKey',
]);

/** Extra plugin-owned CSS class prefixes beyond `<pluginId>-`. */
export const PLUGIN_EXTRA_CSS_PREFIXES: Readonly<Record<string, readonly string[]>> = {
  browser: ['forwards-', 'webapps-'],
  databases: ['db-'],
  files: ['qd-'],
  transfers: ['transfer-'],
};

/** Global theme-override stylesheets that style plugin surfaces without owning
 * their class prefixes. */
const THEME_OVERRIDE_SHEETS = new Set(['web/src/styles/material.css', 'web/src/styles/narrow.css']);

/** Plugin-host API functions whose string literal argument names a plugin ID. */
const PLUGIN_API_FNS = new Set([
  'usePluginOn',
  'isPluginOn',
  'ensurePluginLoaded',
  'setPluginSwitch',
  'isPluginPending',
  'isPluginSuspended',
  'findPanel',
  'paneView',
  'canUsePlugin',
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
export const CORE_ROOTS: readonly string[] = ['web/src', 'mobile/src'];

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

/** Discovers plugin directory IDs under `<root>/web/src/plugins/`. */
export function discoverPluginIds(root: string): string[] {
  const pluginsRoot = resolve(root, PLUGINS_REL_ROOT);
  let entries;
  try {
    entries = readdirSync(pluginsRoot, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((e) => e.isDirectory() && e.name !== PLATFORM_DIR && e.name !== 'node_modules')
    .map((e) => e.name)
    .sort();
}

/** Checks every non-test `.ts`/`.tsx` file under `<root>/web/src/plugins/<pluginId>/`
 * and `<root>/web/src/plugins/platform/` for forbidden cross-plugin imports. */
export function checkPluginBoundaries(root: string): BoundaryReport {
  const pluginsRoot = resolve(root, PLUGINS_REL_ROOT);
  const violations: BoundaryViolation[] = [];
  let files = 0;

  const pluginDirs = discoverPluginIds(root);
  if (pluginDirs.length === 0 && !existsSync(join(pluginsRoot, PLATFORM_DIR))) {
    return { files: 0, plugins: [], violations: [] };
  }
  const pluginSet = new Set(pluginDirs);

  const checkDir = (owner: string, isPlatform: boolean) => {
    const dirPath = join(pluginsRoot, owner);
    let st;
    try {
      st = statSync(dirPath);
    } catch {
      return;
    }
    if (!st.isDirectory()) return;

    for (const absFile of collectSourceFiles(dirPath)) {
      const relFile = relative(root, absFile).replaceAll('\\', '/');
      if (isTestFile(relFile)) continue;
      files++;
      const src = readFileSync(absFile, 'utf8');
      for (const ref of extractImports(src)) {
        const spec = ref.specifier;
        let absTarget: string;
        if (spec.startsWith('.')) {
          absTarget = resolve(dirname(absFile), spec);
        } else if (spec.startsWith(`${PLUGINS_REL_ROOT}/`)) {
          absTarget = resolve(root, spec);
        } else {
          continue;
        }
        const relToPlugins = relative(pluginsRoot, absTarget).replaceAll('\\', '/');
        // Imports outside web/src/plugins/ (e.g. ../../lib/*, ../../state/*) are allowed.
        if (relToPlugins === '' || relToPlugins.startsWith('..')) continue;

        const segments = relToPlugins.split('/');
        const top = segments[0]!;
        const topBase = stripExt(top);

        if (isPlatform) {
          if (top === PLATFORM_DIR) continue;
          if (pluginSet.has(top)) {
            violations.push({
              file: relFile,
              line: ref.line,
              plugin: PLATFORM_DIR,
              specifier: spec,
              target: relToPlugins,
              reason: `platform module must not import plugin '${top}'`,
            });
          } else if (segments.length === 1 && topBase === 'index') {
            violations.push({
              file: relFile,
              line: ref.line,
              plugin: PLATFORM_DIR,
              specifier: spec,
              target: relToPlugins,
              reason: `platform module must not import plugins entrypoint '${spec}'`,
            });
          }
          continue;
        }

        // Intra-plugin import
        if (top === owner) continue;
        // Platform contract/service import
        if (top === PLATFORM_DIR) continue;
        // Allowed shared host module directly under web/src/plugins/
        if (segments.length === 1 && ALLOWED_HOST_FILES.has(topBase)) continue;

        const reason = pluginSet.has(top)
          ? `forbidden cross-plugin import from '${owner}' to '${top}' (use plugins/platform services or shared web/src/lib)`
          : `forbidden sibling import '${spec}' under ${PLUGINS_REL_ROOT}/ (allowed: platform, ${[...ALLOWED_HOST_FILES].join(', ')})`;

        violations.push({
          file: relFile,
          line: ref.line,
          plugin: owner,
          specifier: spec,
          target: relToPlugins,
          reason,
        });
      }
    }
  };

  checkDir(PLATFORM_DIR, true);
  for (const pluginId of pluginDirs) checkDir(pluginId, false);

  return { files, plugins: pluginDirs, violations };
}

/** Checks rule 2 over the core's modules (CORE_ROOTS); known defaults to
 * `spec/allowlists/plugin-core-imports.json`. */
export function checkCoreImports(root: string, known?: ReadonlySet<string>): CoreReport {
  const allowed = known ?? loadKnownCoreImports(root);
  const pluginsRoot = resolve(root, PLUGINS_REL_ROOT);
  const foundKeys = new Set<string>();
  const allFindings: Array<BoundaryViolation & { key: string }> = [];
  let files = 0;

  for (const coreRoot of CORE_ROOTS) {
    const sources = collectSourceFiles(resolve(root, coreRoot));
    for (const absFile of sources) {
      const relFile = relative(root, absFile).replaceAll('\\', '/');
      if (relFile.startsWith(`${PLUGINS_REL_ROOT}/`) || isTestFile(relFile)) continue;
      files++;
      const inCatalog = relFile.startsWith('web/src/i18n/');
      const isMobile = relFile.startsWith('mobile/src/');
      for (const ref of extractImports(readFileSync(absFile, 'utf8'))) {
        if (!ref.specifier.startsWith('.')) continue;
        const relToPlugins = relative(pluginsRoot, resolve(dirname(absFile), ref.specifier)).replaceAll('\\', '/');
        if (relToPlugins.startsWith('..')) continue;
        if (relToPlugins === '' && !isMobile) continue;
        const normalizedRel = relToPlugins === '' ? 'index' : relToPlugins;
        const segments = normalizedRel.split('/');
        // The plugin host: a module directly under web/src/plugins/, or platform/.
        // The Mobile PWA runs no plugin host and must not import anything under web/src/plugins/.
        if (!isMobile && (segments.length === 1 || segments[0] === PLATFORM_DIR)) continue;
        if (inCatalog && segments[1] === 'i18n') continue;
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
            ? `the Mobile PWA must not import anything under ${PLUGINS_REL_ROOT}/ (use shared web/src/conversation, web/src/ui, web/src/vt, or web/src/lib modules)`
            : `the core imports plugin '${segments[0]}'s own module (use a PluginDef member or a plugins/platform service, or move what both need into the core)`,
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

/** Shared transport-agnostic chat client modules consumed by both the desktop
 * chat plugin and the Mobile PWA. */
export const SHARED_CHAT_MODULES: readonly string[] = ['web/src/conversation/chatProtocol.ts', 'web/src/conversation/chatSourceCore.ts'];

const FORBIDDEN_SHARED_CHAT_TARGETS: ReadonlyArray<{ match: (relToWebSrc: string) => boolean; label: string }> = [
  { match: (p) => p === 'plugins' || p.startsWith('plugins/'), label: 'web/src/plugins/*' },
  { match: (p) => p === 'host' || p.startsWith('host/'), label: 'web/src/host/*' },
  { match: (p) => p === 'lib/transport', label: 'web/src/lib/transport' },
  { match: (p) => p === 'lib/portSocket', label: 'web/src/lib/portSocket' },
  { match: (p) => p === 'state/store', label: 'web/src/state/store' },
];

export interface SharedChatPurityReport {
  files: number;
  violations: BoundaryViolation[];
}

/** Verifies that shared conversation chat client modules remain free of
 * desktop plugin, host, transport, and app-store dependencies. */
export function checkSharedChatPurity(root: string): SharedChatPurityReport {
  const webSrcRoot = resolve(root, 'web/src');
  const violations: BoundaryViolation[] = [];
  let files = 0;

  for (const relFile of SHARED_CHAT_MODULES) {
    const absFile = resolve(root, relFile);
    if (!existsSync(absFile)) continue;
    files++;
    for (const ref of extractImports(readFileSync(absFile, 'utf8'))) {
      let absTarget: string;
      if (ref.specifier.startsWith('.')) {
        absTarget = resolve(dirname(absFile), ref.specifier);
      } else if (ref.specifier.startsWith('web/src/')) {
        absTarget = resolve(root, ref.specifier);
      } else {
        continue;
      }
      const relToWebSrc = stripExt(relative(webSrcRoot, absTarget).replaceAll('\\', '/'));
      if (relToWebSrc === '' || relToWebSrc.startsWith('..')) continue;
      const forbidden = FORBIDDEN_SHARED_CHAT_TARGETS.find((rule) => rule.match(relToWebSrc));
      if (!forbidden) continue;
      violations.push({
        file: relFile,
        line: ref.line,
        plugin: 'conversation',
        specifier: ref.specifier,
        target: relToWebSrc,
        reason: `shared chat module must not import ${forbidden.label} (must remain transport-agnostic for desktop and Mobile PWA)`,
      });
    }
  }

  return { files, violations };
}

/** Extracts `<pluginId>.*` message keys defined in `web/src/plugins/<pluginId>/i18n/en.ts`. */
function collectPluginOwnedI18nKeys(root: string, pluginIds: readonly string[]): Map<string, string> {
  const owned = new Map<string, string>();
  const pluginsRoot = resolve(root, PLUGINS_REL_ROOT);
  for (const id of pluginIds) {
    const enPath = join(pluginsRoot, id, 'i18n', 'en.ts');
    if (!existsSync(enPath)) continue;
    const toks = tokenize(readFileSync(enPath, 'utf8'));
    for (let i = 0; i < toks.length - 1; i++) {
      const tok = toks[i]!;
      const next = toks[i + 1]!;
      if (tok.kind === 'string' && next.kind === 'punct' && next.value === ':' && tok.value.startsWith(`${id}.`)) {
        owned.set(tok.value, id);
      }
    }
  }
  return owned;
}

/** Returns true if `src` imports `web/src/i18n` (resolved relative to `absFile`). */
function importsWebI18n(absFile: string, src: string, webI18nDir: string): boolean {
  for (const ref of extractAllImports(src)) {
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
 * referenced inside `web/src/plugins/<pluginId>/`, `web/src/i18n/`, or
 * `web/src/plugins/index.ts`. */
export function checkPluginI18nBoundaries(root: string, known?: ReadonlySet<string>): StringBoundaryReport {
  const pluginIds = discoverPluginIds(root);
  const ownedKeys = collectPluginOwnedI18nKeys(root, pluginIds);
  const webSrcRoot = resolve(root, 'web/src');
  const webI18nDir = resolve(webSrcRoot, 'i18n');
  const findings: StringViolation[] = [];
  let files = 0;

  for (const absFile of collectSourceFiles(webSrcRoot)) {
    const relFile = relative(root, absFile).replaceAll('\\', '/');
    if (isTestFile(relFile)) continue;
    if (relFile.startsWith('web/src/i18n/') || relFile === 'web/src/plugins/index.ts') continue;
    files++;

    const src = readFileSync(absFile, 'utf8');
    if (!importsWebI18n(absFile, src, webI18nDir)) continue;

    const pm = relFile.match(/^web\/src\/plugins\/([^/]+)\//);
    const fileOwner = pm && pm[1] !== PLATFORM_DIR ? pm[1] : undefined;
    const toks = tokenize(src);
    for (const tok of toks) {
      if (tok.kind !== 'string') continue;
      const owner = ownedKeys.get(tok.value);
      if (!owner || owner === fileOwner) continue;
      const key = `${relFile} -> ${tok.value}`;
      findings.push({
        file: relFile,
        line: tok.line,
        plugin: owner,
        value: tok.value,
        key,
        reason: `references plugin '${owner}' i18n key '${tok.value}' outside web/src/plugins/${owner}/`,
      });
    }
  }

  const allowed = known ?? loadAllowlist(root, CORE_I18N_ALLOWLIST).keys;
  const reconciled = reconcileAllowlist(
    allowed,
    findings.map((f) => f.key),
  );
  const unexpectedSet = new Set(reconciled.unexpected);
  return {
    files,
    findings,
    violations: findings.filter((f) => unexpectedSet.has(f.key)),
    stale: reconciled.stale,
    allowlistedCount: reconciled.matched.length,
  };
}

/** Extracts all class names appearing in CSS selectors of `cssText`. */
export function extractCssSelectorClasses(cssText: string): string[] {
  const clean = cssText.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(['"])(?:\\.|(?!\1).)*\1/g, '""');
  const out: string[] = [];
  for (const m of clean.matchAll(/([^{};]*)\{/g)) {
    if (m[1]!.trim().startsWith('@')) continue;
    for (const k of m[1]!.matchAll(/\.(-?[_a-zA-Z][\w-]*)/g)) out.push(k[1]!);
  }
  return out;
}

/** Computes plugin CSS prefix ownership from `web/src/**\/*.css` and `mobile/src/**\/*.css`:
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

  for (const coreRoot of CORE_ROOTS) {
    for (const absFile of collectSourceFiles(resolve(root, coreRoot), /\.css$/)) {
      const rel = relative(root, absFile).replaceAll('\\', '/');
      if (THEME_OVERRIDE_SHEETS.has(rel)) continue;
      const classes = extractCssSelectorClasses(readFileSync(absFile, 'utf8'));
      const pm = rel.match(/^web\/src\/plugins\/([^/]+)\//);
      if (pm && pm[1] !== PLATFORM_DIR) {
        for (const c of classes) {
          if (!pluginCss.has(c)) pluginCss.set(c, new Set());
          pluginCss.get(c)!.add(pm[1]!);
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

function isInsideDomSelectorCall(toks: Token[], strIdx: number): boolean {
  let depth = 0;
  for (let k = strIdx - 1; k >= Math.max(0, strIdx - 16); k--) {
    const t = toks[k]!;
    if (t.kind === 'punct' && t.value === ')') depth++;
    else if (t.kind === 'punct' && t.value === '(') {
      if (depth === 0) {
        const fn = toks[k - 1];
        if (fn?.kind === 'ident' && DOM_SELECTOR_FNS.has(fn.value)) return true;
        // Handle generic `querySelector<HTMLElement>('...')`
        if (fn?.kind === 'punct' && fn.value === '>') {
          let angle = 1;
          for (let g = k - 2; g >= Math.max(0, k - 12); g--) {
            if (toks[g]?.kind === 'punct' && toks[g]?.value === '>') angle++;
            else if (toks[g]?.kind === 'punct' && toks[g]?.value === '<') {
              angle--;
              if (angle === 0) {
                const gfn = toks[g - 1];
                return gfn?.kind === 'ident' && DOM_SELECTOR_FNS.has(gfn.value);
              }
            }
          }
        }
        return false;
      }
      depth--;
    }
  }
  return false;
}

/** Returns the owning plugin of `cls` if `cls` belongs exclusively to a plugin CSS prefix. */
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

/** Checks Rule 3b: no core module or other plugin may reference a plugin's owned
 * CSS class prefix via selectors (`.pdf-next`), `classList.*`, or `className`. */
export function checkPluginCssBoundaries(root: string, known?: ReadonlySet<string>): StringBoundaryReport {
  const pluginIds = discoverPluginIds(root);
  const { prefixOwners, pluginDefinedClasses, coreCssClasses, multiPluginClasses } = collectPluginCssOwnership(root, pluginIds);
  const findings: StringViolation[] = [];
  let files = 0;

  for (const coreRoot of CORE_ROOTS) {
    for (const absFile of collectSourceFiles(resolve(root, coreRoot))) {
      const relFile = relative(root, absFile).replaceAll('\\', '/');
      if (isTestFile(relFile)) continue;
      files++;

      const pm = relFile.match(/^web\/src\/plugins\/([^/]+)\//);
      const fileOwner = pm && pm[1] !== PLATFORM_DIR ? pm[1] : undefined;
      const toks = tokenize(readFileSync(absFile, 'utf8'));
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
          reason: `references plugin '${owner}' CSS class '${cls}' via ${how} outside web/src/plugins/${owner}/`,
        });
      };

      for (let i = 0; i < toks.length; i++) {
        const tok = toks[i]!;
        if (tok.kind !== 'string' && tok.kind !== 'template') continue;

        // 1. Selector `.cls` inside string or template literal (e.g. `.pdf-next`, `.git-row`).
        //    To avoid false positives on dotfiles like `.git-blame-ignore-revs`, require
        //    either that `cls` is actually defined in a plugin stylesheet OR that the string
        //    is passed to a DOM selector API (`querySelector`, `closest`, `matches`).
        const inSelectorApi = isInsideDomSelectorCall(toks, i);
        for (const m of tok.value.matchAll(/(?:^|[^A-Za-z0-9_-])\.([a-z][a-z0-9]*(?:-[a-z0-9]+)+)(?![A-Za-z0-9_-])/g)) {
          const cls = m[1]!;
          if (inSelectorApi || pluginDefinedClasses.has(cls)) {
            record(cls, tok.line, 'CSS selector');
          }
        }

        // 2. `classList.add/remove/toggle/contains('cls')`
        if (
          tok.kind === 'string' &&
          i >= 4 &&
          toks[i - 1]?.kind === 'punct' &&
          toks[i - 1]?.value === '(' &&
          toks[i - 2]?.kind === 'ident' &&
          ['add', 'remove', 'toggle', 'contains'].includes(toks[i - 2]!.value) &&
          toks[i - 3]?.kind === 'punct' &&
          toks[i - 3]?.value === '.' &&
          toks[i - 4]?.kind === 'ident' &&
          toks[i - 4]?.value === 'classList'
        ) {
          record(tok.value, tok.line, `classList.${toks[i - 2]!.value}`);
        }

        // 3. `className="..."` / `className: "..."` / `className={...}`
        if (
          i >= 2 &&
          toks[i - 1]?.kind === 'punct' &&
          (toks[i - 1]?.value === '=' || toks[i - 1]?.value === ':') &&
          toks[i - 2]?.kind === 'ident' &&
          toks[i - 2]?.value === 'className'
        ) {
          for (const word of tok.value.split(/\s+/)) {
            if (/^[a-z][a-z0-9]*(?:-[a-z0-9]+)+$/.test(word)) record(word, tok.line, 'className');
          }
        }
      }
    }
  }

  const allowed = known ?? loadAllowlist(root, CORE_CSS_ALLOWLIST).keys;
  const reconciled = reconcileAllowlist(
    allowed,
    findings.map((f) => f.key),
  );
  const unexpectedSet = new Set(reconciled.unexpected);
  return {
    files,
    findings,
    violations: findings.filter((f) => unexpectedSet.has(f.key)),
    stale: reconciled.stale,
    allowlistedCount: reconciled.matched.length,
  };
}

const isTok = (t: Token | undefined, kind: Token['kind'], value?: string): boolean =>
  t !== undefined && t.kind === kind && (value === undefined || t.value === value);

/** Checks Rule 3c: core code (`web/src` outside `plugins/`, `mobile/src`) must
 * not hardcode plugin IDs in plugin-host calls, `plugin === '<id>'` checks,
 * `{ plugin: '<id>' }` literals, or `'plugins.<id>.enabled'` setting keys. */
export function checkCorePluginIds(root: string, known?: ReadonlySet<string>): StringBoundaryReport {
  const pluginIds = new Set(discoverPluginIds(root));
  const findings: StringViolation[] = [];
  let files = 0;

  for (const coreRoot of CORE_ROOTS) {
    for (const absFile of collectSourceFiles(resolve(root, coreRoot))) {
      const relFile = relative(root, absFile).replaceAll('\\', '/');
      if (relFile.startsWith(`${PLUGINS_REL_ROOT}/`) || isTestFile(relFile)) continue;
      files++;

      const toks = tokenize(readFileSync(absFile, 'utf8'));
      const n = toks.length;
      for (let i = 0; i < n; i++) {
        const tok = toks[i]!;
        if (tok.kind !== 'string') continue;
        const val = tok.value;

        let matchedPlugin: string | undefined;
        let context = '';

        // 1. `'plugins.<id>.enabled'` setting key literal
        const sm = val.match(/^plugins\.([a-z][a-z0-9]*)\.enabled$/);
        if (sm && pluginIds.has(sm[1]!)) {
          matchedPlugin = sm[1]!;
          context = `setting '${val}'`;
        } else if (pluginIds.has(val)) {
          // 2. Direct plugin API call: `usePluginOn('<id>')`, `isPluginOn('<id>')`, etc.
          if (isTok(toks[i - 1], 'punct', '(') && toks[i - 2]?.kind === 'ident' && PLUGIN_API_FNS.has(toks[i - 2]!.value)) {
            matchedPlugin = val;
            context = `${toks[i - 2]!.value}('${val}')`;
          } else if (
            // `canUsePlugin(caps, '<id>')` (2nd arg)
            isTok(toks[i - 1], 'punct', ',') &&
            toks[i - 2]?.kind === 'ident' &&
            isTok(toks[i - 3], 'punct', '(') &&
            isTok(toks[i - 4], 'ident', 'canUsePlugin')
          ) {
            matchedPlugin = val;
            context = `canUsePlugin(..., '${val}')`;
          } else {
            // 3. `plugin === '<id>'` / `plugin !== '<id>'` / `pluginId === '<id>'` / `'<id>' === x.plugin`
            const isPluginIdent = (t: Token | undefined) => isTok(t, 'ident', 'plugin') || isTok(t, 'ident', 'pluginId');
            const eqLeft =
              (isTok(toks[i - 1], 'punct', '=') &&
                isTok(toks[i - 2], 'punct', '=') &&
                isTok(toks[i - 3], 'punct', '=') &&
                isPluginIdent(toks[i - 4])) ||
              (isTok(toks[i - 1], 'punct', '=') &&
                isTok(toks[i - 2], 'punct', '=') &&
                isTok(toks[i - 3], 'punct', '!') &&
                isPluginIdent(toks[i - 4])) ||
              (isTok(toks[i - 1], 'punct', '=') && isTok(toks[i - 2], 'punct', '=') && isPluginIdent(toks[i - 3])) ||
              (isTok(toks[i - 1], 'punct', '=') && isTok(toks[i - 2], 'punct', '!') && isPluginIdent(toks[i - 3]));

            const eqRight =
              (isTok(toks[i + 1], 'punct', '=') &&
                isTok(toks[i + 2], 'punct', '=') &&
                isTok(toks[i + 3], 'punct', '=') &&
                (isPluginIdent(toks[i + 4]) || (isTok(toks[i + 5], 'punct', '.') && isPluginIdent(toks[i + 6])))) ||
              (isTok(toks[i + 1], 'punct', '!') &&
                isTok(toks[i + 2], 'punct', '=') &&
                isTok(toks[i + 3], 'punct', '=') &&
                (isPluginIdent(toks[i + 4]) || (isTok(toks[i + 5], 'punct', '.') && isPluginIdent(toks[i + 6]))));

            if (eqLeft || eqRight) {
              matchedPlugin = val;
              context = `plugin comparison with '${val}'`;
            } else if (isTok(toks[i - 1], 'punct', ':') && isPluginIdent(toks[i - 2])) {
              // 4. `{ plugin: '<id>' }` / `{ pluginId: '<id>' }`
              matchedPlugin = val;
              context = `${toks[i - 2]!.value}: '${val}'`;
            }
          }
        }

        if (!matchedPlugin) continue;
        const key = `${relFile} -> ${matchedPlugin}`;
        findings.push({
          file: relFile,
          line: tok.line,
          plugin: matchedPlugin,
          value: context,
          key,
          reason: `core hardcodes plugin id '${matchedPlugin}' (${context}; prefer a declarative PluginDef flag or platform service)`,
        });
      }
    }
  }

  const allowed = known ?? loadAllowlist(root, CORE_IDS_ALLOWLIST).keys;
  const reconciled = reconcileAllowlist(
    allowed,
    findings.map((f) => f.key),
  );
  const unexpectedSet = new Set(reconciled.unexpected);
  return {
    files,
    findings,
    violations: findings.filter((f) => unexpectedSet.has(f.key)),
    stale: reconciled.stale,
    allowlistedCount: reconciled.matched.length,
  };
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
  const chatPurity = checkSharedChatPurity(root);
  const i18n = checkPluginI18nBoundaries(root);
  const css = checkPluginCssBoundaries(root);
  const ids = checkCorePluginIds(root);

  for (const v of [...report.violations, ...core.violations, ...chatPurity.violations]) {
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
    chatPurity.violations.length +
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
