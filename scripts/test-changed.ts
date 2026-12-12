#!/usr/bin/env bun
// Selects and runs only the unit tests affected by changed files across all packages.
//
// - Detects changed files from git (working tree: staged + unstaged + untracked;
//   falls back to branch diff against origin/main / main / HEAD~1 when clean;
//   or explicit --base <ref> / --files <list>).
// - Uses `vitest related --run` for web/, mobile/, and cloud/web/.
// - Uses the shared TypeScript import graph (`backend/scripts/import-graph.ts`)
//   for backend/, desktop/, site/, and cloud/, plus cross-package edge tracing
//   (desktop -> backend/web, mobile -> web/backend, cloud-web -> web/backend,
//   cloud/site -> backend,
//   chat protocol -> wire.test.ts, spec/vectors & CSS & scripts triggers).
// - Falls back gracefully to full-suite execution when package configs, test
//   preloads/setups, or shared token/protocol registries change.
//
// Usage:
//   bun scripts/test-changed.ts
//   bun scripts/test-changed.ts --list
//   bun scripts/test-changed.ts --dry-run --base origin/main
//   bun scripts/test-changed.ts --files backend/kernel/http/body.ts,web/src/lib/docViewState.ts --list
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join, posix, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import {
  BACKEND_ALIASES,
  affectedFiles,
  collectTsFiles,
  extractImports,
  resolveTsSpecifier,
  type ImportGraph,
} from '../backend/scripts/import-graph.ts';
import { REPO_ROOT, formatDuration, renderTable, resolveBackendParallel } from './lib/runner-utils.ts';

export type ChangedSuiteId = 'backend' | 'web' | 'desktop' | 'site' | 'mobile' | 'cloud' | 'cloud-web' | 'scripts';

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
}

export interface ChangedPlan {
  source: string;
  changedFiles: string[];
  selections: SuiteSelection[];
}

