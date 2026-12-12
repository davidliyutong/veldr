// The backend's layer order (backend/README.md), checked over the .ts
// files of its layers:
//
//   - each layer imports only from the layers before it: shared/, kernel/,
//     machine/, features/, hosts/ (kernel/, shared/ and machine/ never
//     reach a feature or a host, a feature never a host), by alias
//     (#features/…) or by a relative path that lands there;
//   - a feature, which can be switched off, imports another only through
//     that feature's wire protocol (a protocol.ts) or for its types
//     (import type, export type), but for the deliberate foundations of
//     ALLOWED;
//   - hosts/common/ never imports feature-private wire protocols
//     (#shared/proto/hc/*, #shared/proto/chatproto/*), reaching terminals
//     and chats through their exported control APIs instead;
//   - hosts/bun/ never imports chat's machine internals
//     (#features/chat/machine/*), except the public oneshot runtime
//     (features/chat/machine/oneshot-runtime.ts) and the single worker
//     entrypoint hosts/bun/state-worker.ts ->
//     features/chat/machine/host/journal-worker.ts.
//
// Pre-existing cross-boundary imports are tracked in
// `spec/allowlists/backend-layers.json` under the shrink-only rule: an entry
// no longer found fails the check until it is removed.
// Tests and their helpers (*.test.ts, testing.ts, testdata/) are exempt:
// they hold a layer against what a later one composes (the kernel's route
// ownership against hosts/common/compose.ts, a feature's routes against
// the Bun host's responses). Generated files (*.gen.ts) are skipped.
//
// Usage:
//   bun backend/scripts/layers.ts --check
//   bun backend/scripts/layers.ts --check --root <repo-root>
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, posix, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { loadAllowlist, reconcileAllowlist } from './allowlists.ts';
import { extractImports as extractAllImports } from './import-graph.ts';

export const BACKEND_LAYERS_ALLOWLIST = 'backend-layers';

const DEFAULT_REPO_ROOT = resolve(dirname(import.meta.path), '../..');

/** The layers in order: each imports only from those before it. */
export const LAYERS = ['shared', 'kernel', 'machine', 'features', 'hosts'] as const;
type Layer = (typeof LAYERS)[number];

/** Imports of one feature by another that are deliberate: "from -> to": why. */
export const ALLOWED: Readonly<Record<string, string>> = {
  'ai -> providers': 'providers, always on, is the foundation every feature reaches models through: AI tasks are its purposes',
  'chat -> providers': 'providers, always on, is the foundation every feature reaches models through: chats with an agent are its purposes',
  'deps -> providers':
    'providers, always on, is the foundation every feature reaches models through: the Dependency Doctor reports its status',
};

/** Loads the shrink-only allowlist of known backend layer violations from
 * `spec/allowlists/backend-layers.json`. */
export function loadKnownLayerImports(repoRoot: string = DEFAULT_REPO_ROOT): readonly string[] {
  return [...loadAllowlist(repoRoot, BACKEND_LAYERS_ALLOWLIST).keys];
}

/** Pre-existing cross-boundary imports loaded from `spec/allowlists/backend-layers.json`. */
export const KNOWN: readonly string[] = loadKnownLayerImports(DEFAULT_REPO_ROOT);

/** Feature-private wire protocol prefixes forbidden from hosts/common/. */
const HOST_COMMON_FORBIDDEN_PROTOS = ['shared/proto/hc', 'shared/proto/chatproto'] as const;
/** Chat machine modules that hosts/bun/ may import directly. */
const HOST_BUN_CHAT_MACHINE_ALLOWED = new Set(['features/chat/machine/oneshot-runtime.ts']);
/** Single worker-entrypoint exception for hosts/bun/ -> chat host internals. */
const HOST_BUN_CHAT_INTERNAL_EXCEPTIONS = new Set(['hosts/bun/state-worker.ts -> features/chat/machine/host/journal-worker.ts']);

export interface ImportRef {
  specifier: string;
  line: number;
  /** Erased when compiled: import type, export type, or import('…') in a
   * type's place. */
  typeOnly: boolean;
}

export interface LayerViolation {
  /** The importing file, in backend/. */
  file: string;
  line: number;
  specifier: string;
  /** What it resolves to, in backend/. */
  target: string;
  reason: string;
}

export interface LayerReport {
  files: number;
  violations: LayerViolation[];
  /** Allowlisted entries no longer found. */
  stale: string[];
  allowlistedCount: number;
}

/** The modules a TypeScript source imports or re-exports, statically or
 * with import(), each with its line and whether it is for types only. An
 * import of named types alone (import { type A }) still loads the module
 * under verbatimModuleSyntax, so it is no type-only import. */
export function extractImports(src: string): ImportRef[] {
  return extractAllImports(src).map(({ specifier, line, typeOnly }) => ({ specifier, line, typeOnly }));
}

