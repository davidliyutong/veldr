// Only this table supplies executable names, paths and test patterns. Imported
// reports can select a scenario but cannot supply an argument or a script.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { readRegularSync } from '../backend/shared/host/regular.ts';

const scenarios = [
  {
    id: 'plugin-activation',
    file: 'src/__tests__/diagnosticEvidence.test.ts',
    pattern: 'replays a discarded lazy activation',
    phase: 'discarded',
  },
  {
    id: 'plugin-load-failure',
    file: 'src/__tests__/diagnosticEvidence.test.ts',
    pattern: 'reports a loader exception once',
    scenario: 'plugin-activation',
    phase: 'failed',
    stage: 'load',
    reason: 'exception',
  },
  {
    id: 'plugin-subscription',
    file: 'src/__tests__/plugins.test.ts',
    pattern: 'retains an unrelated subscription and retires each listener and registration independently',
    phase: 'discarded',
  },
  {
    id: 'tool-layout',
    fixture: 'zoom150',
    scene: 'command',
    phase: 'measured',
  },
  {
    id: 'latex-compile',
    file: '../plugins/latex/ui/__tests__/build.test.ts',
    pattern: 'drops late source and compiler replies',
    phase: 'cancelled',
  },
  {
    id: 'latex-compiler-failure',
    file: 'src/__tests__/diagnosticEvidence.test.ts',
    pattern: 'releases retained watches without changing the outcome',
    scenario: 'latex-compile',
    phase: 'failed',
    stage: 'request',
    reason: 'compiler',
  },
  {
    id: 'project-scan',
    file: '../plugins/statistics/ui/__tests__/statistics.test.tsx',
    pattern: 'switching machine or cancelling aborts the scan',
    phase: 'cancelled',
  },
  {
    id: 'pricing-version',
    file: 'src/__tests__/diagnosticEvidence.test.ts',
    pattern: 'distinguishes an old price estimate',
    phase: 'pricing',
  },
] as const;

const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const positive = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
const dimension = (v: unknown): v is number => positive(v) && v <= 65535;
// Use the Playground's single CSS pixel tolerance for rounded bounds.
const overflow = (g: unknown) =>
  object(g) && dimension(g.width) && dimension(g.viewport) && dimension(g.scale) && dimension(g.overflow) && g.overflow > 1;

export function replayPlan(input: unknown) {
  if (!object(input) || input.format !== 1) throw new Error('unsupported diagnostic format');
  const steps = object(input.timeline) ? input.timeline.steps : [];
  if (!Array.isArray(steps) || steps.length > 512) throw new Error('invalid diagnostic timeline');
  const ready = new Set<Scenario['id']>();
  const active = new Map<number, { owner: number; last: number; invalidated: boolean; scenario: string }>();
  let last = 0;
  for (const step of steps) {
    if (!object(step) || !positive(step.seq) || step.seq <= last || !positive(step.action) || !positive(step.owner))
      throw new Error('invalid step');
    last = step.seq;
    if (step.phase === 'start' && step.seq === step.action && step.parent === undefined && typeof step.scenario === 'string') {
      active.set(step.action, { owner: step.owner, last: step.seq, invalidated: false, scenario: step.scenario });
      continue;
    }
    const prev = active.get(step.action);
    // A broken link cannot be skipped to attach a later result to an
    // earlier event. Interleaved actions keep their own chains.
    if (!prev || prev.last !== step.parent || prev.owner !== step.owner || prev.scenario !== step.scenario) {
      active.delete(step.action);
      continue;
    }
    if (!prev.invalidated && step.phase === 'invalidated') {
      prev.invalidated = true;
      prev.last = step.seq;
      continue;
    }
    active.delete(step.action);
    if (prev.invalidated !== (step.phase === 'discarded')) continue;
    const scene = scenarios.find((s) => {
      if (s.phase === 'pricing' || s.phase !== step.phase) return false;
      if (s.phase === 'failed') return s.scenario === step.scenario && s.stage === step.stage && s.reason === step.reason;
      return s.id === step.scenario;
    });
    if (scene && (scene.id !== 'tool-layout' || overflow(step.geometry))) ready.add(scene.id);
  }
  const costs = object(input.pricing) ? input.pricing.costs : null;
  if (
    object(costs) &&
    Array.isArray(costs.nodes) &&
    costs.nodes.length <= 128 &&
    typeof costs.expected === 'string' &&
    /^[0-9a-f]{12}$/.test(costs.expected)
  ) {
    const expected = costs.expected;
    if (
      costs.nodes.some(
        (n) =>
          object(n) &&
          ((n.state === 'missing' && n.version === null) ||
            (n.state === 'different' && typeof n.version === 'string' && /^[0-9a-f]{12}$/.test(n.version) && n.version !== expected)),
      )
    )
      ready.add('pricing-version');
  }
  return scenarios.map((s) => ({
    id: s.id,
    available: ready.has(s.id),
    argv: command(s),
  }));
}

