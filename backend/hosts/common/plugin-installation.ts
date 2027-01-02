import semver from 'semver';
import type { Trust } from '#shared/plugins/trust.ts';
import { digest, type Distribution } from '#shared/plugins/archive.ts';
import { dependencyProblem, requirements } from '#shared/plugins/dependencies.ts';
import type { PackageWrite, Installed } from '#shared/plugins/installed.ts';
import { Keybindings } from '#kernel/config/keybindings/index.ts';
import { Settings } from '#kernel/config/settings/index.ts';
import { PageRoutes } from '#kernel/pages.ts';
import { catalogOf, planChange, prepareCatalog, type CatalogEntry } from '#kernel/plugins/catalog.ts';
import { sdk } from './workbench-sdk.ts';
import { prepareService, packageEntry } from '#kernel/plugins/packages/entry.ts';
import { PackageFailure, describePackage } from '#kernel/plugins/packages/management.ts';
import type { DependencyProblem, PackageSpec, PluginRequirement, PackagePlan } from '../../../packages/hub-contract/src/plugins.ts';
import { extensionHost } from './extension-process.ts';
import { hostEvents, hostRoutes } from './host-declarations.ts';
import type { Candidate, Release } from './plugin-sources.ts';

export function graph(builtins: readonly CatalogEntry[], releases: ReadonlyMap<string, Distribution>) {
  const result = new Map<string, PluginRequirement>();
  for (const { manifest } of builtins) result.set(manifest.id, { id: manifest.id, dependencies: requirements(manifest) });
  for (const [id, dist] of releases) result.set(id, describePackage(dist));
  return result;
}

// A new publisher is authorized only through a verified official source.
// A ZIP or user directory can never assert its own key transition.
function signerAllowed(trust: Trust, previous: string | null | undefined, candidate: { signer?: string | null; source?: string }) {
  return (
    !previous ||
    candidate.signer === previous ||
    (trust.publishers.has(previous) &&
      candidate.signer === trust.signer &&
      (candidate.source === 'builtin' || candidate.source === 'registry'))
  );
}
export function updateIssue(
  trust: Trust,
  candidate: { version: string; signer?: string | null; source?: string },
  current?: { version: string; signer?: string | null },
) {
  if (!current) return;
  if (!signerAllowed(trust, current.signer, candidate)) return 'signer_changed' as const;
  if (!semver.gt(candidate.version, current.version)) return 'version' as const;
}

export function writeRelease({ dist, bytes, source }: Release): PackageWrite {
  const { id, version, hub } = dist.manifest;
  return { id, record: { id, version, archive: bytes, source, digest: dist.digest, signer: dist.signer, machineState: hub?.machineState } };
}

export function dependencyFailure(problem: DependencyProblem) {
  return new PackageFailure(
    'dependency',
    'plugin dependency ' +
      problem.kind +
      ': ' +
      problem.consumer +
      ' -> ' +
      problem.id +
      ('range' in problem ? '@' + problem.range + (problem.version ? ' (found ' + problem.version + ')' : '') : ''),
    problem,
  );
}

export function describePlan(root: PackageSpec, additions: readonly Candidate[], disabled: string[]): PackagePlan {
  const add = additions.map(({ open: _, ...release }) => release);
  const approval = !add.length ? root.digest : digest(Buffer.from(JSON.stringify([root.digest, ...add.map((p) => [p.source, p.digest])])));
  return { add, approval, disabled };
}

export function requireApproval(root: Release, plan: PackagePlan, review: { approval?: string; unsigned?: string }) {
  const { approval, add } = plan;
  const unsigned = !root.dist.signer || add.some((p) => !p.signer);
  if (
    (review.approval !== undefined && review.approval !== approval) ||
    (!unsigned && review.unsigned !== undefined && review.unsigned !== approval)
  )
    throw new PackageFailure('changed', 'plugin ZIP or its dependencies differ from the confirmed files');
  const confirm = add.length && !review.approval;
  if (!confirm && (!unsigned || review.unsigned === approval)) return;
  const lines = add.map(
    (p) =>
      p.id +
      '@' +
      p.version +
      ' source=' +
      JSON.stringify(p.source === 'builtin' ? p.source : p.location) +
      ' sha256=' +
      p.digest +
      ' signer=' +
      (p.signer ?? 'unsigned'),
  );
  if (lines.length) lines.unshift('Required plugins to install with ' + root.dist.manifest.id + ':');
  if (unsigned) lines.push('Unsigned plugin. It can run code with your account access. Verify the ZIPs before confirming.');
  lines.push(
    'Confirm with ' + [add.length && '--approve ' + approval, unsigned && '--allow-unsigned ' + approval].filter(Boolean).join(' '),
  );
  throw new PackageFailure(unsigned ? 'unsigned' : 'review', lines.join('\n'));
}

