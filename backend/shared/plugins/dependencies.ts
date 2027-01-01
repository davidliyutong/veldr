import semver from 'semver';
import type { HubManifest } from './manifest.ts';
import type { DependencyProblem, PluginRequirement, SourcePackage } from '../../../packages/hub-contract/src/plugins.ts';

interface Descriptor extends PluginRequirement {
  hub?: { requires?: readonly string[] };
}

// A linked service has no release version. A ZIP can depend on its
// presence, but cannot impose an independent version on the application.
export function requirements(m: Descriptor): Record<string, string> {
  return { ...Object.fromEntries((m.hub?.requires ?? []).map((id) => [id, '*'])), ...m.dependencies };
}

export function packageHost(m: Descriptor & { hub?: HubManifest }, workspace: boolean) {
  return {
    ...(workspace ? m.hub : { toggle: false as const, reload: false }),
    host: 'extension' as const,
    requires: Object.keys(requirements(m)),
  };
}

export function uiRequirements(m: Descriptor & { uiRequires?: readonly string[] }) {
  return [...new Set([...(m.uiRequires ?? []), ...Object.keys(requirements(m))])];
}

export function accepts(range: string, version?: string) {
  return version === undefined ? range === '*' : semver.satisfies(version, range);
}

export function validateDistribution(entries: readonly (Descriptor & { api?: string; defaultInstall?: boolean })[]) {
  const available = new Map(entries.map((m) => [m.id, m]));
  for (const m of entries) {
    if (!m.api && (m.defaultInstall !== undefined || m.dependencies)) throw Error('ZIP project required: ' + m.id);
    for (const [id, range] of Object.entries(requirements(m))) {
      const dep = available.get(id);
      if (!dep || (!dep.api && !dep.hub) || !accepts(range, dep.version))
        throw Error('unsatisfied plugin dependency: ' + m.id + ' -> ' + id + '@' + range);
      if ((!m.api || m.defaultInstall) && dep.api && !dep.defaultInstall)
        throw Error('required plugin must declare defaultInstall: ' + m.id + ' -> ' + id);
    }
  }
}

export function byPreference(a: SourcePackage, b: SourcePackage) {
  // An extra directory must never shadow a compatible application release.
  // Stable sorting preserves the user's directory order for version ties.
  return Number(b.source === 'builtin') - Number(a.source === 'builtin') || semver.rcompare(a.version, b.version);
}

type Graph = ReadonlyMap<string, PluginRequirement>;

// Check every changed edge, including reverse requirements on a replacement.
// An unrelated, already broken install must not prevent repair or removal.
export function dependencyProblem(graph: Graph, changed: ReadonlySet<string>, consumers = changed): DependencyProblem | undefined {
  for (const m of graph.values()) {
    for (const [id, range] of Object.entries(m.dependencies ?? {})) {
      if (!consumers.has(m.id) && !changed.has(id)) continue;
      const provider = graph.get(id);
      if (!provider) return { kind: changed.has(id) ? 'required' : 'missing', consumer: m.id, id, range };
      if (!accepts(range, provider.version)) return { kind: 'version', consumer: m.id, id, range, version: provider.version };
    }
  }
}

// Only fill holes. Upgrading an installed provider is a separate, reviewed
// operation. Try other compatible releases when two branches of a diamond
// constrain a shared provider differently.
export function resolveDependencies<T extends SourcePackage>(
  root: PluginRequirement,
  installed: Graph,
  candidates: readonly T[],
  reserved: ReadonlySet<string>,
  selected: readonly T[] = [],
): { add: T[] } | { problem: DependencyProblem } {
  const graph = new Map(installed);
  graph.set(root.id, root);
  for (const item of selected) graph.set(item.id, item);
  const roots = [root.id, ...selected.map((p) => p.id)];
  const changed = new Set(roots);
  const choices = new Map<string, T[]>();
  for (const item of [...candidates].sort(byPreference)) {
    const list = choices.get(item.id) ?? [];
    list.push(item);
    choices.set(item.id, list);
  }
  const add: T[] = [...selected];
  let attempts = 0;
  function resolve(): DependencyProblem | undefined {
    const visited = new Set<string>();
    const stack = new Set<string>();
    const visit = (id: string): DependencyProblem | undefined => {
      if (visited.has(id)) return;
      stack.add(id);
      const m = graph.get(id);
      for (const dep of Object.keys(m?.dependencies ?? {})) {
        if (stack.has(dep)) return { kind: 'cycle', consumer: id, id: dep };
        const nested = visit(dep);
        if (nested) return nested;
      }
      stack.delete(id);
      visited.add(id);
    };
    for (const id of roots) {
      const cycle = visit(id);
      if (cycle) return cycle;
    }
    const problem = dependencyProblem(graph, changed, visited);
    if (problem?.kind !== 'missing') return problem;
    const { id, range } = problem;
    if (reserved.has(id)) return { ...problem, kind: 'pending' };
    const available = choices.get(id);
    if (!available?.length) return problem;
    let failure: DependencyProblem = { ...problem, kind: 'version', version: available[0]!.version };
    for (const release of available) {
      if (!accepts(range, release.version)) continue;
      if (++attempts > 2048 || add.length >= 64) return { ...problem, kind: 'limit' };
      graph.set(id, release);
      changed.add(id);
      add.push(release);
      const nested = resolve();
      if (!nested) return;
      if (nested.kind === 'limit') return nested;
      failure = nested;
      add.pop();
      graph.delete(id);
      changed.delete(id);
    }
    return failure;
  }
  const problem = resolve();
  return problem ? { problem } : { add };
}
