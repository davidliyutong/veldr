// Standard tests cannot wait on real time or require host programs.
// Only explicitly gated integration tests can start processes. Keep
// Bun.which inside extended tests even when the integration suite opts in.
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { loadAllowlist, reconcileAllowlist } from './allowlists.ts';
import traverse, { type Binding, type NodePath } from '@babel/traverse';
import { traverseFast, type CallExpression, type OptionalCallExpression, type Node, type File, type Program } from '@babel/types';
import { extractImports, parseSource, propertyName } from './import-graph.ts';

export const TEST_HYGIENE_ALLOWLIST = 'test-hygiene';

/** Package roots scanned for unit tests (`*.test.ts`, `*.test.tsx`). */
export const TEST_PACKAGE_ROOTS: readonly string[] = ['backend', 'plugins', 'packages', 'renderer', 'desktop', 'mobile', 'site', 'cloud'];

export type HygieneRule =
  | 'no-bun-which'
  | 'no-build-script'
  | 'no-subprocess'
  | 'unguarded-integration-test'
  | 'no-bun-sleep'
  | 'no-timers-promises'
  | 'no-real-settimeout'
  | 'no-real-setinterval'
  | 'no-sleep-helper'
  | 'no-atomics-wait';

export interface HygieneFinding {
  file: string;
  line: number;
  rule: HygieneRule;
  detail: string;
}

export interface HygieneReport {
  files: number;
  findings: HygieneFinding[];
  violations: HygieneFinding[];
  stale: string[];
  allowlistedCount: number;
}

const CHILD_PROC_FNS = new Set(['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']);
const EXECA_FNS = new Set(['execa', 'execaSync', 'execaCommand', 'execaCommandSync', '$']);
const TIMERS_PROMISES_FNS = new Set(['setTimeout', 'setInterval']);
const EXTENDED_TEST_NAMES = new Set(['extended', 'extendedDescribe']);

type Call = CallExpression | OptionalCallExpression;

function isCall(node: Node): node is Call {
  return node.type === 'CallExpression' || node.type === 'OptionalCallExpression';
}

function extended(node: Node): boolean {
  if (!isCall(node)) return false;
  const first = isCall(node.callee) ? node.callee : node;
  const target = first.callee;
  if (target.type === 'Identifier') return EXTENDED_TEST_NAMES.has(target.name);
  if (target.type !== 'MemberExpression' || target.object.type !== 'Identifier') return false;
  if (EXTENDED_TEST_NAMES.has(target.object.name)) return true;
  if (first === node || !['test', 'it', 'describe'].includes(target.object.name)) return false;
  if (!['skipIf', 'if'].includes(propertyName(target) ?? '')) return false;
  let optIn = false;
  traverseFast(first, (part) => {
    if (part.type === 'Identifier' && part.name === 'EXTENDED_TESTS') optIn = true;
  });
  return optIn;
}

// Use lexical bindings. A parameter shadowing a helper, a type reference and
// a similarly named method must not all create the same graph edge.
function extendedHelpers(program: NodePath<Program>) {
  const helpers = new Map<Node, Binding>();
  for (const binding of Object.values(program.scope.bindings)) {
    const path = binding.path;
    if (path.isFunctionDeclaration()) helpers.set(path.node, binding);
    else if (path.isVariableDeclarator() && path.get('init').isFunction()) helpers.set(path.node.init!, binding);
  }
  const edges = new Map<Node, Node[]>();
  const reachable = new Set<Node>();
  for (const [helper, binding] of helpers) {
    for (const ref of binding.referencePaths) {
      const owner = ref.findParent((p) => helpers.has(p.node) || extended(p.node));
      if (!owner) reachable.add(helper);
      else if (helpers.has(owner.node)) {
        const next = edges.get(owner.node) ?? [];
        next.push(helper);
        edges.set(owner.node, next);
      }
    }
  }
  // Set iteration follows items added while tracing transitive helpers.
  for (const fn of reachable) for (const target of edges.get(fn) ?? []) reachable.add(target);
  return new Set([...helpers.keys()].filter((fn) => !reachable.has(fn)));
}