export function preflight(builtins: readonly CatalogEntry[], releases: ReadonlyMap<string, Distribution>) {
  const entries = [...builtins, ...[...releases.values()].map(packageEntry)];
  const { effective } = planChange(catalogOf(new Map()), undefined, { add: entries }, () => false);
  const channel = (owner: 'ui' | 'backend') => ({
    prepareRoutes(install: (routes: PageRoutes) => void) {
      const routes = new PageRoutes(owner);
      for (const event of hostEvents) {
        if (event.owner !== owner) continue;
        if (event.direction === 'out') routes.declareOutbound(event.type);
        else routes.on(event.type, () => {});
      }
      install(routes);
      return () => {};
    },
  });
  prepareCatalog(
    effective,
    {
      pages: channel('backend'),
      uiPages: channel('ui'),
      settings: new Settings(''),
      keybindings: new Keybindings('', { packages: true }),
    },
    () => ({ kind: 'off' }),
    { hostRoutes: () => [...hostRoutes] },
    extensionHost,
  );
}

// Only application-owned releases can follow a changed default. Resolve the
// whole proposed catalog first, so two defaults may advance in lockstep.
export async function selectDefaults(
  trust: Trust,
  defaults: readonly Candidate[],
  installed: readonly Installed[],
  reserved: ReadonlySet<string>,
  current: ReadonlyMap<string, Distribution>,
  builtins: readonly CatalogEntry[],
  report: (error: unknown) => void,
) {
  const proposed = new Map<string, Release>();
  for (const candidate of defaults) {
    const { id, version, digest } = candidate;
    if (reserved.has(id)) continue;
    const prior = installed.find((p) => p.id === id);
    if (
      prior &&
      (prior.source !== 'builtin' ||
        prior.digest === digest ||
        semver.lt(version, prior.version) ||
        (prior.signer && !semver.gt(version, prior.version)) ||
        !signerAllowed(trust, prior.signer, candidate))
    )
      continue;
    const release = await candidate.open();
    try {
      await prepareService(release.dist, sdk);
      proposed.set(id, release);
    } catch (error) {
      report(error);
    }
  }
  const selected = new Map(current);
  for (const [id, release] of proposed) selected.set(id, release.dist);
  while (proposed.size) {
    const problem = dependencyProblem(graph(builtins, selected), new Set(proposed.keys()));
    if (!problem) break;
    const id = proposed.has(problem.consumer) ? problem.consumer : problem.id;
    const before = current.get(id);
    if (before) selected.set(id, before);
    else selected.delete(id);
    proposed.delete(id);
    report(dependencyFailure(problem));
  }
  if (!proposed.size) return [];
  try {
    preflight(builtins, selected);
    return [...proposed.values()];
  } catch (error) {
    // A custom installation may occupy one new default's route or command.
    // Admit independent groups without separating a provider from an update
    // that needs its new version.
    if (proposed.size === 1) throw error;
    const accepted = new Map(current);
    const result: Release[] = [];
    const groups = new Map([...proposed.keys()].map((id) => [id, new Set([id])]));
    for (const { id, dependencies } of graph(builtins, selected).values()) {
      const group = groups.get(id);
      if (!group) continue;
      for (const dep of Object.keys(dependencies ?? {})) {
        for (const peer of groups.get(dep) ?? []) {
          group.add(peer);
          groups.set(peer, group);
        }
      }
    }
    for (const group of new Set(groups.values())) {
      const trial = new Map(accepted);
      for (const id of group) trial.set(id, proposed.get(id)!.dist);
      try {
        preflight(builtins, trial);
      } catch (conflict) {
        report(conflict);
        continue;
      }
      for (const id of group) {
        const release = proposed.get(id)!;
        result.push(release);
        accepted.set(id, release.dist);
      }
    }
    return result;
  }
}
