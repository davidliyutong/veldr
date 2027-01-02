#!/usr/bin/env bun
// Selects and runs only the unit tests affected by changed files across all packages.
//
// - Detects changed files from git (working tree: staged + unstaged + untracked;
//   falls back to branch diff against origin/main / main / HEAD~1 when clean;
//   or explicit --base <ref> / --files <list>).
// - Uses `vitest related --run` for renderer/, mobile/, and cloud/web/.
// - Uses the shared TypeScript import graph (`backend/scripts/import-graph.ts`)
//   for backend/, desktop/, site/, and cloud/, plus cross-package edge tracing
//   (shared contracts, client packages and backend modules). Files read
//   outside imports, including vectors and CSS, have separate triggers.
// - Falls back gracefully to full-suite execution when package configs, test
//   preloads/setups, or shared token/protocol registries change.
//
// Usage:
//   bun scripts/test-changed.ts
//   bun scripts/test-changed.ts --list
//   bun scripts/test-changed.ts --dry-run --base origin/main
//   bun scripts/test-changed.ts --files backend/kernel/http/body.ts,renderer/src/lib/docViewState.ts --list
import { existsSync, readdirSync, readFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, posix, relative, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { clientPackages } from './client-boundaries.mts';
import { grammarInput, grammarTest } from './test-inputs.ts';
import { SUITES } from './test-all.ts';
import { pluginDesktopTestFiles, pluginTestFiles, pluginUiTestFiles } from '../backend/scripts/hubtests.ts';
import {
  backendSource,
  hostExports,
  pluginBuild,
  pluginDesktopSource,
  rendererBuild,
  rendererSource as webSource,
  workspaceExports,
} from './lib/workspace.mts';
import { guidance, playgroundSource, pluginImpact, printGuidance } from './dev-guidance.ts';
import { datasetDeclarations, datasetInputs } from '../backend/scripts/datasets.ts';
import { isExternalSourcesNonTsInput } from '../backend/scripts/external-sources-inputs.ts';
import { REPO_BACKEND_ALIASES, affectedFiles, buildRuntimeImportGraph, type ImportGraph } from '../backend/scripts/import-graph.ts';
import {
  REPO_ROOT,
  buildTestEnv,
  desktopNameFromFile,
  formatDuration,
  parseCliOptions,
  parseCsvList,
  parseJUnitXml,
  renderTable,
  resolveBackendParallel,
  resolveNodeExe,
  resolveVitestCmd,
  toPkgRelPath,
} from './lib/runner-utils.ts';

export type ChangedSuiteId = 'backend' | 'packages' | 'web' | 'desktop' | 'site' | 'mobile' | 'cloud' | 'cloud-web' | 'scripts';

export interface SuiteSelection {
  suite: ChangedSuiteId;
  mode: 'full' | 'vitest-related' | 'targeted';
  reason: string;
  /** Repo-relative test files (for targeted runs or predicted list for vitest-related). */
  tests: string[];
  /** Repo-relative source/test inputs passed to `vitest related --run`. */
  relatedInputs?: string[];
  /** Extra test files to run alongside `vitest related` (e.g. fs-read tests like cssOwnership/vectors). */
  extraTests?: string[];
  allGrammars?: boolean;
}

export interface ChangedPlan {
  source: string;
  changedFiles: string[];
  plugins: ReturnType<typeof pluginImpact>;
  checks: ReturnType<typeof guidance>;
  selections: SuiteSelection[];
}

export interface ChangedE2EPlan {
  source: string;
  changedFiles: string[];
  mode: 'none' | 'targeted' | 'full';
  reason: string;
  specs: string[];
  headless: string[];
  plugins: ReturnType<typeof pluginImpact>;
}

function listHeadlessTests(root: string): string[] {
  const dir = resolve(root, 'e2e/headless');
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith('.test.ts'))
    .map((e) => `e2e/headless/${e.name}`)
    .sort();
}

function readCoveredPlugins(root: string, relPath: string): string[] {
  const full = resolve(root, relPath);
  if (!existsSync(full)) return [];
  const header = readFileSync(full, 'utf8').split('\n', 1)[0]?.trim() ?? '';
  const declared = /^\/\/ @covers-plugin ([a-z][a-z0-9]*(?: [a-z][a-z0-9]*)*)$/.exec(header)?.[1];
  return declared ? [...new Set(declared.split(' '))] : [];
}

// All other shared runtime inputs affect both suites. Keep each exception
// next to its target so a new package can never silently select nothing.
const packageScenarios: Record<string, string> = {
  terminal: 'plugins/terminals/tests/terminal.spec.ts',
  conversation: 'plugins/chat/tests/chat.spec.ts',
  'session-views': 'plugins/chat/tests/chat.spec.ts',
  ui: 'e2e/tests/core-interactions.spec.ts',
};

function isSharedRuntime(file: string): boolean {
  if (/(?:^|\/)(?:__tests__|testdata)\/|\.(?:test|spec)\.[cm]?[jt]sx?$|\.md$/.test(file)) return false;
  if (file.startsWith('packages/')) return !Object.hasOwn(packageScenarios, file.split('/')[1]!);
  return file.startsWith('renderer/src/') || (file.startsWith('backend/') && !file.startsWith('backend/scripts/'));
}

/** Computes the impacted Playwright `.spec.ts` and headless Bun `.test.ts`
 * E2E subset for `changedFiles`, reusing `dev-guidance.ts`'s `pluginImpact()`
 * and `@covers-plugin` mappings. */