function buildArgument(call: Call): string | undefined {
  const strings: string[] = [];
  for (const arg of call.arguments)
    traverseFast(arg, (part) => {
      if (part.type === 'StringLiteral') strings.push(part.value);
      if (part.type === 'TemplateElement') strings.push(part.value.cooked ?? part.value.raw);
    });
  const joined = strings.join(' ');
  if (/(?:^|[\s/\\])scripts\/build\.ts\b/.test(joined)) return 'scripts/build.ts';
  if (/(?:^|[\s/\\])native\/build\.sh\b/.test(joined) || (strings.includes('native') && strings.includes('build.sh'))) {
    // Allow `--print-matrix` dry-run metadata check? Still flagged as subprocess unless allowlisted,
    // only flag build invocations as `no-build-script` when not `--print-matrix`.
    if (!strings.includes('--print-matrix')) return 'native/build.sh';
  }
  if (strings.includes('build') && strings.includes('--compile')) return 'bun build --compile';
  return undefined;
}

function gatedIntegration(file: File): boolean {
  let readsEnv = false;
  let gate = false;
  traverseFast(file, (node) => {
    if (
      node.type === 'MemberExpression' &&
      node.object.type === 'MemberExpression' &&
      node.object.object.type === 'Identifier' &&
      node.object.object.name === 'process' &&
      propertyName(node.object) === 'env'
    )
      readsEnv = true;
    if (isCall(node) && (propertyName(node.callee) === 'skipIf' || extended(node))) gate = true;
  });
  return readsEnv && gate;
}

function importedFunction(binding: Binding | undefined, member: string | undefined) {
  const path = binding?.path;
  const decl = path?.parentPath;
  if (!path || !decl?.isImportDeclaration() || decl.node.importKind === 'type') return;
  const source = decl.node.source.value.replace(/^node:/, '');
  if (path.isImportSpecifier() && path.node.importKind !== 'type' && !member) return { source, name: propertyName(path.node.imported)! };
  if (path.isImportNamespaceSpecifier() || path.isImportDefaultSpecifier()) return { source, name: member ?? 'default' };
}

// Setup hooks affect their enclosing suite. An inline change, including
// restoring the clock, applies only within the current callback or block.
function timerScope(path: NodePath): NodePath {
  return path.findParent((p) => p.isBlockStatement() || p.isFunction() || p.isProgram())!;
}

function timerChange(path: NodePath<Call>, name: string, modes: Map<Node, boolean>) {
  const call = path.node;
  const fn = call.callee;
  const mock = fn.type === 'MemberExpression' && propertyName(fn.object) === 'timers';
  const enable = name === 'useFakeTimers' || (mock && name === 'enable');
  if (!enable && name !== 'useRealTimers' && !(mock && name === 'reset')) return false;
  const advancing = call.arguments.some(
    (arg) =>
      arg.type === 'ObjectExpression' &&
      arg.properties.some(
        (p) =>
          p.type === 'ObjectProperty' && propertyName(p.key) === 'shouldAdvanceTime' && p.value.type === 'BooleanLiteral' && p.value.value,
      ),
  );
  const scope = timerScope(path);
  const fnScope = scope.isFunction() ? scope : scope.parentPath;
  const hook = fnScope?.isFunction() && fnScope.parentPath;
  modes.set(scope.node, enable && !advancing);
  if (hook && hook.isCallExpression() && ['beforeEach', 'beforeAll'].includes(propertyName(hook.node.callee) ?? ''))
    modes.set(timerScope(hook).node, enable && !advancing);
  return true;
}

