// Read-only change guidance and explicit local development tasks.
import { parseArgs } from 'node:util';
import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { readRegularSync } from '../backend/shared/host/regular.ts';
import { existsSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { REPO_ROOT, parseCsvList } from './lib/runner-utils.ts';
import { detectChangedFiles, planChangedTests } from './test-changed.ts';

import { printGuidance } from './dev-guidance.ts';
export { guidance } from './dev-guidance.ts';

// A lexical fallback reports paths only. No source text, shell expansion
// or writes to an index are needed to present matches for review.
export function localMatches(query: string, root = REPO_ROOT) {
  if (!query.trim() || query.length > 256 || /[\x00-\x1f]/.test(query)) return { status: 'invalid-query' };
  const result = Bun.spawnSync(
    ['git', 'grep', '--untracked', '-l', '-z', '-F', '-e', query, '--', '*.ts', '*.tsx', '*.mjs', '*.zig', '*.c', '*.h', '*.py', '*.sh'],
    { cwd: root, stdout: 'pipe', stderr: 'ignore', timeout: 10000 },
  );
  if (result.exitCode !== 0 && result.exitCode !== 1) return { status: 'failed' };
  const paths = result.stdout.toString().split('\0').filter(Boolean).sort();
  return { status: 'lexical', count: paths.length, paths: paths.slice(0, 12) };
}

async function run(cmd: string[], cwd: string, report: boolean | ((text: string) => void) = false, env = process.env) {
  const child = Bun.spawn(cmd, {
    cwd,
    env,
    stdin: 'inherit',
    stdout: report ? 'pipe' : 'inherit',
    stderr: 'inherit',
  });
  const interrupt = () => child.kill('SIGINT'),
    terminate = () => child.kill('SIGTERM');
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', terminate);
  try {
    if (child.stdout)
      for await (const chunk of child.stdout) {
        process.stderr.write(chunk);
        if (typeof report === 'function') report(Buffer.from(chunk).toString());
      }
    return await child.exited;
  } finally {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', terminate);
  }
}

// Check just the files named by this query. Matching file hashes say
// nothing about missed symbols, unresolved edges or index completeness.
export function indexFiles(root: string, paths: readonly string[]) {
  const unique = [...new Set(paths)];
  const unknown = () => unique.map((path) => ({ path, state: 'unverified' }));
  try {
    const base = realpathSync(root);
    const file = join(base, '.codegraph', 'codegraph.db');
    if (realpathSync(file) !== file) return unknown();
    const db = new Database(file, { readonly: true });
    try {
      const lookup = db.query<{ content_hash: string; errors: string | null }, [string]>(
        'SELECT content_hash, errors FROM files WHERE path = ?',
      );
      db.exec('BEGIN');
      return unique.map((path) => {
        try {
          if (
            !/^(?:[a-zA-Z0-9_.-]+\/)*[^/\\:]+\.(?:[cm]?[jt]sx?|zig|h)$/.test(path) ||
            path.split('/').some((c) => c === '..' || c === '.')
          )
            return { path, state: 'unverified' };
          const row = lookup.get(path);
          if (!row) return { path, state: 'not-indexed' };
          if (row.errors && row.errors !== '[]') return { path, state: 'parse-error' };
          const source = join(base, path);
          if (!existsSync(source)) return { path, state: 'missing' };
          if (realpathSync(source) !== source || !/^[a-f0-9]{64}$/.test(row.content_hash)) return { path, state: 'unverified' };
          const bytes = readRegularSync(source, 4 << 20, { noFollow: true });
          if (!bytes) return { path, state: 'missing' };
          return {
            path,
            state: createHash('sha256').update(bytes).digest('hex') === row.content_hash ? 'matched' : 'stale',
          };
        } catch {
          return { path, state: 'unverified' };
        }
      });
    } finally {
      db.close();
    }
  } catch {
    return unknown();
  }
}

// Check the same source set used by the ownership inventory. Bound examples
// even on a checkout without an index. Never echo rows from the database.
export function indexCoverage(root: string, files: readonly string[]) {
  const rows = indexFiles(root, files);
  const counts: Record<string, number> = {};
  const examples: typeof rows = [];
  for (const row of rows) {
    counts[row.state] = (counts[row.state] ?? 0) + 1;
    if (row.state !== 'matched' && examples.length < 32) examples.push(row);
  }
  return { scanned: rows.length, counts, examples };
}

function symbols(query: string | undefined) {
  if (!query) return { status: 'not-requested' };
  const local = localMatches(query);
  if (local.status === 'invalid-query') return local;
  if (!existsSync(join(REPO_ROOT, '.codegraph', 'codegraph.db')) || !Bun.which('codegraph')) return { status: 'unavailable', local };
  try {
    const r = Bun.spawnSync(['codegraph', 'query', '--json', '--limit', '12', '--', query], {
      cwd: REPO_ROOT,
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: 10000,
    });
    if (r.exitCode !== 0) return { status: 'failed', local };
    const entries = JSON.parse(r.stdout.toString()) as {
      node: { name: string; filePath: string; startLine: number };
    }[];
    return {
      status: 'index-results',
      files: indexFiles(REPO_ROOT, [...(local.paths ?? []), ...entries.map((e) => e.node.filePath)]),
      local,
      matches: entries.map(({ node }) => ({
        name: node.name,
        path: node.filePath,
        line: node.startLine,
      })),
    };
  } catch {
    return { status: 'failed', local };
  }
}

if (import.meta.main) {
  const [task = 'guide', ...args] = Bun.argv.slice(2);
  if (task === 'inspect') {
    process.exitCode = await run(['node', '--experimental-strip-types', 'e2e/inspect.ts', ...args], REPO_ROOT);
  } else if (task === 'plugin' && args[0] === 'sdk') {
    const { values, positionals } = parseArgs({ args: args.slice(1), allowPositionals: true, options: { id: { type: 'string' } } });
    if (positionals.length !== 1) throw Error('Expected plugin sdk DIR [--id ID]');
    const { exportWorkbench } = await import('./dev-sdk.ts');
    console.log(JSON.stringify(exportWorkbench(REPO_ROOT, positionals[0]!, values.id), null, 2));
  } else if (task === 'plugin' && args[0] !== 'new' && args[0] !== 'verify') {
    process.exitCode = await run([process.execPath, join(REPO_ROOT, 'backend/hosts/bun/main.ts'), 'plugin', ...args], process.cwd());
  } else if (task === 'plugin') {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: { write: { type: 'boolean' }, run: { type: 'boolean' }, packages: { type: 'boolean' } },
    });
    if (positionals[0] === 'verify' && positionals.length === 1 && !values.write) {
      const verify = values.packages
        ? (await import('./dev-packages.ts')).verifyPackages
        : (await import('./dev-plugins.ts')).verifyTemplates;
      const result = await verify(REPO_ROOT, !!values.run, (cmd, cwd) =>
        run(cmd, cwd, true, {
          ...process.env,
          NATIVE_TOOLCHAINS: process.env.NATIVE_TOOLCHAINS || join(REPO_ROOT, '.toolchains'),
          pnpm_config_verify_deps_before_run: 'false',
          pnpm_config_offline: 'true',
          AI_VERIFY_CLIS: '',
          AI_VERIFY_HOME: '',
        }),
      );
      console.log(JSON.stringify(result, null, 2));
      if (result.status === 'failed') process.exitCode = result.code || 1;
      if (result.status === 'different') process.exitCode = 1;
    } else {
      if (positionals.length !== 3 || positionals[0] !== 'new' || values.run || values.packages)
        throw new Error('Expected plugin new command|panel ID [--write] or plugin verify [--packages] [--run]');
      const { createBuiltin } = await import('../backend/scripts/create-builtin.ts');
      console.log(JSON.stringify(await createBuiltin(REPO_ROOT, positionals[2]!, positionals[1]!, values.write), null, 2));
    }
  } else if (task === 'inventory') {
    const { inventory, readerInventory, stateInventory, operationsInventory, pluginInventory } = await import('./dev-inventory.ts');
    const { values } = parseArgs({
      args,
      options: {
        state: { type: 'string' },
        route: { type: 'string' },
        plugin: { type: 'string' },
        operation: { type: 'string' },
        command: { type: 'string' },
        symbol: { type: 'string' },
        'all-projects': { type: 'boolean' },
        store: { type: 'boolean' },
        readers: { type: 'boolean' },
      },
    });
    if (
      [values.state, values.route, values.command, values.plugin, values.operation, values.readers].filter((v) => v !== undefined).length >
      1
    )
      throw new Error('Choose one of --command, --route, --plugin, --operation, --readers or --state');
    if (values['all-projects'] && values.symbol === undefined) throw new Error('Use --all-projects with --state and --symbol');
    if (values.store && (values.state === undefined || values.symbol !== undefined)) throw new Error('Use --store with --state alone');
    if (values.readers) {
      if (values.symbol !== undefined) throw Error('Use --symbol with --state');
      const report = await readerInventory(REPO_ROOT);
      console.log(JSON.stringify(report, null, 2));
      for (const site of report.missing) {
        console.error(
          site.path + ':' + site.line + ':' + site.column,
          site.factory,
          'requires a // @state declaration in its owner module (CONTRIBUTING.md)',
        );
      }
      if (report.missing.length) process.exitCode = 1;
    } else if (values.state !== undefined) {
      const analysis = stateInventory(REPO_ROOT);
      const owner = analysis.owners.find((o) => o.id === values.state);
      if (!owner) throw Error('Unknown state id');
      const symbol =
        values.symbol === undefined
          ? undefined
          : await (
              await import('../backend/scripts/state-references.ts')
            ).stateReferences(REPO_ROOT, owner.owner, values.symbol, new Set(analysis.files), values['all-projects']);
      const store = values.store
        ? await (
            await import('../backend/scripts/state-references.ts')
          ).storeReferences(REPO_ROOT, owner.owner, owner.directImporters, new Set(analysis.files))
        : undefined;
      console.log(JSON.stringify({ ...owner, symbol, store }, null, 2));
    } else {
      if (values.symbol !== undefined) throw Error('Use --symbol with --state');
      const result = [values.route, values.command, values.operation, values.plugin].some((v) => v !== undefined)
        ? operationsInventory()
        : inventory();
      if (values.plugin !== undefined) {
        console.log(JSON.stringify(pluginInventory(result, values.plugin), null, 2));
      } else if (values.operation !== undefined) {
        const { operations, ...scope } = result.layoutInspection;
        const matches = operations.filter((o) => o.op === values.operation || o.name === values.operation || o.sdk === values.operation);
        if (matches.length !== 1) throw Error('Unknown or ambiguous desktop layout operation');
        console.log(JSON.stringify({ ...scope, ...matches[0] }, null, 2));
      } else if (values.command !== undefined) {
        const command = result.commands.find((c) => c.id === values.command);
        if (!command) throw Error('Unknown declared command');
        console.log(JSON.stringify(command, null, 2));
      } else {
        const focus = values.route === undefined ? result : result.hubRoutes.find((r) => r.method + ' ' + r.path === values.route);
        if (!focus) throw Error('Unknown declared route');
        console.log(JSON.stringify(focus, null, 2));
      }
    }
  } else if (task === 'replay') {
    const { readReport, runReplay } = await import('./dev-replay.ts');
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: {
        run: { type: 'boolean' },
        'expected-build': { type: 'string' },
      },
    });
    if (positionals.length !== 1) throw new Error('Expected replay REPORT.json[.gz] [--expected-build ID] [--run]');
    const { plan, build } = readReport(positionals[0]!, values['expected-build']);
    const results = [];
    for (const scene of plan) {
      const passed =
        values.run && scene.available ? await runReplay(scene.id, (argv, output) => run(argv, REPO_ROOT, output ?? true)) : null;
      results.push({
        id: scene.id,
        status: !scene.available ? 'missing' : passed === null ? 'not-run' : passed ? 'passed' : 'failed',
      });
    }
    console.log(JSON.stringify({ format: 1, mode: 'synthetic', build, results }, null, 2));
    if (values.run && (!plan.some((s) => s.available) || results.some((s) => s.status === 'failed'))) process.exitCode = 1;
  } else if (task === 'dataset') {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: {
        list: { type: 'boolean' },
        json: { type: 'boolean' },
      },
    });
    if (!positionals.length && values.list) {
      const { describeDatasets } = await import('./dev-datasets.ts');
      const datasets = await describeDatasets();
      if (values.json) console.log(JSON.stringify({ version: 1, status: 'not-run', datasets }, null, 2));
      else for (const row of datasets) console.log(row.id, row.owner, row.version ?? 'private', row.freshness);
    } else {
      if (positionals.length !== 1) throw new Error('Expected a dataset id or --list');
      const { describeDataset } = await import('./dev-datasets.ts');
      const dataset = await describeDataset(positionals[0]!);
      const argv = ['bun', 'test', ...dataset.replay.map((path) => '../' + path)];
      const startedAt = new Date().toISOString();
      const exitCode = values.list ? null : await run(argv, join(REPO_ROOT, 'backend'), !!values.json);
      const status = exitCode === null ? 'not-run' : exitCode === 0 ? 'passed' : 'failed';
      const report = {
        version: 1,
        dataset,
        mode: 'offline',
        argv,
        cwd: 'backend',
        status,
        exitCode,
        startedAt: values.list ? null : startedAt,
      };
      if (values.json) console.log(JSON.stringify(report, null, 2));
      else console.log(report);
      process.exitCode = exitCode ?? 0;
    }
  } else if (task === 'guide') {
    const { values } = parseArgs({
      args,
      options: {
        files: { type: 'string' },
        base: { type: 'string' },
        symbol: { type: 'string' },
        index: { type: 'boolean' },
        json: { type: 'boolean' },
      },
    });
    const { source, files } = detectChangedFiles(REPO_ROOT, {
      base: values.base,
      explicitFiles: values.files !== undefined ? parseCsvList(values.files) : undefined,
    });
    const plan = planChangedTests(files, REPO_ROOT);
    const { stateInventory, stateImpact } = await import('./dev-inventory.ts');
    const analysis = stateInventory(REPO_ROOT);
    const report = {
      version: 1,
      source,
      files,
      symbols: symbols(values.symbol),
      state: stateImpact(files, analysis),
      index: values.index ? indexCoverage(REPO_ROOT, analysis.files) : undefined,
      suites: plan.selections.map((s) => ({ ...s, status: 'not-run' })),
      checks: plan.checks,
      plugins: plan.plugins,
      limitations: [
        'Matching file hashes do not establish index completeness.',
        'Static imports cannot establish dynamic registrations or external tool compatibility.',
      ],
    };
    if (values.json) console.log(JSON.stringify(report, null, 2));
    else {
      console.log(source, files.length, 'files', report.symbols);
      if (report.index) console.log('Index coverage for inventory files', report.index.scanned, report.index.counts, report.index.examples);
      for (const link of report.state.propagation)
        console.log('State change', link.source, 'via', link.via, 'to', link.target, link.trigger);
      for (const site of report.state.computedImports) console.log('Unresolved import', site.path, site.line);
      for (const s of report.suites) console.log(s.suite, s.mode, s.status, s.reason, s.tests.length, 'tests');
      for (const row of report.state.owners) console.log('state', row.id, row.owner, row.invalidation, row.tests.length, 'candidate tests');
      if (report.state.unclassified.length) console.log('Files with unclassified state signals:', report.state.unclassified.length);
      printGuidance(plan);
      console.log(...report.limitations);
    }
  } else {
    const cmd =
      task === 'playground'
        ? ['node', 'renderer/scripts/playground.mjs']
        : task === 'check'
          ? ['bun', 'scripts/check-all.ts']
          : task === 'test'
            ? ['bun', 'scripts/test-changed.ts']
            : undefined;
    if (!cmd) throw new Error('Expected plugin, inventory, inspect, dataset, replay, guide, test, check or playground');
    let code = await run([...cmd, ...args], REPO_ROOT);
    if (task === 'playground' && code === 0 && args.includes('--check') && !args.includes('--scene') && !args.includes('--case')) {
      code = await run([process.execPath, 'e2e/harness/playgroundInspectionCheck.ts'], REPO_ROOT);
    }
    process.exitCode = code;
  }
}