/** What spec, imported by file (both in backend/), names in backend/:
 * undefined for a package or a Node module. */
function resolveSpecifier(file: string, spec: string): string | undefined {
  for (const layer of LAYERS) if (spec.startsWith(`#${layer}/`)) return posix.normalize(`${layer}/${spec.slice(layer.length + 2)}`);
  if (spec.startsWith('./') || spec.startsWith('../')) return posix.normalize(posix.join(posix.dirname(file), spec));
  return undefined;
}

const layerOf = (p: string): Layer | undefined => LAYERS.find((l) => p.startsWith(`${l}/`));

/** Tests and their helpers. */
export const isTest = (p: string): boolean =>
  p.endsWith('.test.ts') || posix.basename(p) === 'testing.ts' || p.split('/').includes('testdata');

function sourceFiles(dir: string, rel: string): string[] {
  const out: string[] = [];
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    if (e.name === 'node_modules') continue;
    const r = `${rel}/${e.name}`;
    if (e.isDirectory()) out.push(...sourceFiles(join(dir, e.name), r));
    else if (e.name.endsWith('.ts') && !e.name.endsWith('.gen.ts') && !e.name.endsWith('.d.ts')) out.push(r);
  }
  return out;
}

/** Checks the .ts files of backend's layers (backend: the backend
 * directory) against the order, with ALLOWED and `spec/allowlists/backend-layers.json`
 * unless overridden in `o`. */
export function checkLayers(
  backend: string,
  o: { allowed?: Readonly<Record<string, string>>; known?: readonly string[] } = {},
): LayerReport {
  const allowed = o.allowed ?? ALLOWED;
  const known = o.known ?? loadKnownLayerImports(resolve(backend, '..'));
  const foundKeys = new Set<string>();
  const allFindings: Array<LayerViolation & { key: string }> = [];
  const files = LAYERS.flatMap((l) => sourceFiles(join(backend, l), l)).sort();
  for (const file of files) {
    if (isTest(file)) continue;
    const from = layerOf(file)!;
    const feature = from === 'features' ? file.split('/')[1] : undefined;
    for (const ref of extractImports(readFileSync(join(backend, file), 'utf8'))) {
      const target = resolveSpecifier(file, ref.specifier);
      const to = target && layerOf(target);
      if (!target || !to) continue;
      let reason: string | undefined;
      if (LAYERS.indexOf(to) > LAYERS.indexOf(from)) {
        reason = `${from}/ imports ${to}/: a layer imports only the layers before it (${LAYERS.join(', ')})`;
      } else if (feature && to === 'features') {
        const other = target.split('/')[1];
        if (other !== feature && !ref.typeOnly && posix.basename(target) !== 'protocol.ts' && !allowed[`${feature} -> ${other}`])
          reason = `feature ${feature} imports feature ${other} outside its protocol.ts (only types, or ALLOWED)`;
      } else if (file.startsWith('hosts/common/') && HOST_COMMON_FORBIDDEN_PROTOS.some((p) => target === p || target.startsWith(`${p}/`))) {
        reason = 'hosts/common/ imports feature-private wire protocol (use the feature’s exported control API instead)';
      } else if (
        file.startsWith('hosts/bun/') &&
        target.startsWith('features/chat/machine/') &&
        !HOST_BUN_CHAT_MACHINE_ALLOWED.has(target) &&
        !HOST_BUN_CHAT_INTERNAL_EXCEPTIONS.has(`${file} -> ${target}`)
      ) {
        reason = 'hosts/bun/ imports chat machine internals (use features/chat/machine/oneshot-runtime.ts instead)';
      }
      if (!reason) continue;
      const key = `${file} -> ${target}`;
      foundKeys.add(key);
      allFindings.push({ file, line: ref.line, specifier: ref.specifier, target, reason, key });
    }
  }
  const reconciled = reconcileAllowlist(known, foundKeys);
  const unexpectedSet = new Set(reconciled.unexpected);
  const violations: LayerViolation[] = allFindings
    .filter((f) => unexpectedSet.has(f.key))
    .map(({ file, line, specifier, target, reason }) => ({ file, line, specifier, target, reason }));
  return {
    files: files.length,
    violations,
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
  const report = checkLayers(join(root, 'backend'));
  for (const v of report.violations) console.error(`backend/${v.file}:${v.line} -> ${v.specifier} (${v.reason})`);
  for (const k of report.stale) {
    console.error(`spec/allowlists/${BACKEND_LAYERS_ALLOWLIST}.json: "${k}" no longer occurs — remove it`);
  }
  if (report.violations.length > 0 || report.stale.length > 0) {
    console.error(
      `layers: ${report.violations.length} violation(s), ${report.stale.length} stale allowlist entr(ies) across ${report.files} files`,
    );
    process.exit(1);
  }
  console.log(`layers: checked ${report.files} files (0 violations, ${report.allowlistedCount} allowlisted)`);
}