export function analyzeTestFile(relPath: string, src: string): HygieneFinding[] {
  const file = parseSource(src, relPath);
  const findings: HygieneFinding[] = [];
  const integration =
    (relPath.startsWith('backend/') || /^plugins\/[^/]+\/tests\/integration\//.test(relPath)) &&
    /(?:^|\/)integration\.test\.ts$/.test(relPath);
  const gated = integration && gatedIntegration(file);
  if (integration && !gated) {
    findings.push({
      file: relPath,
      line: 1,
      rule: 'unguarded-integration-test',
      detail: 'integration.test.ts must be gated by an explicit process.env.* opt-in skipIf guard',
    });
  }
  if (!gated) {
    for (const ref of extractImports(file)) {
      if (!ref.typeOnly && /(?:^|\/)scripts\/build(?:\.ts)?$/.test(ref.specifier))
        findings.push({
          file: relPath,
          line: ref.line,
          rule: 'no-build-script',
          detail: 'imports ' + ref.specifier + ' in a standard test',
        });
    }
  }

  const modes = new Map<Node, boolean>();
  let exempt: ReadonlySet<Node>;
  function inspect(path: NodePath<Call>) {
    const call = path.node;
    if (extended(call)) {
      path.skip();
      return;
    }
    const callee = call.callee;
    const name = propertyName(callee);
    if (!name || timerChange(path, name, modes)) return;
    const member = callee.type === 'MemberExpression' || callee.type === 'OptionalMemberExpression';
    const object = member ? callee.object : callee;
    if (object.type !== 'Identifier') return;
    const binding = path.scope.getBinding(object.name);
    const builtin = member && !binding ? object.name : undefined;
    const report = (rule: HygieneRule, detail: string) => {
      findings.push({ file: relPath, line: callee.loc!.start.line, rule, detail });
    };
    if (builtin === 'Bun' && name === 'which') return report('no-bun-which', 'Bun.which() probes the host PATH');
    if (gated) return;
    if (builtin === 'Bun' && (name === 'sleep' || name === 'sleepSync'))
      return report('no-bun-sleep', 'Bun.' + name + '() waits on real time');
    if (builtin === 'Atomics' && name === 'wait') return report('no-atomics-wait', 'Atomics.wait() blocks the test thread');
    const target = importedFunction(binding, member ? name : undefined);
    const label = member ? object.name + '.' + name : name;
    if (
      (builtin === 'Bun' && (name === 'spawn' || name === 'spawnSync')) ||
      (target?.source === 'child_process' && CHILD_PROC_FNS.has(target.name)) ||
      (target?.source === 'execa' && (target.name === 'default' || EXECA_FNS.has(target.name)))
    ) {
      const build = buildArgument(call);
      return build ? report('no-build-script', label + '() invokes ' + build) : report('no-subprocess', label + '() starts a subprocess');
    }
    if (target?.source === 'timers/promises' && TIMERS_PROMISES_FNS.has(target.name))
      return report('no-timers-promises', label + '() uses timers/promises');
    const sleep = !member && name === 'sleep';
    if (!sleep && (!TIMERS_PROMISES_FNS.has(name) || binding || (member && builtin !== 'globalThis' && builtin !== 'window'))) return;
    const clock = path.findParent((p) => modes.has(p.node));
    if (clock && modes.get(clock.node)) return;
    if (name === 'setInterval') return report('no-real-setinterval', 'setInterval() without fake timers');
    const delay = call.arguments[sleep ? 0 : 1];
    if ((!sleep && !delay) || (delay?.type === 'NumericLiteral' && delay.value === 0)) return;
    const preview = delay ? src.slice(delay.start!, delay.end!).slice(0, 32) : '';
    report(sleep ? 'no-sleep-helper' : 'no-real-settimeout', label + '() waits on real time (' + preview + ')');
  }

  traverse(file, {
    Program(path) {
      exempt = extendedHelpers(path);
    },
    Function(path) {
      if (exempt.has(path.node)) path.skip();
    },
    CallExpression: inspect,
    OptionalCallExpression: inspect,
  });
  return findings;
}

/** Walks `TEST_PACKAGE_ROOTS` collecting all `*.test.ts` and `*.test.tsx` files. */
export function collectTestFiles(root: string, packages: readonly string[] = TEST_PACKAGE_ROOTS): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.name === 'node_modules' || e.name === 'dist' || e.name === '.git' || e.name === 'testdata') continue;
      const full = join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else if (/\.test\.tsx?$/.test(e.name)) out.push(relative(root, full).replaceAll('\\', '/'));
    }
  };
  for (const pkg of packages) walk(resolve(root, pkg));
  return out.sort();
}

