// Read-only reference data discovery. Declarations can select existing local
// test files, never executable commands, credentials or network destinations.
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { join, posix } from 'node:path';
import { REPO_BACKEND_ALIASES, extractImports, resolveTsSpecifier, parseSource } from '../backend/scripts/import-graph.ts';
import { datasetDeclarations } from '../backend/scripts/datasets.ts';
import { inventorySources, inventoryTest } from './dev-sources.ts';
import { backendSource } from './lib/workspace.mts';
import { REPO_ROOT } from './lib/runner-utils.ts';

export function scanDatasets(base = REPO_ROOT) {
  const root = realpathSync(base);
  const entries = datasetDeclarations(root);
  const owners = new Map(entries.map((row) => [row.owner, row]));
  const snapshots = new Map<string, string>();
  for (const { snapshot, owner } of entries) {
    if (!snapshot) continue;
    const path = join(root, snapshot);
    if (realpathSync(path) !== path || !lstatSync(path).isFile()) throw Error('Invalid snapshot ' + snapshot);
    if (snapshots.has(snapshot)) throw Error('Duplicate snapshot ' + snapshot);
    snapshots.set(snapshot, owner);
  }
  for (const name of new Bun.Glob('spec/{pricing,datasets}/**/*.json').scanSync({ cwd: root, onlyFiles: false })) {
    const file = name.replaceAll('\\', '/');
    if (!snapshots.has(file) || !lstatSync(join(root, file)).isFile()) throw Error('Undeclared dataset snapshot ' + file);
  }
  const unread = new Set(snapshots.keys());
  const known = new Set([...owners.keys(), ...unread]);
  for (const file of inventorySources(root, ['backend/scripts', 'scripts', 'e2e', 'extensions', 'cloud/test'])) {
    const source = readFileSync(join(root, file), 'utf8');
    for (const ref of extractImports(parseSource(source, file))) {
      const spec = ref.specifier.replaceAll('\\', '/');
      const target =
        resolveTsSpecifier(file, spec, known, backendSource(file) ? REPO_BACKEND_ALIASES : undefined) ??
        posix.normalize(spec.split(/[?#]/)[0]!).replace(/^\/+/, '');
      const consumer = owners.get(target);
      if (consumer && !ref.typeOnly && !inventoryTest(file) && !file.startsWith('e2e/') && !consumer.consumers.includes(file))
        consumer.consumers.push(file);
      const owner = snapshots.get(target);
      if (!owner) continue;
      if (file !== owner) throw Error(file + ':' + ref.line + ' must import ' + owner + ' instead of ' + target);
      if (!ref.typeOnly) unread.delete(target);
    }
  }
  if (unread.size) throw Error('Missing owner import for ' + [...unread].join(', '));
  for (const row of entries) row.consumers.sort();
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
    'pricing',
    async () => {
      const { PRICE_VERSION } = await import('../backend/shared/pricing/index.ts');
      const { LITELLM_URL } = await import('../backend/scripts/pricecheck.ts');
      return { version: PRICE_VERSION, candidate: LITELLM_URL };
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

export async function describeDatasets(id?: string) {
  const rows = scanDatasets();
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