export function planChangedE2E(changedFiles: string[], root = REPO_ROOT): ChangedE2EPlan {
  const existing = (rel: string) => existsSync(resolve(root, rel));
  const plugins = pluginImpact(changedFiles, root);
  if (changedFiles.length === 0) {
    return { source: '', changedFiles, mode: 'none', reason: 'no changed files', specs: [], headless: [], plugins };
  }

  const fullTrigger = changedFiles.find(
    (f) =>
      f === 'scripts/e2e.sh' ||
      f === 'scripts/e2e-stamp.ts' ||
      f === 'e2e/playwright.config.ts' ||
      f === 'e2e/sshd/Dockerfile' ||
      f.startsWith('e2e/sshd/') ||
      f.startsWith('e2e/fakes/') ||
      (f.startsWith('e2e/harness/') && !f.startsWith('e2e/harness/playground')) ||
      f === 'backend/scripts/build.ts' ||
      f === 'backend/scripts/host-package.ts' ||
      f === 'native/build.sh' ||
      f.startsWith('native/rust/') ||
      f.startsWith('native/termcore/') ||
      f.startsWith('native/veldr-holder/') ||
      f.startsWith('desktop/src/') ||
      isSharedRuntime(f),
  );
  if (fullTrigger) {
    return {
      source: '',
      changedFiles,
      mode: 'full',
      reason: `shared E2E/runtime infrastructure changed (${fullTrigger})`,
      specs: [],
      headless: listHeadlessTests(root),
      plugins,
    };
  }

  const specs = new Set<string>();
  const headless = new Set<string>();
  const pluginIds = new Set(plugins.map((p) => p.id));

  for (const plugin of plugins) {
    for (const s of plugin.scenarios) {
      if (existing(s)) specs.add(s);
    }
  }

  const allHeadless = listHeadlessTests(root);
  for (const h of allHeadless) {
    const covers = readCoveredPlugins(root, h);
    if (covers.some((id) => pluginIds.has(id))) headless.add(h);
    if (h === 'e2e/headless/nodes.test.ts' && pluginIds.has('machines')) headless.add(h);
    if (h === 'e2e/headless/quic.test.ts' && pluginIds.has('machines')) headless.add(h);
  }

  for (const file of changedFiles) {
    if (/^(?:e2e\/tests\/|plugins\/[^/]+\/tests\/)[^/]+\.spec\.ts$/.test(file) && existing(file)) {
      specs.add(file);
    }
    if (/^e2e\/headless\/[^/]+\.test\.ts$/.test(file) && existing(file)) {
      headless.add(file);
    }
    if (file === 'e2e/headless/harness.ts') {
      for (const h of allHeadless) headless.add(h);
    }
    if (file.startsWith('mobile/') && existing('e2e/tests/paired-mobile.spec.ts')) {
      specs.add('e2e/tests/paired-mobile.spec.ts');
    }
    if (file.startsWith('packages/')) {
      const spec = packageScenarios[file.split('/')[1]!];
      if (spec && existing(spec)) specs.add(spec);
    }
  }

  const specList = [...specs].sort();
  const headlessList = [...headless].sort();
  if (specList.length === 0 && headlessList.length === 0) {
    return {
      source: '',
      changedFiles,
      mode: 'none',
      reason: 'no impacted E2E specs',
      specs: [],
      headless: [],
      plugins,
    };
  }
  return {
    source: '',
    changedFiles,
    mode: 'targeted',
    reason: `impacted ${specList.length} Playwright spec(s) and ${headlessList.length} headless test(s)`,
    specs: specList,
    headless: headlessList,
    plugins,
  };
}