export const findingAllowlistKey = (f: Pick<HygieneFinding, 'file' | 'rule'>): string => `${f.file} [${f.rule}]`;

/** Runs static test hygiene checks across all packages, reconciling against
 * `spec/allowlists/test-hygiene.json` unless `allowlistKeys` is explicitly provided. */
export function checkTestHygiene(
  root: string,
  opts: { packages?: readonly string[]; allowlistKeys?: ReadonlySet<string> } = {},
): HygieneReport {
  const files = collectTestFiles(root, opts.packages);
  const findings: HygieneFinding[] = [];
  for (const rel of files) {
    const src = readFileSync(resolve(root, rel), 'utf8');
    findings.push(...analyzeTestFile(rel, src));
  }
  const allowed = opts.allowlistKeys ?? loadAllowlist(root, TEST_HYGIENE_ALLOWLIST).keys;
  const foundKeys = new Set(findings.map(findingAllowlistKey));
  const reconciled = reconcileAllowlist(allowed, foundKeys);
  const unexpectedSet = new Set(reconciled.unexpected);
  const violations = findings.filter((f) => unexpectedSet.has(findingAllowlistKey(f)));

  return {
    files: files.length,
    findings,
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
      scan: { type: 'boolean', default: false },
      root: { type: 'string' },
    },
    strict: true,
    allowPositionals: false,
  });
  const root = values.root ? resolve(values.root) : resolve(dirname(import.meta.path), '../..');
  if (values.scan) {
    const report = checkTestHygiene(root, { allowlistKeys: new Set() });
    const byPkg = new Map<string, Map<string, HygieneFinding[]>>();
    for (const f of report.findings) {
      const pkg = f.file.split('/')[0]!;
      if (!byPkg.has(pkg)) byPkg.set(pkg, new Map());
      const byFile = byPkg.get(pkg)!;
      if (!byFile.has(f.file)) byFile.set(f.file, []);
      byFile.get(f.file)!.push(f);
    }
    const uniqueKeys = new Set(report.findings.map(findingAllowlistKey));
    console.log(
      `test-hygiene scan: ${report.findings.length} finding(s) (${uniqueKeys.size} file-rule pairs) across ${report.files} test files`,
    );
    for (const [pkg, byFile] of [...byPkg.entries()].sort()) {
      const pkgKeys = new Set([...byFile.values()].flat().map(findingAllowlistKey));
      console.log(`\n=== ${pkg}/ (${byFile.size} files, ${pkgKeys.size} file-rule entries) ===`);
      for (const [file, list] of [...byFile.entries()].sort()) {
        const rules = [...new Set(list.map((x) => x.rule))].sort();
        const lines = list.map((x) => `${x.line}:${x.rule}`).join(', ');
        console.log(`  ${file} [${rules.join(', ')}] -> ${lines}`);
      }
    }
    process.exit(0);
  }

  const report = checkTestHygiene(root);
  for (const v of report.violations) {
    console.error(`${v.file}:${v.line}: [${v.rule}] ${v.detail}`);
  }
  for (const k of report.stale) {
    console.error(`spec/allowlists/${TEST_HYGIENE_ALLOWLIST}.json: stale entry '${k}' no longer occurs — remove it`);
  }
  const failed = report.violations.length + report.stale.length;
  if (failed > 0) {
    console.error(
      `test-hygiene: ${report.violations.length} violation(s), ${report.stale.length} stale allowlist entr(ies) across ${report.files} test files`,
    );
    process.exit(1);
  }
  console.log(`test-hygiene: checked ${report.files} test files (0 violations, ${report.allowlistedCount} allowlisted)`);
}