type Scenario = (typeof scenarios)[number];
const command = (s: Scenario) =>
  s.id === 'tool-layout'
    ? ['node', 'renderer/scripts/playground.mjs', '--check', '--case', s.fixture, '--scene', s.scene]
    : ['pnpm', '-C', 'renderer', 'test', s.file, '-t', s.pattern];

export async function runReplay(
  id: Scenario['id'],
  run: (argv: string[], output?: (chunk: string) => void) => Promise<number>,
): Promise<boolean> {
  const scene = scenarios.find((s) => s.id === id);
  if (!scene) return false;
  let dir: string | undefined;
  try {
    if (scene.id === 'tool-layout') {
      // A partial fixture also exits successfully. Require exactly the
      // requested Chromium check, without saving screenshots or a baseline.
      let output = '';
      const code = await run(command(scene), (chunk) => {
        if (output.length <= 65536) output += chunk;
      });
      if (code !== 0 || output.length > 65536) return false;
      const results = output.split(/\r?\n/).filter((line) => /^(PASS|PARTIAL|FAIL)\b/.test(line));
      return results.length === 1 && results[0] === `PASS ${scene.fixture} ${scene.scene}`;
    }
    // Vitest can exit successfully with every test skipped after a rename.
    dir = mkdtempSync(join(tmpdir(), 'dev-replay-'));
    const path = join(dir, 'result.json');
    if (await run([...command(scene), '--reporter=default', '--reporter=json', '--outputFile.json=' + path])) return false;
    const bytes = readRegularSync(path, 1 << 20, { noFollow: true });
    if (!bytes) return false;
    const report: unknown = JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(bytes));
    if (
      !object(report) ||
      report.success !== true ||
      report.numPassedTests !== 1 ||
      !Array.isArray(report.testResults) ||
      report.testResults.length !== 1
    )
      return false;
    const file: unknown = report.testResults[0];
    if (
      !object(file) ||
      typeof file.name !== 'string' ||
      !file.name.replaceAll('\\', '/').endsWith('/' + scene.file.replace(/^\.\.\//, '')) ||
      !Array.isArray(file.assertionResults)
    )
      return false;
    const matches = file.assertionResults.filter(
      (a: unknown) => object(a) && typeof a.title === 'string' && a.title.startsWith(scene.pattern),
    );
    return matches.length === 1 && matches[0].status === 'passed';
  } catch {
    return false;
  } finally {
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
}

const buildId = (s: unknown) =>
  typeof s === 'string' &&
  s.length <= 100 &&
  /^(?:dev|v?\d+\.\d+\.\d+(?:-\d+-g[a-f0-9]{7,40})?(?:-dirty(?:\.\d+)?)?|[a-f0-9]{7,40})$/.test(s)
    ? s
    : null;

export function readReport(path: string, expectedBuild?: string) {
  const max = 1024 * 1024;
  const bytes = readRegularSync(path, max, { noFollow: true });
  if (!bytes) throw new Error('missing diagnostic report');
  let value: unknown;
  try {
    const data = bytes[0] === 31 && bytes[1] === 139 ? gunzipSync(bytes, { maxOutputLength: max }) : bytes;
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data));
  } catch {
    throw new Error('invalid diagnostic report');
  }
  const plan = replayPlan(value);
  const expected = buildId(expectedBuild);
  if (expectedBuild !== undefined && !expected) throw new Error('invalid expected build');
  const hub = object(value) && object(value.build) ? buildId(value.build.hub) : null;
  // Expected builds come from the investigator, never the imported report.
  return { plan, build: { hub, expected, status: !expected || !hub ? 'missing' : expected === hub ? 'matched' : 'different' } };
}