function runGit(args: string[], root: string): { ok: boolean; stdout: string } {
  const proc = Bun.spawnSync(['git', ...args], {
    cwd: root,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  return {
    ok: proc.exitCode === 0,
    stdout: new TextDecoder().decode(proc.stdout).trim(),
  };
}

function splitLines(s: string): string[] {
  return s
    .split(/\r?\n/)
    .map((l) => l.trim().replaceAll('\\', '/'))
    .filter(Boolean);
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
    return { source: 'explicit --files', files: norm };
  }

  const working = new Set<string>();
  for (const cmd of [
    ['diff', '--name-only'],
    ['diff', '--cached', '--name-only'],
    ['ls-files', '--others', '--exclude-standard'],
  ]) {
    const res = runGit(cmd, root);
    if (res.ok) for (const f of splitLines(res.stdout)) working.add(f);
  }

  if (opts.base) {
    const mb = runGit(['merge-base', opts.base, 'HEAD'], root);
    const baseCommit = mb.ok && mb.stdout ? mb.stdout : opts.base;
    const diff = runGit(['diff', '--name-only', baseCommit, 'HEAD'], root);
    const merged = new Set(working);
    if (diff.ok) for (const f of splitLines(diff.stdout)) merged.add(f);
    return {
      source: working.size > 0 ? `diff vs ${opts.base} + working tree` : `diff vs ${opts.base}`,
      files: [...merged].sort(),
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
    const diff = runGit(['diff', '--name-only', baseCommit, 'HEAD'], root);
    if (diff.ok) {
      return {
        source: `branch diff vs ${autoBase}`,
        files: [...new Set(splitLines(diff.stdout))].sort(),
      };
    }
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

/**
 * Builds a runtime-only TS/TSX import graph (skipping erased `import type` /
 * `export type` edges) so changed-test selection matches what Bun and Vitest
 * actually load at test runtime.
 */
function buildRuntimeImportGraph(opts: {
  rootDir: string;
  aliases?: Readonly<Record<string, string>>;
  includeFile?: (relPath: string) => boolean;
}): ImportGraph {
  const absRoot = resolve(opts.rootDir);
  const files = collectTsFiles(absRoot, opts.includeFile);
  const known = new Set(files);
  const deps = new Map<string, Set<string>>();
  const importers = new Map<string, Set<string>>();
  for (const f of files) {
    deps.set(f, new Set());
    importers.set(f, new Set());
  }
  for (const file of files) {
    let src: string;
    try {
      src = readFileSync(join(absRoot, file), 'utf8');
    } catch {
      continue;
    }
    const fileDeps = deps.get(file)!;
    for (const ref of extractImports(src)) {
      if (ref.typeOnly) continue;
      const target = resolveTsSpecifier(file, ref.specifier, known, opts.aliases);
      if (!target || target === file) continue;
      fileDeps.add(target);
      importers.get(target)!.add(file);
    }
  }
  return { files, deps, importers };
}

/** Scans all files under `pkgDirRel` for runtime relative imports pointing outside the package into `targetRepoPaths`. */
function findCrossPackageImporters(
  pkgDirRel: string,
  targetRepoPaths: ReadonlySet<string>,
  root: string,
  opts?: { includeFile?: (relPath: string) => boolean; excludeDirs?: readonly string[] },
): string[] {
  if (targetRepoPaths.size === 0) return [];
  const pkgRoot = resolve(root, pkgDirRel);
  const matched = new Set<string>();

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
      const rel = relative(pkgRoot, full).replaceAll('\\', '/');
      if (e.isDirectory()) {
        if (opts?.excludeDirs?.includes(rel)) continue;
        walk(full);
        continue;
      }
      if (!isTsFile(e.name)) continue;
      if (opts?.includeFile && !opts.includeFile(rel)) continue;
      let src: string;
      try {
        src = readFileSync(full, 'utf8');
      } catch {
        continue;
      }
      for (const ref of extractImports(src)) {
        if (ref.typeOnly || !ref.specifier.startsWith('.')) continue;
        const clean = ref.specifier.replace(/[?#].*$/, '');
        const resolvedBase = relative(root, resolve(dirname(full), clean)).replaceAll('\\', '/');
        const stem = resolvedBase.replace(/\.(?:[cm]?js|jsx)$/, '');
        const candidates = [
          resolvedBase,
          `${resolvedBase}.ts`,
          `${resolvedBase}.tsx`,
          `${resolvedBase}/index.ts`,
          `${resolvedBase}/index.tsx`,
          `${stem}.ts`,
          `${stem}.tsx`,
        ];
        if (candidates.some((c) => targetRepoPaths.has(c))) {
          matched.add(rel);
          break;
        }
      }
    }
  };

  walk(pkgRoot);
  return [...matched].sort();
}

export function planChangedTests(changedFiles: string[], root = REPO_ROOT): ChangedPlan & { selections: SuiteSelection[] } {
  const existing = (rel: string) => existsSync(resolve(root, rel));
  const changedSet = new Set(changedFiles);
  const selections: SuiteSelection[] = [];

  // Lazy-built graphs so we only scan packages that actually need graph analysis.
  let backendGraphCache: ImportGraph | undefined;
  const getBackendGraph = () =>
    (backendGraphCache ??= buildRuntimeImportGraph({
      rootDir: resolve(root, 'backend'),
      aliases: BACKEND_ALIASES,
    }));

  // Track transitively affected backend files (repo-relative) for cross-package checks.
  const affectedBackendRepoPaths = new Set<string>();
  const changedBackendFiles = changedFiles.filter((f) => f.startsWith('backend/'));

  // --- 1. Backend ---
  const backendFullTrigger = changedFiles.find(
    (f) =>
      f === 'backend/package.json' ||
      f === 'backend/bunfig.toml' ||
      f === 'backend/pnpm-lock.yaml' ||
      /^backend\/tsconfig[^/]*\.json$/.test(f) ||
      f === 'backend/shared/testdata/preload.ts' ||
      f === 'backend/shared/testdata/tempdir.ts' ||
      f === 'backend/shared/testdata/console-guard.ts',
  );

  if (backendFullTrigger) {
    selections.push({
      suite: 'backend',
      mode: 'full',
      reason: `shared config/preload changed (${backendFullTrigger})`,
      tests: [],
    });
  } else {
    const backendSeeds = new Set<string>();
    const backendExtraTests = new Set<string>();

    for (const f of changedBackendFiles) {
      const rel = f.slice('backend/'.length);
      if (isTsFile(rel)) {
        backendSeeds.add(rel);
      } else {
        for (const t of findNearestTests(f, 'backend', root)) backendExtraTests.add(t);
      }
    }

    // Cross-package & spec triggers into backend
    if (changedFiles.some((f) => f === 'web/src/plugins/chat/protocol.ts' || f.startsWith('web/src/conversation/model/'))) {
      if (existing('backend/features/chat/wire.test.ts')) backendExtraTests.add('backend/features/chat/wire.test.ts');
    }
    if (changedFiles.some((f) => f === 'spec/tokens.json' || f.startsWith('spec/generated/'))) {
      for (const t of ['backend/scripts/tokens.test.ts', 'backend/scripts/registry.test.ts', 'backend/shared/agents/kinds.test.ts']) {
        if (existing(t)) backendExtraTests.add(t);
      }
    }
    if (changedFiles.some((f) => f.startsWith('spec/codex-app-server/'))) {
      for (const t of walkTests(resolve(root, 'backend/features/chat'), root)) {
        if (!t.endsWith('/integration.test.ts')) backendExtraTests.add(t);
      }
    }
    if (changedFiles.some((f) => f.startsWith('spec/allowlists/'))) {
      for (const t of walkTests(resolve(root, 'backend/scripts'), root)) backendExtraTests.add(t);
    }
    if (changedFiles.some((f) => f.startsWith('spec/hub-api/'))) {
      if (existing('backend/scripts/hub-api.test.ts')) backendExtraTests.add('backend/scripts/hub-api.test.ts');
      for (const t of findTestsReferencing(['backend/scripts'], ['spec/hub-api/'], root)) {
        backendExtraTests.add(t);
      }
    }
    for (const f of changedFiles.filter((p) => p.startsWith('spec/vectors/'))) {
      const parts = f.split('/');
      const vecDir = parts[2];
      const vecRel = parts.slice(2).join('/');
      if (vecDir) {
        for (const t of findTestsReferencing(
          ['backend/shared', 'backend/features', 'backend/kernel'],
          [vecRel, `vectors/${vecDir}`],
          root,
        )) {
          backendExtraTests.add(t);
        }
      }
    }

    const backendTests = new Set<string>(backendExtraTests);
    if (backendSeeds.size > 0) {
      const graph = getBackendGraph();
      const graphFiles = new Set(graph.files);
      const presentSeeds: string[] = [];
      for (const seed of backendSeeds) {
        if (graphFiles.has(seed)) {
          presentSeeds.push(seed);
        } else {
          // Deleted TS file: run tests in its directory so stale imports are caught.
          for (const t of findNearestTests(`backend/${seed}`, 'backend', root)) backendTests.add(t);
        }
      }
      const affected = affectedFiles(graph, presentSeeds);
      for (const rel of affected) {
        const repoRel = `backend/${rel}`;
        affectedBackendRepoPaths.add(repoRel);
        if (!isTestFile(rel)) continue;
        // Skip integration.test.ts unless directly edited.
        if (rel.endsWith('/integration.test.ts') && !changedSet.has(repoRel)) continue;
        if (existing(repoRel)) backendTests.add(repoRel);
      }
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

  // If backend triggered full mode, still populate affectedBackendRepoPaths for cross-package checks.
  if (backendFullTrigger && changedBackendFiles.length > 0) {
    const graph = getBackendGraph();
    const seeds = changedBackendFiles.map((f) => f.slice('backend/'.length)).filter(isTsFile);
    for (const rel of affectedFiles(graph, seeds)) affectedBackendRepoPaths.add(`backend/${rel}`);
  }

  // --- 2. Web ---
  const changedWebFiles = changedFiles.filter((f) => f.startsWith('web/'));
  const webFullTrigger = changedFiles.find(
    (f) =>
      f === 'web/package.json' ||
      f === 'web/vite.config.ts' ||
      f === 'web/vitePlugins.ts' ||
      f === 'web/pnpm-lock.yaml' ||
      /^web\/tsconfig[^/]*\.json$/.test(f) ||
      /^web\/src\/__tests__\/setup(?:\.[^/]+)?\.tsx?$/.test(f) ||
      f === 'web/src/__tests__/envShim.ts' ||
      f === 'web/src/__tests__/consoleGuard.ts' ||
      f === 'spec/tokens.json' ||
      f.startsWith('spec/generated/'),
  );

  const affectedWebRepoPaths = new Set<string>();
  const webGraphNeeded = changedWebFiles.some((f) => f.startsWith('web/src/') && isTsFile(f));
  let webGraph: ImportGraph | undefined;
  if (webGraphNeeded) {
    webGraph = buildRuntimeImportGraph({ rootDir: resolve(root, 'web/src') });
    const webSeeds = changedWebFiles.filter((f) => f.startsWith('web/src/') && isTsFile(f)).map((f) => f.slice('web/src/'.length));
    for (const rel of affectedFiles(webGraph, webSeeds)) {
      affectedWebRepoPaths.add(`web/src/${rel}`);
    }
  }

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

    for (const f of changedWebFiles) {
      if (f.startsWith('web/src/') && existing(f)) {
        relatedInputs.add(f);
      }
      if (f.endsWith('.css') && existing('web/src/__tests__/cssOwnership.test.ts')) {
        extraWebTests.add('web/src/__tests__/cssOwnership.test.ts');
      }
      // Deleted web source file: run sibling tests if any.
      if (f.startsWith('web/src/') && !existing(f)) {
        for (const t of findNearestTests(f, 'web/src', root)) extraWebTests.add(t);
      }
    }

    if (changedFiles.some((f) => f.startsWith('spec/allowlists/') || f.startsWith('web/src/__tests__/testdata/'))) {
      if (existing('web/src/__tests__/cssOwnership.test.ts')) extraWebTests.add('web/src/__tests__/cssOwnership.test.ts');
    }
    if (changedFiles.some((f) => f.startsWith('spec/hub-api/'))) {
      if (existing('web/src/__tests__/api.test.ts')) extraWebTests.add('web/src/__tests__/api.test.ts');
      for (const t of findTestsReferencing(['web/src'], ['spec/hub-api/'], root)) {
        extraWebTests.add(t);
      }
    }
    for (const f of changedFiles.filter((p) => p.startsWith('spec/vectors/'))) {
      const parts = f.split('/');
      const vecDir = parts[2];
      const vecRel = parts.slice(2).join('/');
      if (vecDir) {
        for (const t of findTestsReferencing(['web/src'], [vecRel, `vectors/${vecDir}`], root)) {
          extraWebTests.add(t);
        }
      }
    }

    if (relatedInputs.size > 0 || extraWebTests.size > 0) {
      const predictedTests = new Set<string>(extraWebTests);
      for (const p of affectedWebRepoPaths) {
        if (isTestFile(p) && existing(p)) predictedTests.add(p);
      }
      for (const f of relatedInputs) {
        if (isTestFile(f) && existing(f)) predictedTests.add(f);
      }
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
  const changedDesktopFiles = changedFiles.filter((f) => f.startsWith('desktop/'));
  const desktopFullTrigger = changedFiles.find(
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
    const desktopSeeds = new Set<string>();
    const desktopTests = new Set<string>();

    for (const f of changedDesktopFiles) {
      const rel = f.slice('desktop/'.length);
      if (isTsFile(rel)) desktopSeeds.add(rel);
      else for (const t of findNearestTests(f, 'desktop/src', root)) desktopTests.add(t);
    }

    // Cross-package imports from desktop/src -> backend/ or web/
    const crossTargets = new Set<string>([...affectedBackendRepoPaths, ...affectedWebRepoPaths]);
    for (const f of changedFiles) {
      if (f.startsWith('backend/') || f.startsWith('web/src/')) crossTargets.add(f);
    }
    for (const importerRel of findCrossPackageImporters('desktop', crossTargets, root)) {
      desktopSeeds.add(importerRel);
    }

    for (const f of changedFiles.filter((p) => p.startsWith('spec/vectors/'))) {
      const parts = f.split('/');
      const vecDir = parts[2];
      const vecRel = parts.slice(2).join('/');
      if (vecDir) {
        for (const t of findTestsReferencing(['desktop/src'], [vecRel, `vectors/${vecDir}`], root)) {
          desktopTests.add(t);
        }
      }
    }

    if (desktopSeeds.size > 0) {
      const desktopGraph = buildRuntimeImportGraph({
        rootDir: resolve(root, 'desktop'),
      });
      for (const rel of affectedFiles(desktopGraph, desktopSeeds)) {
        const repoRel = `desktop/${rel}`;
        if (isTestFile(rel) && existing(repoRel)) desktopTests.add(repoRel);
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
  const changedMobileFiles = changedFiles.filter((f) => f.startsWith('mobile/'));
  const mobileFullTrigger = changedFiles.find(
    (f) =>
      f === 'mobile/package.json' ||
      f === 'mobile/vitest.config.ts' ||
      f === 'mobile/pnpm-lock.yaml' ||
      /^mobile\/tsconfig[^/]*\.json$/.test(f) ||
      /^mobile\/src\/__tests__\/setup(?:\.[^/]+)?\.tsx?$/.test(f) ||
      f === 'mobile/src/__tests__/testRun.ts',
  );

  if (mobileFullTrigger) {
    selections.push({
      suite: 'mobile',
      mode: 'full',
      reason: `mobile config/setup changed (${mobileFullTrigger})`,
      tests: [],
    });
  } else {
    const mobileInputs = new Set<string>();
    const mobileGraphSeeds = new Set<string>();
    const extraMobileTests = new Set<string>();

    for (const f of changedMobileFiles) {
      if (f.startsWith('mobile/src/') && existing(f)) {
        mobileInputs.add(f);
        if (isTsFile(f)) mobileGraphSeeds.add(f.slice('mobile/src/'.length));
      }
    }
    if (changedSet.has('mobile/public/_headers') && existing('mobile/src/__tests__/csp.test.ts')) {
      extraMobileTests.add('mobile/src/__tests__/csp.test.ts');
    }

    // Only pull mobile Vitest if mobile/ actually imports a changed/affected web/ or backend/ file.
    const crossTargets = new Set<string>([...affectedBackendRepoPaths, ...affectedWebRepoPaths]);
    for (const f of changedFiles) {
      if (f.startsWith('backend/') || f.startsWith('web/src/')) crossTargets.add(f);
    }
    const mobileCrossImporters = findCrossPackageImporters('mobile/src', crossTargets, root);
    for (const imp of mobileCrossImporters) {
      const repoRel = `mobile/src/${imp}`;
      if (existing(repoRel)) {
        mobileInputs.add(repoRel);
        mobileGraphSeeds.add(imp);
      }
    }

    if (mobileInputs.size > 0 || extraMobileTests.size > 0) {
      const predicted = new Set<string>(extraMobileTests);
      if (mobileGraphSeeds.size > 0) {
        const mobileGraph = buildRuntimeImportGraph({
          rootDir: resolve(root, 'mobile/src'),
        });
        for (const rel of affectedFiles(mobileGraph, mobileGraphSeeds)) {
          const repoRel = `mobile/src/${rel}`;
          if (isTestFile(rel) && existing(repoRel)) predicted.add(repoRel);
        }
      }
      selections.push({
        suite: 'mobile',
        mode: mobileInputs.size > 0 ? 'vitest-related' : 'targeted',
        reason:
          mobileInputs.size === 0
            ? `public/_headers (${extraMobileTests.size} test file${extraMobileTests.size === 1 ? '' : 's'})`
            : mobileCrossImporters.length > 0 && changedMobileFiles.length === 0
              ? `vitest related via cross-package imports (${mobileCrossImporters.length} importer${mobileCrossImporters.length === 1 ? '' : 's'})`
              : `vitest related (${mobileInputs.size} changed file${mobileInputs.size === 1 ? '' : 's'})`,
        tests: [...predicted].sort(),
        ...(mobileInputs.size > 0 ? { relatedInputs: [...mobileInputs].sort() } : {}),
        ...(extraMobileTests.size > 0 ? { extraTests: [...extraMobileTests].sort() } : {}),
      });
    }
  }

  const backendCrossTargets = new Set<string>(affectedBackendRepoPaths);
  for (const f of changedBackendFiles) backendCrossTargets.add(f);

  // --- 5. Site ---
  const changedSiteFiles = changedFiles.filter((f) => f.startsWith('site/') || f === 'scripts/install.sh');
  const siteCrossImporters = findCrossPackageImporters('site', backendCrossTargets, root);
  if (changedSiteFiles.length > 0 || siteCrossImporters.length > 0) {
    const siteTests = walkTests(resolve(root, 'site'), root);
    if (siteTests.length > 0) {
      selections.push({
        suite: 'site',
        mode: 'targeted',
        reason: changedSiteFiles.includes('scripts/install.sh')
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
  const cloudFullTrigger = changedFiles.find(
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
    const cloudSeeds = new Set<string>();
    const cloudTests = new Set<string>();

    for (const f of changedCloudFiles) {
      const rel = f.slice('cloud/'.length);
      if (isTsFile(rel)) cloudSeeds.add(rel);
      else for (const t of walkTests(resolve(root, 'cloud/test'), root)) cloudTests.add(t);
    }
    if (
      changedFiles.some(
        (f) => f === 'scripts/cloud-cf-config.sh' || f === 'scripts/mobile-cf-config.sh' || f === 'cloud/web/public/_headers',
      ) &&
      existing('cloud/test/security-guards.test.ts')
    ) {
      cloudTests.add('cloud/test/security-guards.test.ts');
    }

    // Cross-package imports from cloud/ (excluding cloud/web/) -> backend/
    for (const importerRel of findCrossPackageImporters('cloud', backendCrossTargets, root, {
      excludeDirs: ['web'],
      includeFile: (p) => !p.startsWith('web/'),
    })) {
      cloudSeeds.add(importerRel);
    }

    if (cloudSeeds.size > 0) {
      const cloudGraph = buildRuntimeImportGraph({
        rootDir: resolve(root, 'cloud'),
        includeFile: (p) => !p.startsWith('web/'),
      });
      for (const rel of affectedFiles(cloudGraph, cloudSeeds)) {
        const repoRel = `cloud/${rel}`;
        if (isTestFile(rel) && existing(repoRel)) cloudTests.add(repoRel);
      }
    }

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
  const changedCloudWebFiles = changedFiles.filter((f) => f.startsWith('cloud/web/'));
  const cloudWebFullTrigger = changedFiles.find(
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
    const inputs = new Set<string>();
    const seeds = new Set<string>();
    for (const f of changedCloudWebFiles) {
      if (f.startsWith('cloud/web/src/') && existing(f)) {
        inputs.add(f);
        if (isTsFile(f)) seeds.add(f.slice('cloud/web/src/'.length));
      }
    }

    // The portal draws with the web UI's kit (web/src/ui) and imports the
    // hub's brand: a change to either (or to what they import) runs the
    // portal's tests that reach it.
    const cloudWebCrossTargets = new Set<string>([...backendCrossTargets, ...affectedWebRepoPaths]);
    for (const f of changedFiles) if (f.startsWith('web/src/')) cloudWebCrossTargets.add(f);
    const cloudWebCrossImporters = findCrossPackageImporters('cloud/web/src', cloudWebCrossTargets, root);
    for (const imp of cloudWebCrossImporters) {
      const repoRel = `cloud/web/src/${imp}`;
      if (existing(repoRel)) {
        inputs.add(repoRel);
        seeds.add(imp);
      }
    }

    if (inputs.size > 0) {
      const cwGraph = buildRuntimeImportGraph({
        rootDir: resolve(root, 'cloud/web/src'),
      });
      const predicted = [...affectedFiles(cwGraph, seeds)]
        .filter(isTestFile)
        .map((r) => `cloud/web/src/${r}`)
        .filter(existing)
        .sort();
      selections.push({
        suite: 'cloud-web',
        mode: 'vitest-related',
        reason:
          cloudWebCrossImporters.length > 0 && changedCloudWebFiles.length === 0
            ? `vitest related via cross-package imports (${cloudWebCrossImporters.length} importer${cloudWebCrossImporters.length === 1 ? '' : 's'})`
            : `vitest related (${inputs.size} changed file${inputs.size === 1 ? '' : 's'})`,
        tests: predicted,
        relatedInputs: [...inputs].sort(),
      });
    }
  }

  // --- 8. Orchestration Scripts (if scripts/runner.test.ts exists) ---
  const changedOrchestration = changedFiles.filter(
    (f) =>
      f === 'scripts/lib/runner-utils.ts' ||
      f === 'scripts/check-all.ts' ||
      f === 'scripts/test-all.ts' ||
      f === 'scripts/test-changed.ts' ||
      f === 'scripts/runner.test.ts' ||
      f === 'desktop/junit-reporter.mjs' ||
      f === 'desktop/src/testConsoleGuard.ts',
  );
  if (changedOrchestration.length > 0 && existing('scripts/runner.test.ts')) {
    selections.push({
      suite: 'scripts',
      mode: 'targeted',
      reason: 'orchestration scripts changed',
      tests: ['scripts/runner.test.ts'],
    });
  }

  return { source: '', changedFiles, selections };
}

function resolveVitestCmd(pkgDir: string): string[] {
  const vitestMjs = resolve(pkgDir, 'node_modules/vitest/vitest.mjs');
  if (existsSync(vitestMjs)) return [Bun.which('node') ?? 'node', vitestMjs];
  return [process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm', 'exec', 'vitest'];
}

async function executeSelection(
  sel: SuiteSelection,
  root: string,
  extended: boolean,
  backendParallel: number,
): Promise<{ ok: boolean; durationMs: number }> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) env[k] = v;
  }
  if (extended) env.EXTENDED_TESTS = '1';
  else delete env.EXTENDED_TESTS;

  const pkgDirMap: Record<ChangedSuiteId, string> = {
    backend: resolve(root, 'backend'),
    web: resolve(root, 'web'),
    desktop: resolve(root, 'desktop'),
    site: resolve(root, 'site'),
    mobile: resolve(root, 'mobile'),
    cloud: resolve(root, 'cloud'),
    'cloud-web': resolve(root, 'cloud/web'),
    scripts: root,
  };
  const pkgDir = pkgDirMap[sel.suite];

  const runCmd = async (cmd: string[]): Promise<number> => {
    const proc = Bun.spawn(cmd, {
      cwd: pkgDir,
      stdout: 'inherit',
      stderr: 'inherit',
      env,
    });
    return proc.exited;
  };

  const started = performance.now();
  let exitCode = 0;

  if (sel.suite === 'backend' || sel.suite === 'site' || sel.suite === 'cloud' || sel.suite === 'scripts') {
    const useParallel = sel.suite === 'backend' && backendParallel > 1 && (sel.mode === 'full' || sel.tests.length > 1);
    const parallelArgs = useParallel ? [`--parallel=${backendParallel}`] : [];
    if (sel.mode === 'full') {
      const entry = sel.suite === 'cloud' ? ['test/'] : [];
      exitCode = await runCmd([process.execPath, 'test', ...parallelArgs, ...entry]);
    } else {
      const relFiles = sel.tests.map((t) => relative(pkgDir, resolve(root, t)).replaceAll('\\', '/'));
      exitCode = await runCmd([process.execPath, 'test', ...parallelArgs, '--pass-with-no-tests', ...relFiles]);
    }
  } else if (sel.suite === 'desktop') {
    const nodeExe = Bun.which('node') ?? 'node';
    if (sel.mode === 'full') {
      exitCode = await runCmd([nodeExe, 'test.mjs']);
    } else {
      const names = [...new Set(sel.tests.map((t) => basename(t).replace(/\.test\.tsx?$/, '')))];
      exitCode = await runCmd([nodeExe, 'test.mjs', '--exact', ...names]);
    }
  } else {
    // Vitest suites: web, mobile, cloud-web
    const vitestBase = resolveVitestCmd(pkgDir);
    if (sel.mode === 'full') {
      exitCode = await runCmd([...vitestBase, 'run']);
    } else if (sel.mode === 'vitest-related') {
      const inputs = [...new Set([...(sel.relatedInputs ?? []), ...(sel.extraTests ?? [])])].map((f) =>
        relative(pkgDir, resolve(root, f)).replaceAll('\\', '/'),
      );
      exitCode = await runCmd([...vitestBase, 'related', '--run', '--passWithNoTests', ...inputs]);
    } else {
      const relFiles = sel.tests.map((t) => relative(pkgDir, resolve(root, t)).replaceAll('\\', '/'));
      exitCode = await runCmd([...vitestBase, 'run', '--passWithNoTests', ...relFiles]);
    }
  }

  return { ok: exitCode === 0, durationMs: performance.now() - started };
}

if (import.meta.main) {
  const { values } = parseArgs({
    args: Bun.argv.slice(2),
    options: {
      base: { type: 'string' },
      files: { type: 'string' },
      'dry-run': { type: 'boolean', default: false },
      list: { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
      extended: { type: 'boolean', default: false },
      'backend-parallel': { type: 'string' },
      help: { type: 'boolean', short: 'h', default: false },
    },
    strict: true,
    allowPositionals: false,
  });

  if (values.help) {
    console.log(`Usage: bun scripts/test-changed.ts [options]

Options:
  --base <ref>         Diff against git ref (combines branch commits + working tree)
  --files <a,b,...>    Explicit comma-separated changed files (repo-relative)
  --list, --dry-run    Show selected suites and tests without running them
  --json                   Print selection plan as JSON (implies --dry-run)
  --extended               Run selected tests with EXTENDED_TESTS=1
  --backend-parallel <n>   File-level worker count for backend bun test (default: 2 locally, 1 in CI/extended)
  -h, --help               Show help`);
    process.exit(0);
  }

  const explicitFiles = values.files
    ? values.files
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    : undefined;
  const detected = detectChangedFiles(REPO_ROOT, {
    base: values.base,
    explicitFiles,
  });
  const plan = planChangedTests(detected.files, REPO_ROOT);
  plan.source = detected.source;

  if (values.json) {
    console.log(JSON.stringify(plan, null, 2));
    process.exit(0);
  }

  console.log(`Changed files (${plan.source}): ${plan.changedFiles.length}`);
  if (plan.selections.length === 0) {
    console.log('No affected unit tests for the changed files.');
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
    process.exit(0);
  }

  const extended = values.extended || process.env.EXTENDED_TESTS === '1';
  const backendParallel = resolveBackendParallel({
    explicit: values['backend-parallel'],
    extended,
  });
  const startedAll = performance.now();
  const results: Array<{
    suite: ChangedSuiteId;
    mode: string;
    ok: boolean;
    durationMs: number;
  }> = [];

  for (let i = 0; i < plan.selections.length; i++) {
    const sel = plan.selections[i]!;
    const parallelHint =
      sel.suite === 'backend' && backendParallel > 1 && (sel.mode === 'full' || sel.tests.length > 1)
        ? `, parallel=${backendParallel}`
        : '';
    console.log(`\n==> [${i + 1}/${plan.selections.length}] ${sel.suite} (${sel.mode}: ${sel.reason}${parallelHint})`);
    const res = await executeSelection(sel, REPO_ROOT, extended, backendParallel);
    results.push({
      suite: sel.suite,
      mode: sel.mode,
      ok: res.ok,
      durationMs: res.durationMs,
    });
  }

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
  process.exit(failed === 0 ? 0 : 1);
}
