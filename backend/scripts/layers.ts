// Follow real backend-relative paths, including sibling plugin packages.
// Fixtures may use the host that assembles them. Production imports of
// fixtures, the UI and later layers are forbidden.
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, posix, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { pluginClientSource, pluginDesktopSource } from '../../scripts/lib/workspace.mts';
import { loadAllowlist, reconcileAllowlist } from './allowlists.ts';
import { BACKEND_ALIASES, extractImports, isBackendTest as isTest, type ImportRef } from './import-graph.ts';

export const BACKEND_LAYERS_ALLOWLIST = 'backend-layers';

const DEFAULT_REPO_ROOT = resolve(dirname(import.meta.path), '../..');

/** The layers in order: each imports only from those before it. */
export const LAYERS = ['shared', 'kernel', 'machine', '../plugins', 'hosts'] as const;
type Layer = (typeof LAYERS)[number];

/** Imports of one feature by another that are deliberate: "from -> to": why. */
export const ALLOWED: Readonly<Record<string, string>> = {
  'ai -> providers': 'providers, always on, is the foundation every feature reaches models through: AI tasks are its purposes',
  'chat -> providers': 'providers, always on, is the foundation every feature reaches models through: chats with an agent are its purposes',
  'deps -> providers':
    'providers, always on, is the foundation every feature reaches models through: the Dependency Doctor reports its status',
  'usage -> pricing':
    'pricing owns the canonical model price table, signed verification, and cost calculation used by usage hub and machine scans',
  'ai -> pricing': 'pricing owns the canonical model price table and cost calculation used by AI assistant runs',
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
const HOST_BUN_CHAT_MACHINE_ALLOWED = new Set(['../plugins/chat/machine/oneshot-runtime.ts']);
/** Single worker-entrypoint exception for hosts/bun/ -> chat host internals. */
const HOST_BUN_CHAT_INTERNAL_EXCEPTIONS = new Set(['hosts/bun/state-worker.ts -> ../plugins/chat/machine/host/journal-worker.ts']);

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

function resolveSpecifier(file: string, spec: string): string | undefined {
  if (spec.startsWith('./') || spec.startsWith('../')) {
    return posix.join(posix.dirname(file), spec).replace(/^\.\.\/backend\//, '');
  }
  for (const [prefix, base] of Object.entries(BACKEND_ALIASES)) {
    if (spec.startsWith(prefix)) return posix.join(base, spec.slice(prefix.length));
  }
  return undefined;
}

const layerOf = (p: string): Layer | undefined => LAYERS.find((l) => p.startsWith(`${l}/`));

const LINK = 'shared/proto/hublink/';
const TRANSPORTS = 'shared/proto/hublink-transports/';
const LENGTH_PREFIX = 'shared/proto/lengthPrefix';
const L0 = new Set(['framing', 'stdio', 'socket', 'ssh', 'memory', 'rtc', 'wss']);

// Check normalized paths so aliases, re-exports and nested bridge modules
// cannot bypass the boundary between portable sessions and concrete IO.
function linkViolation(file: string, target: string, ref: ImportRef): string | undefined {
  if (ref.specifier.startsWith('node:')) return;
  const to = target.replace(/\.[jt]s$/, '');
  if (file === LENGTH_PREFIX + '.ts') return 'length framing must be independent of transports';
  if (file.startsWith(TRANSPORTS)) {
    if (ref.specifier === 'ws' || to.startsWith(TRANSPORTS) || to === LINK + 'transport' || to === LENGTH_PREFIX) return;
    return 'hublink transports depend only on L0';
  }
  if (!file.startsWith(LINK)) return;
  const source = file.slice(LINK.length, -3);
  const peer = to.startsWith(LINK) ? to.slice(LINK.length) : undefined;
  if (source === 'index' && (peer || to.startsWith(TRANSPORTS))) return;
  if (source === 'ssh' && (to === 'shared/lib/brand' || to === 'shared/lib/bunenv')) return;
  if (source === 'transport' || L0.has(source)) {
    if (source !== 'transport' && (to === LENGTH_PREFIX || (peer && (L0.has(peer) || peer === 'transport')))) return;
    return 'hublink L0 must not import session or application code';
  }
  if (peer && peer !== 'index' && !L0.has(peer)) return;
  if (ref.typeOnly && source.startsWith('bridge/') && to === 'shared/proto/channel') return;
  return 'hublink L1+ must only depend on the transport interface and other L1+ modules';
}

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
  const files = LAYERS.flatMap((layer) => sourceFiles(join(backend, layer), layer))
    .filter((file) => {
      const repoPath = file.replace(/^\.\.\//, '');
      return !isTest(file) && !pluginClientSource(repoPath) && !pluginDesktopSource(repoPath);
    })
    .sort();
  for (const file of files) {
    const from = layerOf(file)!;
    const feature = from === '../plugins' ? file.split('/')[2] : undefined;
    for (const ref of extractImports(readFileSync(join(backend, file), 'utf8'))) {
      const resolved = resolveSpecifier(file, ref.specifier);
      const target = resolved ?? ref.specifier;
      const to = resolved && layerOf(resolved);
      let reason = linkViolation(file, target, ref);
      if (!reason && !to) continue;
      const pluginPath = target.slice('../'.length);
      if (isTest(target)) {
        reason = 'production code cannot depend on test fixtures';
      } else if (
        to === '../plugins' &&
        (pluginClientSource(pluginPath) || pluginClientSource(pluginPath + '.ts') || pluginDesktopSource(pluginPath))
      ) {
        reason = 'server modules cannot import a client or desktop plugin implementation';
      } else if (to && LAYERS.indexOf(to) > LAYERS.indexOf(from)) {
        reason = `${from}/ imports ${to}/: a layer imports only the layers before it (${LAYERS.join(', ')})`;
      } else if (feature && to === '../plugins') {
        const other = target.split('/')[2];
        if (other !== feature && !ref.typeOnly && posix.basename(target) !== 'protocol.ts' && !allowed[`${feature} -> ${other}`])
          reason = `feature ${feature} imports feature ${other} outside its protocol.ts (only types, or ALLOWED)`;
      } else if (file.startsWith('hosts/common/') && HOST_COMMON_FORBIDDEN_PROTOS.some((p) => target === p || target.startsWith(`${p}/`))) {
        reason = 'hosts/common/ imports feature-private wire protocol (use the feature’s exported control API instead)';
      } else if (
        file.startsWith('hosts/bun/') &&
        target.startsWith('../plugins/chat/machine/') &&
        !HOST_BUN_CHAT_MACHINE_ALLOWED.has(target) &&
        !HOST_BUN_CHAT_INTERNAL_EXCEPTIONS.has(`${file} -> ${target}`)
      ) {
        reason = 'hosts/bun/ imports chat machine internals (use ../plugins/chat/machine/oneshot-runtime.ts instead)';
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
  for (const v of report.violations) console.error(`${posix.join('backend', v.file)}:${v.line} -> ${v.specifier} (${v.reason})`);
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