function runGit(args: string[], root: string): { ok: boolean; stdout: string } {
  const proc = Bun.spawnSync(['git', ...args], {
    cwd: root,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  return {
    ok: proc.exitCode === 0,
    stdout: new TextDecoder().decode(proc.stdout).replace(/\n$/, ''),
  };
}

function gitPaths(root: string, args: string[]) {
  const result = runGit(args, root);
  if (!result.ok) throw new Error('Cannot read Git changes');
  return result.stdout.split('\0').filter(Boolean);
}

function resolveAutoBase(root: string): string | undefined {
  const head = runGit(['rev-parse', 'HEAD'], root);
  if (!head.ok || !head.stdout) return undefined;
  for (const cand of ['origin/main', 'main', 'HEAD~1']) {
    const rev = runGit(['rev-parse', '--verify', `${cand}^{commit}`], root);
    if (rev.ok && rev.stdout && rev.stdout !== head.stdout) return cand;
  }
  return undefined;
}

export function detectChangedFiles(
  root: string,
  opts: { base?: string; explicitFiles?: string[] } = {},
): {
  source: string;
  files: string[];
} {
  if (opts.explicitFiles) {
    const norm = [...new Set(opts.explicitFiles.map((f) => f.trim().replaceAll('\\', '/').replace(/^\.\//, '')).filter(Boolean))].sort();
    if (norm.some((f) => /^(?:\/|[a-z]:|-)/i.test(f) || f.split('/').includes('..') || f.includes('\0')))
      throw new Error('Expected repository-relative files');
    return { source: 'explicit --files', files: norm };
  }

  const working = new Set<string>();
  for (const cmd of [
    ['diff', '--name-only', '--no-renames', '-z'],
    ['diff', '--cached', '--name-only', '--no-renames', '-z'],
    ['ls-files', '--others', '--exclude-standard', '-z'],
  ])
    for (const f of gitPaths(root, cmd)) working.add(f);

  if (opts.base !== undefined) {
    const revision = runGit(['rev-parse', '--verify', '--end-of-options', opts.base + '^{commit}'], root);
    if (!revision.ok || !/^[a-f0-9]{40,64}$/.test(revision.stdout)) throw new Error('Invalid baseline');
    const mb = runGit(['merge-base', revision.stdout, 'HEAD'], root);
    const baseCommit = mb.ok && mb.stdout ? mb.stdout : revision.stdout;
    const diff = gitPaths(root, ['diff', '--name-only', '--no-renames', '-z', baseCommit, 'HEAD', '--']);
    return {
      source: working.size > 0 ? `diff vs ${opts.base} + working tree` : `diff vs ${opts.base}`,
      files: [...new Set([...working, ...diff])].sort(),
    };
  }

  if (working.size > 0) {
    return {
      source: 'working tree (staged + unstaged + untracked)',
      files: [...working].sort(),
    };
  }

  const autoBase = resolveAutoBase(root);
  if (autoBase) {
    const mb = runGit(['merge-base', autoBase, 'HEAD'], root);
    const baseCommit = mb.ok && mb.stdout ? mb.stdout : autoBase;
    return {
      source: `branch diff vs ${autoBase}`,
      files: [...new Set(gitPaths(root, ['diff', '--name-only', '--no-renames', '-z', baseCommit, 'HEAD', '--']))].sort(),
    };
  }

  return { source: 'clean working tree (no base diff)', files: [] };
}

function isTsFile(p: string): boolean {
  return /\.(?:ts|tsx)$/.test(p) && !p.endsWith('.d.ts');
}

function isTestFile(p: string): boolean {
  return /\.test\.tsx?$/.test(p);
}

function walkTests(dir: string, root: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    let entries;
    try {
      entries = readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.name === 'node_modules' || e.name === 'dist' || e.name === '.git') continue;
      const full = join(d, e.name);
      if (e.isDirectory()) walk(full);
      else if (isTestFile(e.name)) out.push(relative(root, full).replaceAll('\\', '/'));
    }
  };
  walk(dir);
  return out.sort();
}

/** Finds tests in the closest directory up to `stopDir` that contains any `.test.ts(x)` file. */
function findNearestTests(repoRelFile: string, stopDirRel: string, root: string): string[] {
  let cur = posix.dirname(repoRelFile);
  while (cur && cur !== '.' && (cur === stopDirRel || cur.startsWith(`${stopDirRel}/`))) {
    const abs = resolve(root, cur);
    if (existsSync(abs)) {
      const tests = walkTests(abs, root).filter((t) => !t.endsWith('/integration.test.ts'));
      if (tests.length > 0) return tests;
    }
    if (cur === stopDirRel) break;
    cur = posix.dirname(cur);
  }
  return [];
}

/** Finds test files under `searchDirs` whose contents mention `needle` (for fs-read fixtures like spec/vectors). */
function findTestsReferencing(searchDirs: string[], needles: string[], root: string): string[] {
  const hits = new Set<string>();
  for (const dirRel of searchDirs) {
    for (const testRel of walkTests(resolve(root, dirRel), root)) {
      let src: string;
      try {
        src = readFileSync(resolve(root, testRel), 'utf8');
      } catch {
        continue;
      }
      if (needles.some((n) => src.includes(n))) hits.add(testRel);
    }
  }
  return [...hits].sort();
}

// A planner owns one immutable checkout snapshot. Callers comparing several
// changes can reuse it. A new invocation of the CLI always reads a fresh tree.
export function createTestPlanner(root = REPO_ROOT) {
  let graph: ImportGraph | undefined;
  const snapshot = () =>
    (graph ??= buildRuntimeImportGraph({
      rootDir: root,
      sourceRoots: ['backend', 'plugins', 'packages', 'renderer/src', 'desktop/src', 'mobile/src', 'cloud', 'site', 'scripts/__tests__'],
      workspace: new Map([...workspaceExports(root), ...hostExports(root, 'test')]),
      aliases: REPO_BACKEND_ALIASES,
      includeFile: testSource,
    }));
  return (files: string[]) => selectTests(files, root, snapshot);
}

export function planChangedTests(changedFiles: string[], root = REPO_ROOT) {
  return createTestPlanner(root)(changedFiles);
}

function backendTestSource(file: string) {
  return backendSource(file) || /^plugins\/[^/]+\/scripts\//.test(file);
}

function testSource(file: string) {
  return (
    backendTestSource(file) ||
    webSource(file) ||
    pluginDesktopSource(file) ||
    /^(?:desktop\/src|mobile\/src|site|cloud|scripts\/__tests__)\//.test(file)
  );
}

function selectTests(changedFiles: string[], root: string, snapshot: () => ImportGraph): ChangedPlan {
  const existing = (rel: string) => existsSync(resolve(root, rel));
  const changedSet = new Set(changedFiles);
  const selections: SuiteSelection[] = [];

  // Fixtures opened through the filesystem have no import edge.
  // A suite may load a whole directory of vectors with no individual filenames.
  const vectors = new Set<string>();
  for (const path of changedFiles) {
    if (!path.startsWith('spec/vectors/')) continue;
    const relative = path.slice('spec/vectors/'.length);
    const dir = relative.split('/')[0];
    if (!dir) continue;
    vectors.add(relative);
    vectors.add('vectors/' + dir);
  }
  const vectorReaders = new Set<string>();
  const vectorTests = (...dirs: string[]) => {
    const tests = vectors.size ? findTestsReferencing(dirs, [...vectors], root) : [];
    for (const test of tests) vectorReaders.add(test);
    return tests;
  };

  // Follow paths across projects once. Vitest expects inputs under its
  // own root, so pass the first local importer at each package boundary.
  const seeds = changedFiles.filter((file) => file.endsWith('.json') || (isTsFile(file) && testSource(file)));
  const affected = seeds.length ? affectedFiles(snapshot(), seeds) : new Set<string>();
  // Setups are injected by the runners and have no importing test files.
  // Follow their test helpers, stopping at ordinary application dependencies.
  function setupChange(entry: string) {
    if (!affected.has(entry)) return;
    const pending = new Set([entry]);
    for (const file of pending) {
      if (changedSet.has(file)) return file;
      for (const dep of snapshot().deps.get(file) ?? []) {
        if (affected.has(dep) && /\/(?:__tests__|testdata|test)\//.test(dep)) pending.add(dep);
      }
    }
  }

  const testsIn = (prefix: string) => [...affected].filter((path) => path.startsWith(prefix) && isTestFile(path));
  function clientTests(suite: 'mobile' | 'cloud-web', dir: string, extra: Set<string>) {
    const inputs = new Set(changedFiles.filter((file) => file.startsWith(dir) && existing(file)));
    for (const path of affected) {
      if (path.startsWith(dir)) continue;
      for (const importer of snapshot().importers.get(path) ?? []) {
        if (importer.startsWith(dir)) (isTestFile(importer) ? extra : inputs).add(importer);
      }
    }
    if (!inputs.size && !extra.size) return;
    selections.push({
      suite,
      mode: inputs.size ? 'vitest-related' : 'targeted',
      reason: inputs.size ? `vitest related (${inputs.size} input${inputs.size === 1 ? '' : 's'})` : 'shared fixtures',
      tests: [...new Set([...testsIn(dir), ...extra])].sort(),
      ...(inputs.size ? { relatedInputs: [...inputs].sort() } : {}),
      ...(extra.size ? { extraTests: [...extra].sort() } : {}),
    });
  }
  // A manifest selects its own feature tests. A second, unrelated UI
  // edit in the same diff must not pull in that feature's backend suite.
  const manifests = new Set(changedFiles.flatMap((path) => /^plugins\/([a-z][a-z0-9]*)\/manifest\.json$/.exec(path)?.slice(1) ?? []));
  const workspaceChanged = changedSet.has('scripts/lib/workspace.mts');
  const boundariesChanged = changedSet.has('scripts/client-boundaries.mts');
  const builtinsChanged =
    workspaceChanged ||
    changedFiles.some(
      (f) =>
        /^plugins\/[^/]+\/manifest\.json$/.test(f) || f === 'backend/scripts/contributions.ts' || f === 'backend/scripts/create-builtin.ts',
    );
  const changedBackendFiles = changedFiles.filter(backendTestSource);

  // --- 1. Backend ---
  const backendFullTrigger =
    setupChange('backend/shared/testdata/preload.ts') ??
    changedFiles.find(
      (f) =>
        f === 'backend/package.json' ||
        f === 'backend/bunfig.toml' ||
        f === 'backend/pnpm-lock.yaml' ||
        /^backend\/tsconfig[^/]*\.json$/.test(f) ||
        f === 'backend/shared/testdata/preload.ts',
    );

  if (backendFullTrigger) {
    selections.push({
      suite: 'backend',
      mode: 'full',
      reason: `shared config/preload changed (${backendFullTrigger})`,
      tests: [],
    });
  } else {
    const datasetSeeds = new Set<string>();
    const backendExtraTests = new Set<string>();
    if (workspaceChanged && existing('backend/scripts/state-references.test.ts'))
      backendExtraTests.add('backend/scripts/state-references.test.ts');
    if (builtinsChanged) {
      for (const t of [
        'backend/scripts/contributions.test.ts',
        'backend/kernel/config/keybindings/keybindings.test.ts',
        'backend/scripts/ownership.test.ts',
        'backend/scripts/plugin-boundaries.test.ts',
      ])
        if (existing(t)) backendExtraTests.add(t);
      for (const id of manifests) {
        for (const t of pluginTestFiles(root, id)) backendExtraTests.add(t);
      }
    }

    for (const f of changedBackendFiles) {
      const id = /^plugins\/([a-z][a-z0-9]*)\//.exec(f)?.[1];
      if (id && (!existing(f) || !isTsFile(f) || f.includes('/testdata/'))) {
        for (const t of pluginTestFiles(root, id)) if (!t.endsWith('/integration.test.ts')) backendExtraTests.add(t);
      } else if (!isTsFile(f) || !existing(f)) {
        for (const t of findNearestTests(f, 'backend', root)) backendExtraTests.add(t);
      }
    }

    if (changedFiles.some(isExternalSourcesNonTsInput) && existing('backend/scripts/external-sources.test.ts')) {
      backendExtraTests.add('backend/scripts/external-sources.test.ts');
    }

    // JSON imports have no TS graph node. Seed the actual parser and include
    // the domain samples even when the edit only changes a data file.
    if (changedFiles.some((f) => f.startsWith('backend/shared/') || f.startsWith('spec/') || f.startsWith('plugins/'))) {
      for (const row of datasetDeclarations(root)) {
        if (![...datasetInputs(row)].some((path) => changedSet.has(path))) continue;
        datasetSeeds.add(row.owner);
        for (const file of row.replay) backendExtraTests.add(file);
      }
    }

    if (changedFiles.some((f) => f === 'spec/tokens.json' || f.startsWith('spec/generated/'))) {
      for (const t of ['backend/scripts/tokens.test.ts', 'backend/scripts/registry.test.ts', 'backend/shared/agents/kinds.test.ts']) {
        if (existing(t)) backendExtraTests.add(t);
      }
    }
    if (changedFiles.some((f) => f.startsWith('spec/codex-app-server/'))) {
      for (const t of pluginTestFiles(root, 'chat')) {
        if (!t.endsWith('/integration.test.ts')) backendExtraTests.add(t);
      }
    }
    if (changedFiles.some((f) => f.startsWith('spec/allowlists/'))) {
      for (const t of walkTests(resolve(root, 'backend/scripts'), root)) backendExtraTests.add(t);
    }
    if (changedFiles.some((f) => f.startsWith('spec/hub-api/') || /^plugins\/[^/]+\/hub-api\.json$/.test(f))) {
      if (existing('backend/scripts/hub-api.test.ts')) backendExtraTests.add('backend/scripts/hub-api.test.ts');
      for (const t of findTestsReferencing(['backend/scripts'], ['spec/hub-api/'], root)) {
        backendExtraTests.add(t);
      }
    }
    for (const t of vectorTests('backend', 'plugins'))
      if (backendTestSource(t) && !t.endsWith('/integration.test.ts')) backendExtraTests.add(t);

    const backendTests = new Set([...backendExtraTests].filter((t) => !t.endsWith('/integration.test.ts') || changedSet.has(t)));
    if (datasetSeeds.size) for (const path of affectedFiles(snapshot(), datasetSeeds)) affected.add(path);
    for (const path of affected) {
      if (!backendTestSource(path) || !isTestFile(path)) continue;
      if (!path.endsWith('/integration.test.ts') || changedSet.has(path)) backendTests.add(path);
    }

    if (backendTests.size > 0) {
      selections.push({
        suite: 'backend',
        mode: 'targeted',
        reason: `import graph (${backendTests.size} test file${backendTests.size === 1 ? '' : 's'})`,
        tests: [...backendTests].sort(),
      });
    }
  }

  // A package's manifest, lockfile or build helper can change every
  // consumer, even if no runtime module imports that file.
  function clientConfig(client: Parameters<typeof clientPackages>[0]) {
    const packages = clientPackages(client);
    return (path: string) => {
      const pkg = /^packages\/([^/]+)\/(?:package\.json|pnpm-lock\.yaml|tsconfig\.json|vite\.[cm]?[jt]s)$/.exec(path);
      return !!pkg && packages.has(pkg[1]!);
    };
  }

  function isPackageTest(p: string): boolean {
    return /^packages\/(?:[^/]+\/__tests__\/|test-setup\.ts$)/.test(p);
  }

  // --- 2. Packages ---
  const allGrammars = changedFiles.some(grammarInput);
  const changedPackageFiles = changedFiles.filter((f) => f.startsWith('packages/'));
  const packagesFullTrigger =
    setupChange('packages/test-setup.ts') ??
    changedFiles.find(clientConfig('renderer')) ??
    changedFiles.find(
      (f) =>
        f === 'renderer/vitest.packages.config.ts' ||
        f === 'renderer/tsconfig.packages-tests.json' ||
        f === 'renderer/package.json' ||
        f === 'renderer/pnpm-lock.yaml' ||
        f === 'packages/test-setup.ts' ||
        f === 'spec/tokens.json' ||
        f.startsWith('spec/generated/') ||
        f === 'spec/redaction.json' ||
        f === 'spec/languages.json',
    );

  const affectedPackageTests = [...affected].filter((p) => isPackageTest(p) && isTestFile(p));

  if (packagesFullTrigger) {
    selections.push({
      suite: 'packages',
      mode: 'full',
      reason: `shared package config/setup/spec changed (${packagesFullTrigger})`,
      tests: [],
    });
  } else {
    const relatedInputs = new Set<string>();
    const extraPackageTests = new Set<string>(vectorTests('packages'));
    if (allGrammars && existing(grammarTest)) extraPackageTests.add(grammarTest);
    for (const file of seeds) {
      if (!file.endsWith('.json')) continue;
      for (const importer of snapshot().importers.get(file) ?? []) {
        if (importer.startsWith('packages/')) (isTestFile(importer) ? extraPackageTests : relatedInputs).add(importer);
      }
    }
    for (const f of changedPackageFiles) {
      if (isTsFile(f) && existing(f)) {
        relatedInputs.add(f);
      } else if (!existing(f)) {
        const pkg = /^packages\/([^/]+)\//.exec(f)?.[1];
        if (pkg) for (const t of walkTests(resolve(root, 'packages', pkg, '__tests__'), root)) extraPackageTests.add(t);
      } else if (f.endsWith('.css')) {
        for (const t of findTestsReferencing(['packages'], [posix.basename(f)], root)) extraPackageTests.add(t);
      }
    }
    for (const path of affectedPackageTests) {
      if (!changedPackageFiles.some((f) => existing(f) && isTsFile(f))) extraPackageTests.add(path);
    }

    if (relatedInputs.size > 0 || extraPackageTests.size > 0) {
      const predictedTests = new Set<string>([...extraPackageTests, ...affectedPackageTests]);
      selections.push({
        suite: 'packages',
        mode: relatedInputs.size > 0 ? 'vitest-related' : 'targeted',
        reason:
          relatedInputs.size > 0
            ? `vitest related (${relatedInputs.size} changed file${relatedInputs.size === 1 ? '' : 's'})`
            : `shared package fixtures (${extraPackageTests.size} test file${extraPackageTests.size === 1 ? '' : 's'})`,
        tests: [...predictedTests].sort(),
        relatedInputs: [...relatedInputs].sort(),
        extraTests: [...extraPackageTests].sort(),
      });
    }
  }

  const packages = selections.find((s) => s.suite === 'packages');
  if (packages && allGrammars) {
    packages.allGrammars = true;
    packages.reason += ' and all highlighting grammars';
  }

  // --- 3. Web ---
  const changedWebFiles = changedFiles.filter((f) => (f.startsWith('renderer/') || webSource(f)) && !isPackageTest(f));
  const webFullTrigger =
    setupChange('renderer/src/__tests__/setup.ts') ??
    changedFiles.find(clientConfig('renderer')) ??
    changedFiles.find(
      (f) =>
        f === 'renderer/package.json' ||
        (rendererBuild(f) && !pluginBuild(f)) ||
        f === 'renderer/pnpm-lock.yaml' ||
        (/^renderer\/tsconfig[^/]*\.json$/.test(f) && f !== 'renderer/tsconfig.packages-tests.json') ||
        /^renderer\/src\/__tests__\/setup(?:\.[^/]+)?\.tsx?$/.test(f) ||
        f === 'spec/tokens.json' ||
        f.startsWith('spec/generated/'),
    );

  const affectedWebRepoPaths = [...affected].filter((p) => webSource(p) && !isPackageTest(p));

  if (webFullTrigger) {
    selections.push({
      suite: 'web',
      mode: 'full',
      reason: `shared config/setup/tokens changed (${webFullTrigger})`,
      tests: [],
    });
  } else {
    const relatedInputs = new Set<string>();
    const extraWebTests = new Set<string>();
    for (const path of affected) {
      if (!isPackageTest(path)) continue;
      for (const importer of snapshot().importers.get(path) ?? []) {
        if (webSource(importer) && !isPackageTest(importer) && !pluginBuild(importer))
          (isTestFile(importer) ? extraWebTests : relatedInputs).add(importer);
      }
    }
    for (const file of seeds) {
      if (!file.endsWith('.json')) continue;
      for (const importer of snapshot().importers.get(file) ?? []) {
        if (webSource(importer) && !isPackageTest(importer) && !pluginBuild(importer))
          (isTestFile(importer) ? extraWebTests : relatedInputs).add(importer);
      }
    }
    const affectedPackages = new Set(manifests);
    // The plugin's Vite hooks run before Vitest collects its dependency
    // graph. Count their inputs against the owning plugin explicitly.
    for (const file of [...changedWebFiles, ...affectedWebRepoPaths]) {
      if (pluginBuild(file)) affectedPackages.add(file.split('/')[1]!);
    }
    for (const path of changedWebFiles) {
      const id = /^plugins\/([a-z][a-z0-9]*)\/ui\//.exec(path)?.[1];
      if (id && !existing(path)) affectedPackages.add(id);
    }
    if (builtinsChanged || affectedPackages.size) {
      for (const t of ['plugins', 'pluginManifests', 'keys', 'i18n']) {
        const path = 'renderer/src/__tests__/' + t + '.test.ts';
        if (existing(path)) extraWebTests.add(path);
      }
      for (const id of affectedPackages) {
        for (const t of pluginUiTestFiles(root, id)) extraWebTests.add(t);
      }
    }

    for (const f of changedWebFiles) {
      if (webSource(f) && existing(f) && !pluginBuild(f)) {
        relatedInputs.add(f);
      }
      if (f.endsWith('.css') && existing('renderer/src/__tests__/cssOwnership.test.ts')) {
        extraWebTests.add('renderer/src/__tests__/cssOwnership.test.ts');
      }
      // Deleted web source file: run sibling tests if any.
      if (f.startsWith('renderer/src/') && !existing(f)) {
        for (const t of findNearestTests(f, 'renderer/src', root)) extraWebTests.add(t);
      }
    }

    if (changedFiles.some((f) => f.startsWith('spec/allowlists/') || f.startsWith('renderer/src/__tests__/testdata/'))) {
      if (existing('renderer/src/__tests__/cssOwnership.test.ts')) extraWebTests.add('renderer/src/__tests__/cssOwnership.test.ts');
    }
    if (changedFiles.some((f) => f.startsWith('spec/hub-api/') || /^plugins\/[^/]+\/hub-api\.json$/.test(f))) {
      if (existing('renderer/src/__tests__/api.test.ts')) extraWebTests.add('renderer/src/__tests__/api.test.ts');
      for (const t of findTestsReferencing(['renderer/src', 'plugins'], ['spec/hub-api/'], root)) {
        if (!webSource(t)) continue;
        extraWebTests.add(t);
      }
    }
    // A backend edit can reach renderer contract tests without passing through a Vitest input.
    for (const path of affectedWebRepoPaths) {
      if (isTestFile(path) && [...(snapshot().deps.get(path) ?? [])].some((dep) => backendSource(dep) && affected.has(dep)))
        extraWebTests.add(path);
    }
    for (const t of vectorTests('renderer/src', 'plugins')) if (webSource(t)) extraWebTests.add(t);

    if (relatedInputs.size > 0 || extraWebTests.size > 0) {
      const predictedTests = new Set<string>(extraWebTests);
      for (const path of affectedWebRepoPaths) if (isTestFile(path)) predictedTests.add(path);
      selections.push({
        suite: 'web',
        mode: relatedInputs.size > 0 ? 'vitest-related' : 'targeted',
        reason:
          relatedInputs.size > 0
            ? `vitest related (${relatedInputs.size} changed file${relatedInputs.size === 1 ? '' : 's'})`
            : `spec/css fixture (${extraWebTests.size} test file${extraWebTests.size === 1 ? '' : 's'})`,
        tests: [...predictedTests].sort(),
        relatedInputs: [...relatedInputs].sort(),
        extraTests: [...extraWebTests].sort(),
      });
    }
  }

  // --- 3. Desktop ---
  const changedDesktopFiles = changedFiles.filter((f) => f.startsWith('desktop/') || pluginDesktopSource(f));
  const desktopFullTrigger =
    setupChange('desktop/src/testConsoleGuard.ts') ??
    changedFiles.find(clientConfig('desktop')) ??
    changedFiles.find(
      (f) =>
        f === 'desktop/package.json' ||
        f === 'desktop/test.mjs' ||
        f === 'desktop/junit-reporter.mjs' ||
        f === 'desktop/pnpm-lock.yaml' ||
        /^desktop\/tsconfig[^/]*\.json$/.test(f) ||
        f === 'desktop/src/fakeElectron.ts' ||
        f === 'desktop/src/fakeWindow.ts' ||
        f === 'desktop/src/testConsoleGuard.ts',
    );

  if (desktopFullTrigger) {
    selections.push({
      suite: 'desktop',
      mode: 'full',
      reason: `desktop harness/config changed (${desktopFullTrigger})`,
      tests: [],
    });
  } else {
    const desktopTests = new Set([
      ...testsIn('desktop/src/'),
      ...[...affected].filter((path) => pluginDesktopSource(path) && isTestFile(path)),
      ...vectorTests('desktop/src'),
    ]);
    for (const id of manifests) {
      for (const t of pluginDesktopTestFiles(root, id)) desktopTests.add(t);
    }
    for (const path of changedDesktopFiles) {
      if (pluginDesktopSource(path) && !existing(path)) {
        const id = /^plugins\/([a-z][a-z0-9]*)\/desktop\//.exec(path)?.[1];
        if (id) for (const t of pluginDesktopTestFiles(root, id)) desktopTests.add(t);
      } else if (!isTsFile(path) && path.startsWith('desktop/src/')) {
        for (const t of findNearestTests(path, 'desktop/src', root)) desktopTests.add(t);
      }
    }

    if (desktopTests.size > 0) {
      selections.push({
        suite: 'desktop',
        mode: 'targeted',
        reason: `import graph (${desktopTests.size} test file${desktopTests.size === 1 ? '' : 's'})`,
        tests: [...desktopTests].sort(),
      });
    }
  }

  // --- 4. Mobile ---
  const mobileFullTrigger =
    setupChange('mobile/src/__tests__/setup.ts') ??
    changedFiles.find(clientConfig('mobile')) ??
    changedFiles.find(
      (f) =>
        f === 'mobile/package.json' ||
        f === 'mobile/vite.config.ts' ||
        f === 'spec/generated/session.json' ||
        f === 'mobile/vitest.config.ts' ||
        f === 'mobile/pnpm-lock.yaml' ||
        /^mobile\/tsconfig[^/]*\.json$/.test(f) ||
        /^mobile\/src\/__tests__\/setup(?:\.[^/]+)?\.tsx?$/.test(f),
    );

  if (mobileFullTrigger) {
    selections.push({
      suite: 'mobile',
      mode: 'full',
      reason: `mobile config/setup changed (${mobileFullTrigger})`,
      tests: [],
    });
  } else {
    const extraMobileTests = new Set(vectorTests('mobile/src'));
    if ((workspaceChanged || boundariesChanged) && existing('mobile/src/__tests__/bundleIsolation.test.ts'))
      extraMobileTests.add('mobile/src/__tests__/bundleIsolation.test.ts');

    if (changedSet.has('mobile/public/_headers') && existing('mobile/src/__tests__/csp.test.ts')) {
      extraMobileTests.add('mobile/src/__tests__/csp.test.ts');
    }

    clientTests('mobile', 'mobile/src/', extraMobileTests);
  }

  // --- 5. Site ---
  const changedSiteFiles = changedFiles.filter((f) => f.startsWith('site/') || f === 'scripts/install.sh');
  const siteCrossImporters = [...affected].filter((path) => path.startsWith('site/'));
  const siteVectors = vectorTests('site/src');
  if (changedSiteFiles.length > 0 || siteCrossImporters.length > 0 || siteVectors.length > 0) {
    const siteTests = walkTests(resolve(root, 'site'), root);
    if (siteTests.length > 0) {
      selections.push({
        suite: 'site',
        mode: 'targeted',
        reason: siteVectors.length
          ? 'shared vector'
          : changedSiteFiles.includes('scripts/install.sh')
            ? 'scripts/install.sh changed'
            : changedSiteFiles.length > 0
              ? `${changedSiteFiles.length} site file(s) changed`
              : `cross-package imports (${siteCrossImporters.length} importer${siteCrossImporters.length === 1 ? '' : 's'})`,
        tests: siteTests,
      });
    }
  }

  // --- 6. Cloud ---
  const changedCloudFiles = changedFiles.filter((f) => f.startsWith('cloud/') && !f.startsWith('cloud/web/'));
  const cloudFullTrigger =
    setupChange('cloud/test/console-guard.ts') ??
    changedFiles.find(
      (f) =>
        f === 'cloud/package.json' ||
        f === 'cloud/bunfig.toml' ||
        f === 'cloud/tsconfig.json' ||
        f === 'cloud/pnpm-lock.yaml' ||
        f.startsWith('cloud/migrations/') ||
        f === 'cloud/test/helpers.ts' ||
        f === 'cloud/test/console-guard.ts',
    );

  if (cloudFullTrigger) {
    selections.push({
      suite: 'cloud',
      mode: 'full',
      reason: `cloud config/migrations/helpers changed (${cloudFullTrigger})`,
      tests: [],
    });
  } else {
    const cloudTests = new Set(vectorTests('cloud/test', 'cloud/src'));

    if (changedCloudFiles.some((f) => !isTsFile(f))) for (const t of walkTests(resolve(root, 'cloud/test'), root)) cloudTests.add(t);
    if (
      changedFiles.some(
        (f) => f === 'scripts/cloud-cf-config.sh' || f === 'scripts/mobile-cf-config.sh' || f === 'cloud/web/public/_headers',
      ) &&
      existing('cloud/test/security-guards.test.ts')
    ) {
      cloudTests.add('cloud/test/security-guards.test.ts');
    }

    for (const test of testsIn('cloud/')) if (!test.startsWith('cloud/web/')) cloudTests.add(test);

    if (cloudTests.size > 0) {
      selections.push({
        suite: 'cloud',
        mode: 'targeted',
        reason: `import graph (${cloudTests.size} test file${cloudTests.size === 1 ? '' : 's'})`,
        tests: [...cloudTests].sort(),
      });
    }
  }

  // --- 7. Cloud Web ---
  const cloudWebFullTrigger =
    setupChange('cloud/web/src/__tests__/setup.ts') ??
    changedFiles.find(clientConfig('cloud/web')) ??
    changedFiles.find(
      (f) =>
        f === 'cloud/web/package.json' ||
        f === 'cloud/web/vitest.config.ts' ||
        f === 'cloud/web/vite.config.ts' ||
        f === 'cloud/web/pnpm-lock.yaml' ||
        /^cloud\/web\/tsconfig[^/]*\.json$/.test(f) ||
        /^cloud\/web\/src\/__tests__\/setup(?:\.[^/]+)?\.tsx?$/.test(f),
    );

  if (cloudWebFullTrigger) {
    selections.push({
      suite: 'cloud-web',
      mode: 'full',
      reason: `cloud/web config changed (${cloudWebFullTrigger})`,
      tests: [],
    });
  } else {
    clientTests('cloud-web', 'cloud/web/src/', new Set(vectorTests('cloud/web/src')));
  }

  // --- 8. Orchestration Scripts (if scripts/runner.test.ts exists) ---
  const changedOrchestration = changedFiles.filter(
    (f) =>
      f === 'scripts/dev-guidance.ts' ||
      f === 'scripts/test-inputs.ts' ||
      f === 'backend/scripts/datasets.ts' ||
      f === 'backend/scripts/external-sources-inputs.ts' ||
      f === 'scripts/lib/runner-utils.ts' ||
      f === 'scripts/check-all.ts' ||
      f === 'scripts/test-all.ts' ||
      f === 'scripts/test-changed.ts' ||
      f === 'scripts/runner.test.ts' ||
      f.startsWith('scripts/__tests__/') ||
      f === 'desktop/junit-reporter.mjs' ||
      f === 'desktop/src/testConsoleGuard.ts',
  );
  const scriptTests: string[] = [];
  if ((workspaceChanged || boundariesChanged || changedOrchestration.length > 0) && existing('scripts/runner.test.ts'))
    scriptTests.push('scripts/runner.test.ts');
  if (
    changedFiles.some(
      (f) =>
        f === 'scripts/lib/workspace.mts' ||
        f === 'scripts/client-boundaries.mts' ||
        /^scripts\/dev(?:-[a-z-]+)?(?:\.test)?\.ts$/.test(f) ||
        f.endsWith('.dataset.json') ||
        f === 'scripts/test-changed.ts' ||
        f === 'scripts/layout-client.ts' ||
        playgroundSource(f) ||
        f.startsWith('e2e/harness/playground') ||
        f === 'backend/scripts/datasets.ts' ||
        f === 'backend/scripts/state-references.ts' ||
        f === 'desktop/src/pluginEndpoints.ts' ||
        /^plugins\/[^/]+\/desktop\/contract\.ts$/.test(f) ||
        /^plugins\/[^/]+\/tests\/harness\//.test(f) ||
        f.startsWith('packages/desktop-contract/src/contract/inspection'),
    ) &&
    existing('scripts/dev.test.ts')
  )
    scriptTests.push('scripts/dev.test.ts');
  if (scriptTests.length > 0) {
    selections.push({
      suite: 'scripts',
      mode: 'targeted',
      reason: 'orchestration scripts changed',
      tests: scriptTests,
    });
  }

  if (vectorReaders.size)
    for (const selection of selections) {
      const readers = selection.tests.filter((t) => vectorReaders.has(t));
      if (!readers.length) continue;
      if (readers.length === selection.tests.length) selection.reason = 'shared vector fixtures';
      else if (!selection.reason.includes('shared vector')) selection.reason += ' and shared vector fixtures';
    }
  const plugins = pluginImpact(changedFiles, root);
  return { source: '', changedFiles, selections, plugins, checks: guidance(changedFiles, root, plugins) };
}

async function executeSelection(
  sel: SuiteSelection,
  root: string,
  extended: boolean,
  backendParallel: number,
  signal: AbortSignal,
  withReport: boolean,
) {
  const env = buildTestEnv(extended);
  if (sel.allGrammars) env.ALL_GRAMMARS = '1';

  const spec = SUITES[sel.suite];
  const pkgDir = resolve(root, spec.dir);

  let counts: { passed: number; failed: number; skipped: number } | undefined;
  const runCmd = async (cmd: string[]): Promise<number> => {
    const dir = withReport ? mkdtempSync(join(tmpdir(), 'changed-')) : undefined;
    try {
      const report = dir && join(dir, 'results.xml');
      if (report) {
        if (spec.kind === 'desktop') env.NODE_TEST_JUNIT_OUT = report;
        else if (spec.kind === 'vitest') cmd.push('--reporter=default', '--reporter=junit', '--outputFile.junit=' + report);
        else cmd.splice(2, 0, '--reporter=junit', '--reporter-outfile=' + report);
      }
      const proc = Bun.spawn(cmd, { cwd: pkgDir, stdout: 'inherit', stderr: 'inherit', env });
      const stop = () => proc.kill(signal.reason);
      signal.addEventListener('abort', stop, { once: true });
      let code: number;
      try {
        code = await proc.exited;
      } finally {
        signal.removeEventListener('abort', stop);
      }
      if (report && existsSync(report)) {
        const { passed, failed, skipped } = parseJUnitXml(readFileSync(report, 'utf8'), pkgDir, root);
        counts = { passed, failed, skipped };
      }
      return code;
    } finally {
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  };

  const started = performance.now();
  let exitCode = 0;

  if (spec.kind === 'bun') {
    const useParallel = sel.suite === 'backend' && backendParallel > 1 && (sel.mode === 'full' || sel.tests.length > 1);
    const parallelArgs = useParallel ? [`--parallel=${backendParallel}`] : [];
    if (sel.mode === 'full') {
      // The backend runner also discovers tests in independent plugin trees.
      exitCode = await runCmd([process.execPath, ...(spec.bunScript ?? ['test']), ...parallelArgs, ...(spec.bunEntry ?? [])]);
    } else {
      const relFiles = sel.tests.map((t) => toPkgRelPath(t, pkgDir, root));
      exitCode = await runCmd([process.execPath, 'test', ...parallelArgs, '--pass-with-no-tests', ...relFiles]);
    }
  } else if (spec.kind === 'desktop') {
    const nodeExe = resolveNodeExe();
    if (sel.mode === 'full') {
      exitCode = await runCmd([nodeExe, 'test.mjs']);
    } else {
      const names = [...new Set(sel.tests.map(desktopNameFromFile))];
      exitCode = await runCmd([nodeExe, 'test.mjs', '--exact', ...names]);
    }
  } else {
    // Vitest suites: packages, web, mobile, cloud-web
    const vitestBase = resolveVitestCmd(pkgDir);
    const configArgs = spec.vitestConfig ? ['--config', spec.vitestConfig] : [];
    if (sel.mode === 'full') {
      exitCode = await runCmd([...vitestBase, 'run', ...configArgs]);
    } else if (sel.mode === 'vitest-related') {
      const inputs = [...new Set([...(sel.relatedInputs ?? []), ...(sel.extraTests ?? [])])].map((f) => toPkgRelPath(f, pkgDir, root));
      exitCode = await runCmd([...vitestBase, 'related', '--run', ...configArgs, '--passWithNoTests', ...inputs]);
    } else {
      const relFiles = sel.tests.map((t) => toPkgRelPath(t, pkgDir, root));
      exitCode = await runCmd([...vitestBase, 'run', ...configArgs, '--passWithNoTests', ...relFiles]);
    }
  }

  return {
    ok: exitCode === 0 && !counts?.failed && !signal.aborted,
    exitCode,
    counts,
    durationMs: Math.round(performance.now() - started),
  };
}

type RunResult = Awaited<ReturnType<typeof executeSelection>> & { suite: ChangedSuiteId; mode: string; cancelled: boolean };
const suiteIds: ChangedSuiteId[] = ['backend', 'packages', 'web', 'desktop', 'site', 'mobile', 'cloud', 'cloud-web', 'scripts'];
export function executionEvidence(plan: ChangedPlan, results: RunResult[]) {
  return suiteIds.map((suite) => {
    const selection = plan.selections.find((s) => s.suite === suite);
    const result = results.find((s) => s.suite === suite);
    const status = !selection
      ? 'not-selected'
      : !result
        ? 'not-run'
        : result.cancelled
          ? 'cancelled'
          : !result.ok
            ? 'failed'
            : !result.counts
              ? 'unverified'
              : result.counts.passed
                ? 'passed'
                : result.counts.skipped
                  ? 'skipped'
                  : 'no-tests';
    return { suite, selection, status, result };
  });
}

if (import.meta.main) {
  const values = parseCliOptions(
    {
      base: { type: 'string' },
      files: { type: 'string' },
      'dry-run': { type: 'boolean', default: false },
      list: { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
      e2e: { type: 'boolean', default: false },
      extended: { type: 'boolean', default: false },
      'backend-parallel': { type: 'string' },
      evidence: { type: 'string' },
    },
    `Usage: bun scripts/test-changed.ts [options]

Options:
  --base <ref>         Diff against git ref (combines branch commits + working tree)
  --files <a,b,...>    Explicit comma-separated changed files (repo-relative)
  --e2e                Select and run impacted E2E specs (and headless SSH tests) via scripts/e2e.sh
  --list, --dry-run    Show selected suites/specs and separate verification steps without running them
  --json               Print selection plan as JSON (implies --dry-run)
  --evidence <file>    Save a new JSON record of selections and observed counts
  --extended           Run selected tests with EXTENDED_TESTS=1
  --backend-parallel <n>   File-level worker count for backend bun test (default: 2 locally, 1 in CI/extended)
  -h, --help           Show help`,
  );

  const explicitFiles = values.files ? parseCsvList(values.files) : undefined;
  const detected = detectChangedFiles(REPO_ROOT, {
    base: values.base,
    explicitFiles,
  });

  if (values.e2e) {
    const e2ePlan = planChangedE2E(detected.files, REPO_ROOT);
    e2ePlan.source = detected.source;
    if (values.json) {
      console.log(JSON.stringify(e2ePlan, null, 2));
      process.exit(0);
    }
    console.log(`Changed files (${e2ePlan.source}): ${e2ePlan.changedFiles.length}`);
    console.log(`E2E selection (${e2ePlan.mode}): ${e2ePlan.reason}`);
    if (e2ePlan.mode === 'full') {
      console.log('  [e2e] full Playwright suite');
      if (e2ePlan.headless.length) {
        console.log('  [e2e-headless] full headless SSH suite');
        for (const h of e2ePlan.headless) console.log(`    - ${h}`);
      }
    } else {
      if (e2ePlan.specs.length) {
        console.log(`  [e2e] ${e2ePlan.specs.length} Playwright spec(s)`);
        for (const s of e2ePlan.specs) console.log(`    - ${s}`);
      }
      if (e2ePlan.headless.length) {
        console.log(`  [e2e-headless] ${e2ePlan.headless.length} headless test(s)`);
        for (const h of e2ePlan.headless) console.log(`    - ${h}`);
      }
    }
    if (values.list || values['dry-run'] || e2ePlan.mode === 'none') {
      process.exit(0);
    }
    const runE2eScript = async (args: string[]) => {
      const proc = Bun.spawn(['bash', 'scripts/e2e.sh', ...args], {
        cwd: REPO_ROOT,
        stdout: 'inherit',
        stderr: 'inherit',
        env: values.extended ? { ...process.env, EXTENDED_TESTS: '1' } : process.env,
      });
      return await proc.exited;
    };
    let exitCode = 0;
    if (e2ePlan.headless.length > 0) {
      const code = await runE2eScript(['--headless', ...(e2ePlan.mode === 'full' ? [] : e2ePlan.headless)]);
      if (code !== 0) exitCode = code;
    }
    if (e2ePlan.mode === 'full' || e2ePlan.specs.length > 0) {
      const code = await runE2eScript(e2ePlan.mode === 'full' ? [] : e2ePlan.specs);
      if (code !== 0) exitCode = code;
    }
    process.exit(exitCode);
  }
  const plan = planChangedTests(detected.files, REPO_ROOT);
  plan.source = detected.source;

  const results: RunResult[] = [];
  const extended = values.extended || process.env.EXTENDED_TESTS === '1';
  const startedAt = new Date().toISOString();
  if (values.evidence !== undefined && (!values.evidence || existsSync(values.evidence))) throw new Error('Expected a new evidence file');
  const record = () => {
    if (!values.evidence) return;
    const head = runGit(['rev-parse', 'HEAD'], REPO_ROOT);
    const report = {
      version: 1,
      source: plan.source,
      files: plan.changedFiles,
      head: head.ok ? head.stdout : null,
      extended,
      startedAt,
      finishedAt: new Date().toISOString(),
      suites: executionEvidence(plan, results),
      plugins: plan.plugins,
      checks: plan.checks,
    };
    writeFileSync(values.evidence, JSON.stringify(report, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  };

  if (values.json) {
    console.log(JSON.stringify(plan, null, 2));
    record();
    process.exit(0);
  }

  console.log(`Changed files (${plan.source}): ${plan.changedFiles.length}`);
  printGuidance(plan);
  if (plan.selections.length === 0) {
    console.log('No affected unit tests for the changed files.');
    if (plan.checks.length) console.log('Separate verification steps listed above remain unexecuted.');
    record();
    process.exit(0);
  }

  for (const sel of plan.selections) {
    const heading = `  [${sel.suite}] ${sel.mode} — ${sel.reason}`;
    console.log(heading);
    if (values.list || values['dry-run']) {
      if (sel.mode === 'full') {
        console.log('    (entire suite)');
      } else if (sel.tests.length > 0) {
        for (const t of sel.tests) console.log(`    - ${t}`);
      } else if (sel.relatedInputs?.length) {
        console.log(`    (vitest related inputs: ${sel.relatedInputs.join(', ')})`);
      }
    }
  }

  if (values.list || values['dry-run']) {
    record();
    process.exit(0);
  }

  const backendParallel = resolveBackendParallel({
    explicit: values['backend-parallel'],
    extended,
  });
  const startedAll = performance.now();
  const controller = new AbortController();
  process.once('SIGINT', () => controller.abort('SIGINT'));
  process.once('SIGTERM', () => controller.abort('SIGTERM'));
  for (let i = 0; i < plan.selections.length && !controller.signal.aborted; i++) {
    const sel = plan.selections[i]!;
    const parallelHint =
      sel.suite === 'backend' && backendParallel > 1 && (sel.mode === 'full' || sel.tests.length > 1)
        ? `, parallel=${backendParallel}`
        : '';
    console.log(`\n==> [${i + 1}/${plan.selections.length}] ${sel.suite} (${sel.mode}: ${sel.reason}${parallelHint})`);
    try {
      const res = await executeSelection(sel, REPO_ROOT, extended, backendParallel, controller.signal, !!values.evidence);
      results.push({ ...res, suite: sel.suite, mode: sel.mode, cancelled: controller.signal.aborted });
    } catch (error) {
      console.error(error);
      results.push({
        suite: sel.suite,
        mode: sel.mode,
        cancelled: controller.signal.aborted,
        ok: false,
        exitCode: 1,
        durationMs: 0,
        counts: undefined,
      });
    }
  }
  record();
  const failed = results.filter((r) => !r.ok).length;
  const rows = results.map((r) => [r.suite, r.mode, r.ok ? 'PASS' : 'FAIL', formatDuration(r.durationMs)]);
  rows.push(['---']);
  rows.push([
    'TOTAL',
    `${results.length} suite(s)`,
    failed === 0 ? 'PASS' : `FAIL (${failed})`,
    formatDuration(performance.now() - startedAll),
  ]);

  console.log('\nChanged-Test Summary');
  console.log(renderTable(['suite', 'mode', 'status', 'duration'], rows, [false, false, false, true]));
  process.exit(controller.signal.aborted ? (controller.signal.reason === 'SIGINT' ? 130 : 143) : failed === 0 ? 0 : 1);
}
