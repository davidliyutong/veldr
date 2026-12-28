// Read-only reference data discovery. Declarations can select existing local
// test files, never executable commands, credentials or network destinations.
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { join, posix } from 'node:path';
import {
  REPO_BACKEND_ALIASES,
  extractImports,
  literal,
  parseSource,
  propertyName,
  resolveTsSpecifier,
  type SourceNode,
} from '../backend/scripts/import-graph.ts';
import { datasetDeclarations } from '../backend/scripts/datasets.ts';
import { inventorySources, inventoryTest } from './dev-sources.ts';
import { backendSource } from './lib/workspace.mts';
import { REPO_ROOT } from './lib/runner-utils.ts';

const NON_TS_DATASET_GLOBS = [
  'scripts/*.sh',
  'native/scripts/*.sh',
  'native/scripts/toolchains.env',
  '.github/workflows/*.yml',
  'cloud/wrangler.toml',
  'mobile/wrangler.toml',
  'site/wrangler.jsonc',
];

function normalizeSnapshotCandidate(raw: string, fromFile: string, snapshots: ReadonlyMap<string, string>): string | undefined {
  const cleaned = raw.trim().replaceAll('\\', '/').split(/[?#]/)[0]!;
  if (!cleaned || /\s/.test(cleaned)) return undefined;
  const stripped = cleaned.replace(/^\/+/, '');
  if (snapshots.has(stripped)) return stripped;
  const rel = posix.normalize(posix.join(posix.dirname(fromFile), cleaned)).replace(/^\/+/, '');
  if (snapshots.has(rel)) return rel;
  const embedded = /(?:^|\/)((?:spec\/datasets|plugins\/[a-z][a-z0-9]*\/data)\/[^\s"'`]+)$/.exec(cleaned)?.[1];
  if (embedded) {
    const norm = posix.normalize(embedded);
    if (snapshots.has(norm)) return norm;
  }
  return undefined;
}

/** Inspects a single AST node for literal filesystem/path references to declared dataset snapshots. */
function inspectSnapshotPathNode(
  node: SourceNode,
  file: string,
  snapshots: ReadonlyMap<string, string>,
): { line: number; target: string } | undefined {
  if (node.type === 'CallExpression') {
    const callee = propertyName(node.callee);
    if (callee === 'join' || callee === 'resolve') {
      const parts: string[] = [];
      for (const arg of node.arguments) {
        const val = literal(arg);
        if (val !== undefined) parts.push(val);
      }
      if (parts.length > 0) {
        const target = normalizeSnapshotCandidate(posix.join(...parts), file, snapshots);
        if (target) return { line: node.loc?.start.line ?? 1, target };
      }
    }
  }
  const raw =
    node.type === 'StringLiteral'
      ? node.value
      : node.type === 'TemplateLiteral' && node.expressions.length === 0
        ? (node.quasis[0]?.value.cooked ?? undefined)
        : undefined;
  if (!raw) return undefined;
  const target = normalizeSnapshotCandidate(raw, file, snapshots);
  return target ? { line: node.loc?.start.line ?? 1, target } : undefined;
}

function scanNonTsSnapshotRefs(root: string, snapshots: ReadonlyMap<string, string>): void {
  if (snapshots.size === 0) return;
  const files = new Set<string>();
  for (const pattern of NON_TS_DATASET_GLOBS) {
    for (const match of new Bun.Glob(pattern).scanSync({ cwd: root })) {
      files.add(match.replaceAll('\\', '/'));
    }
  }
  const snapshotList = [...snapshots.keys()].sort();
  for (const file of [...files].sort()) {
    const abs = join(root, file);
    if (!existsSync(abs) || !lstatSync(abs).isFile()) continue;
    const lines = readFileSync(abs, 'utf8').split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i]!.trim();
      if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('//')) continue;
      for (const snap of snapshotList) {
        if (!trimmed.includes(snap)) continue;
        const owner = snapshots.get(snap)!;
        throw Error(`${file}:${i + 1} must use ${owner} instead of referencing ${snap} directly`);
      }
    }
  }
}

export function scanDatasets(base = REPO_ROOT) {
  const root = realpathSync(base);
  const entries = datasetDeclarations(root);
  const snapshots = new Map<string, string>();
  for (const { snapshot, owner } of entries) {
    if (!snapshot) continue;
    const path = join(root, snapshot);
    if (realpathSync(path) !== path || !lstatSync(path).isFile()) throw Error('Invalid snapshot ' + snapshot);
    if (snapshots.has(snapshot)) throw Error('Duplicate snapshot ' + snapshot);
    snapshots.set(snapshot, owner);
  }
  for (const pattern of ['spec/datasets/**/*.json', 'plugins/*/data/**/*.json']) {
    for (const name of new Bun.Glob(pattern).scanSync({ cwd: root, onlyFiles: false })) {
      const file = name.replaceAll('\\', '/');
      if (!snapshots.has(file) || !lstatSync(join(root, file)).isFile()) throw Error('Undeclared dataset snapshot ' + file);
    }
  }
  const unread = new Set(snapshots.keys());
  const files = inventorySources(root, ['backend/scripts', 'scripts', 'e2e', 'cloud/test']);
  const known = new Set([...files, ...unread]);
  const imports = new Map<string, Set<string>>();
  const reexports = new Set<string>();
  for (const file of files) {
    const source = readFileSync(join(root, file), 'utf8');
    const parsed = parseSource(source, file);
    const checkBypass = !inventoryTest(file) && !file.startsWith('e2e/');
    if (parsed.program.body.every((n) => n.type === 'ExportAllDeclaration' || (n.type === 'ExportNamedDeclaration' && n.source)))
      reexports.add(file);
    let bypass: { line: number; target: string } | undefined;
    for (const ref of extractImports(
      parsed,
      checkBypass ? (node) => (bypass ??= inspectSnapshotPathNode(node, file, snapshots)) : undefined,
    )) {
      const spec = ref.specifier.replaceAll('\\', '/');
      const target =
        resolveTsSpecifier(file, spec, known, backendSource(file) ? REPO_BACKEND_ALIASES : undefined) ??
        posix.normalize(spec.split(/[?#]/)[0]!).replace(/^\/+/, '');
      if (checkBypass && !ref.typeOnly && known.has(target)) {
        let callers = imports.get(target);
        if (!callers) imports.set(target, (callers = new Set()));
        callers.add(file);
      }
      const owner = snapshots.get(target);
      if (!owner) continue;
      if (file !== owner) throw Error(file + ':' + ref.line + ' must import ' + owner + ' instead of ' + target);
      if (!ref.typeOnly) unread.delete(target);
    }
    if (bypass) {
      const owner = snapshots.get(bypass.target)!;
      if (file !== owner) throw Error(file + ':' + bypass.line + ' must import ' + owner + ' instead of ' + bypass.target);
    }
  }
  scanNonTsSnapshotRefs(root, snapshots);
  if (unread.size) throw Error('Missing owner import for ' + [...unread].join(', '));
  // Follow re-export-only modules, including the plugin API, without
  // attributing all of a consumer's own callers to the dataset.
  for (const row of entries) {
    const targets = new Set([row.owner]);
    const consumers = new Set<string>();
    for (const target of targets)
      for (const file of imports.get(target) ?? []) {
        if (file === row.owner) continue;
        consumers.add(file);
        if (reexports.has(file)) targets.add(file);
      }
    row.consumers.push(...[...consumers].sort());
  }
  return entries;
}

// A resolver reads the existing version source. A declaration cannot supply
// an import path or replace the maintenance request with a different URL.
const resolveVersion = new Map<string, () => Promise<{ version: string | null; candidate: string; sha256?: string }>>([
  ['provider-models', async () => ({ version: null, candidate: 'Authorized provider refresh only. No shared snapshot.' })],
  [
    'subscription-gates',
    async () => {
      const { COMPILED_SUBSCRIPTION_GATES, summarizeSubscriptionGates } = await import('../backend/shared/artifacts/descriptors.ts');
      const { oneShots } = await import('../backend/shared/agents/kinds.ts');
      const rows = oneShots()
        .map(
          ([kind, spec]) =>
            [
              kind,
              spec.isolation,
              COMPILED_SUBSCRIPTION_GATES[kind]?.minVersion ?? null,
              COMPILED_SUBSCRIPTION_GATES[kind]?.verified,
            ] as const,
        )
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      return {
        version: summarizeSubscriptionGates(COMPILED_SUBSCRIPTION_GATES),
        sha256: createHash('sha256').update(JSON.stringify(rows)).digest('hex'),
        candidate: 'Reviewed CLI compatibility and verified dependency manifest',
      };
    },
  ],
  [
    'model-catalog',
    async () => {
      const { compiledModelCatalogVersion } = await import('../backend/shared/artifacts/descriptors.ts');
      return { ...compiledModelCatalogVersion(), candidate: 'Verified dependency manifest or administrator override' };
    },
  ],
]);

export async function describeDatasets(id?: string, root = REPO_ROOT) {
  const rows = scanDatasets(root);
  for (const name of resolveVersion.keys()) if (!rows.some((row) => row.id === name)) throw Error('Missing dataset ' + name);
  if (id !== undefined && !resolveVersion.has(id)) throw Error('Unknown reference dataset');
  const result = [];
  for (const row of rows) {
    const resolver = resolveVersion.get(row.id);
    if (!resolver) throw Error('Missing version resolver for ' + row.id);
    if (id !== undefined && row.id !== id) continue;
    const resolved = await resolver();
    if ((row.scope === 'private') !== (resolved.version === null)) throw Error('Mismatched dataset scope ' + row.id);
    result.push({ ...row, ...resolved });
  }
  return result;
}

export async function describeDataset(id: string) {
  return (await describeDatasets(id))[0]!;
}

if (import.meta.main) {
  for (const row of await describeDatasets()) console.log(row.id, row.owner, row.consumers.length, 'direct consumers');
}
