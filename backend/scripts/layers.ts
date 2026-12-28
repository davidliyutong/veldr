// Follow real backend-relative paths, including sibling plugin packages.
// Fixtures may use the host that assembles them. Production imports of
// fixtures, the UI and later layers are forbidden.
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, posix, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { pluginClientSource, pluginDesktopSource } from '../../scripts/lib/workspace.mts';
import { BACKEND_ALIASES, extractImports, isBackendTest as isTest, type ImportRef } from './import-graph.ts';

const DEFAULT_REPO_ROOT = resolve(dirname(import.meta.path), '../..');

/** The layers in order: each imports only from those before it. */
export const LAYERS = ['shared', 'kernel', 'machine', 'plugin-api', '../plugins', 'hosts'] as const;
type Layer = (typeof LAYERS)[number];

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
const NATIVE = 'shared/native/';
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
    // L0 may bind its native transport directly.
    if (['rtc.ts', 'wss.ts', 'native.ts'].some((name) => file === TRANSPORTS + name) && to.startsWith(NATIVE)) return;
    return 'hublink transports depend only on L0';
  }
  if (!file.startsWith(LINK)) return;
  const source = file.slice(LINK.length, -3);
  const peer = to.startsWith(LINK) ? to.slice(LINK.length) : undefined;
  if (source === 'index' && (peer || to.startsWith(TRANSPORTS))) return;
  if (source === 'nativeSession' && (to.startsWith(NATIVE) || (peer && peer !== 'index'))) return;
  if (source === 'rtcSession' && (to.startsWith(NATIVE) || to === TRANSPORTS + 'rtc' || (peer && peer !== 'index'))) return;
  if (source === 'ssh' && [TRANSPORTS + 'native', NATIVE + 'dial', 'shared/lib/brand', 'shared/lib/bunenv'].includes(to)) return;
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

// Cross-plugin edges depend on the importing side and the provider's
// declared exports. hub-boundaries.ts follows those all the way through.
export function checkLayers(backend: string): LayerReport {
  const violations: LayerViolation[] = [];
  const files = LAYERS.flatMap((layer) => sourceFiles(join(backend, layer), layer))
    .filter((file) => {
      const repoPath = file.replace(/^\.\.\//, '');
      return !isTest(file) && !pluginClientSource(repoPath) && !pluginDesktopSource(repoPath);
    })
    .sort();
  for (const file of files) {
    const from = layerOf(file)!;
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
      if (reason) violations.push({ file, line: ref.line, specifier: ref.specifier, target, reason });
    }
  }
  return { files: files.length, violations };
}

/** Native dependencies are directional even behind platform-specific Cargo
 * sections. The host composes service owners, without depending on the
 * implementation of a particular machine service or a plugin. */
export function nativeLayerViolations(root: string): string[] {
  const allowed: Record<string, string[]> = {
    'hub-network': ['host-rpc', 'device-registry'],
    'device-registry': ['host-rpc'],
    host: ['hub-network', 'host-rpc', 'device-registry', 'machine-services', 'machine-sys'],
    'machine-services': ['machine-io', 'machine-sys', 'terminal-service', 'package-store'],
    'terminal-service': ['machine-io', 'machine-sys'],
    'package-store': ['machine-io', 'machine-sys'],
    'machine-io': ['machine-sys'],
    'native-addon': ['machine-io', 'machine-sys', 'device-registry'],
  };
  const errors: string[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const owner = entry.name;
    const dir = join(root, owner);
    type Dependencies = { dependencies?: Record<string, string | { path?: string }> };
    const manifest = Bun.TOML.parse(readFileSync(join(dir, 'Cargo.toml'), 'utf8')) as Dependencies & {
      target?: Record<string, Dependencies>;
    };
    for (const table of [manifest, ...Object.values(manifest.target ?? {})]) {
      for (const dep of Object.values(table.dependencies ?? {})) {
        if (typeof dep === 'string' || !dep.path) continue;
        const path = resolve(dir, dep.path);
        const name = posix.basename(path.replaceAll('\\', '/'));
        const net =
          name.startsWith('net-') &&
          (owner.startsWith('net-') || ['hub-network', 'host', 'native-addon', 'machine-services'].includes(owner));
        if (dirname(path) !== resolve(root) || (!net && !allowed[owner]?.includes(name))) errors.push(owner + ' -> ' + dep.path);
      }
    }
  }
  return errors;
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
  console.log('layers: checked ' + report.files + ' files (' + report.violations.length + ' violations)');
  const native = nativeLayerViolations(join(root, 'native/rust/crates'));
  for (const edge of native) console.error('forbidden native dependency ' + edge);
  if (report.violations.length || native.length) process.exitCode = 1;
}
