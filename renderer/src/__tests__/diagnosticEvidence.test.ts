import { expect, it, vi } from 'vitest';
import { evidence, evidenceRecorder } from '../platform/diagnosticEvidence';
import { createPluginHost, createServiceRegistry } from '../plugin-host/platform';

it('bounds the local timeline and forgets actions still open when its owner changes', () => {
  let tick = 0;
  const r = evidenceRecorder(() => tick);
  const finish = r.begin('latex-compile', {});
  for (let i = 0; i < 140; i++) r.begin('tool-layout', {});
  expect(r.snapshot().dropped).toBeGreaterThan(0);
  tick += 1_000_000;
  expect(r.snapshot().steps).toEqual([]);
  r.clear();
  finish('committed');
  expect(r.snapshot()).toEqual({ steps: [], dropped: 0 });
});

it('replays a discarded lazy activation in causal order without the plugin id or its code', async () => {
  const host = createPluginHost({ services: createServiceRegistry() });
  const id = 'sensitive-fixture-name';
  let ready!: () => void;
  const wait = new Promise<undefined>((r) => {
    ready = () => r(undefined);
  });
  evidence.setEnabled(true);
  host.register({ id, load: () => wait });
  const first = host.activate(id);
  host.deactivate(id);
  host.register({ id });
  expect(await host.activate(id)).toBe(true);
  ready();
  expect(await first).toBe(false);
  await wait;
  await Promise.resolve();
  const timeline = evidence.snapshot();
  expect(JSON.stringify(timeline)).not.toContain(id);
  const old = timeline.steps.filter((e) => e.owner === 1);
  expect(old.map((e) => e.phase)).toEqual(['start', 'invalidated', 'discarded']);
  expect(old[1]).toMatchObject({ stage: 'load', reason: 'deactivated' });
  expect(old[2]!.parent).toBe(old[1]!.seq);
  const next = timeline.steps.filter((e) => e.owner === 2);
  expect(next.map((e) => e.phase)).toEqual(['start', 'committed']);
  expect(next[1]!.seq).toBeLessThan(old[2]!.seq);
  host.deactivate(id);
  evidence.setEnabled(false);
});

it('reports a loader exception once even when fault handling retires the activation', async () => {
  const host = createPluginHost({ services: createServiceRegistry() });
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  evidence.setEnabled(true);
  try {
    host.register({
      id: 'fixture',
      load: async () => {
        throw new Error('private');
      },
    });
    expect(await host.activate('fixture')).toBe(false);
    await Promise.resolve();
    const { steps } = evidence.snapshot();
    expect(steps.map((s) => s.phase)).toEqual(['start', 'failed']);
    expect(steps[1]).toMatchObject({ stage: 'load', reason: 'exception' });
    expect(JSON.stringify(steps)).not.toContain('private');
  } finally {
    evidence.setEnabled(false);
    warn.mockRestore();
  }
});

it('releases retained watches without changing the outcome or recording a remote error string', () => {
  let now = 1;
  const r = evidenceRecorder(() => now);
  const task = r.task('latex-compile', {});
  now = 5;
  task.stage('request');
  now = 11;
  task.fail('compiler', { retainWatches: true });
  expect(task.signal.aborted).toBe(false);
  task.abort('inputs-changed');
  expect(task.signal.aborted).toBe(true);
  task.commit();
  const scan = r.task('project-scan', {});
  scan.fail('private');
  expect(scan.signal.aborted).toBe(true);
  expect(r.snapshot().steps).toMatchObject([
    { phase: 'start' },
    { phase: 'failed', stage: 'request', reason: 'compiler', stageMs: 6, elapsedMs: 10 },
    { phase: 'start' },
    { phase: 'failed', reason: 'unknown' },
  ]);
});

it('distinguishes an old price estimate, missing node versions and a response after reset without identifying the models', async () => {
  const { pricingObserver } = await import('../core/pricingEvidence');
  const recorder = pricingObserver();
  const report = recorder.capture();
  const current = 'a'.repeat(64),
    older = 'b'.repeat(64);
  report.status({
    version: current,
    checkedAt: '2026-12-10T01:00:00Z',
    attemptedAt: '2026-12-11T01:00:00Z',
    available: { verifiedAt: '2026-12-09T01:00:00Z', version: older },
  });
  report.costs({
    priceVersion: current,
    machines: {
      'private-machine': { priceVersion: older, unpriced: ['private-model'] },
      legacy: {},
      other: { priceVersion: current },
    },
  });
  const snap = recorder.snapshot();
  expect(snap.costs?.nodes.map((n) => n.state)).toEqual(['different', 'missing', 'matched']);
  expect(snap.costs?.nodes[0]?.unpriced).toBe(1);
  expect(snap.costs?.ambiguous).toBeNull();
  report.costs({
    priceVersion: current,
    machines: {
      one: { priceVersion: current, prefixConflicts: 1, unpriced: ['private-model'] },
      two: { priceVersion: current, prefixConflicts: 0 },
    },
  });
  expect(recorder.snapshot().costs?.ambiguous).toBe(1);
  expect(JSON.stringify(recorder.snapshot())).not.toContain('private-');
  report.costs({ priceVersion: current, machines: { one: { priceVersion: current, prefixConflicts: 2, unpriced: ['private-model'] } } });
  expect(recorder.snapshot().costs?.ambiguous).toBeNull();
  expect(snap.status?.checkedAt).not.toEqual(snap.status?.attemptedAt);
  expect(JSON.stringify(snap)).not.toContain('private-');
  recorder.clear();
  report.status({ version: older });
  expect(recorder.snapshot().status).toBeNull();
});

it('binds only validated compile spans to the matching action, including legacy and revoked responses', () => {
  const recorder = evidenceRecorder(() => 42);
  const finish = recorder.begin('latex-compile', {});
  const other = recorder.begin('latex-compile', {});
  const secret = 'private-project';
  const spans = { hubMs: 32, node: { prepareMs: 4, compileMs: 24, filename: secret }, args: secret };
  other('failed', undefined, { hubMs: 7 });
  finish('committed', undefined, spans);
  recorder.begin('latex-compile', {})('failed', undefined, { hubMs: -1, node: spans.node });
  recorder.begin('latex-compile', {})('cancelled', undefined, spans);
  const snapshot = recorder.snapshot();
  expect(snapshot.steps[2]).toMatchObject({ parent: 2, execution: { hubMs: 7 } });
  expect(snapshot.steps[3]).toMatchObject({ parent: 1, execution: { hubMs: 32, node: { prepareMs: 4, compileMs: 24 } } });
  expect(snapshot.steps[5]?.execution).toBeUndefined();
  expect(snapshot.steps[7]?.execution).toBeUndefined();
  expect(JSON.stringify(snapshot)).not.toContain(secret);
  const late = recorder.begin('latex-compile', {});
  recorder.setEnabled(false);
  late('committed', undefined, spans);
  expect(recorder.snapshot().steps).toEqual([]);
});

it('records only bounded counts for a scan and strips extra layout and node data', () => {
  const r = evidenceRecorder(() => 10);
  const resources = { capacity: 2, running: 0, draining: 1, oldestMs: 36, completed: 3, cancelled: 1, timedOut: 0, failed: 0, busy: 2 };
  const node = { visited: 10, directories: 3, pendingCalls: 1, scanMs: 36, path: 'private', resources: { ...resources, path: 'private' } };
  const valid = { hubMs: 37, node, outcome: 'partial' };
  r.begin('project-scan', {})('committed', undefined, valid);
  r.begin('project-scan', {})('committed', undefined, { ...valid, node: { ...node, directories: 22 } });
  r.begin('project-scan', {})('committed', undefined, { ...valid, outcome: 'private' });
  r.begin('project-scan', {})('cancelled', undefined, valid);
  const layout = { width: 10, overflow: 1, viewport: 30, scale: 100, filename: 'private' };
  r.begin('tool-layout', {})('measured', layout);
  const { steps } = r.snapshot();
  expect(steps[1]?.execution).toEqual({
    hubMs: 37,
    node: { visited: 10, directories: 3, pendingCalls: 1, scanMs: 36, resources },
    outcome: 'partial',
  });
  expect(steps[3]?.execution).toEqual({ hubMs: 37, outcome: 'partial' });
  expect(steps[5]?.execution).toBeUndefined();
  expect(steps[7]?.execution).toBeUndefined();
  expect(steps[9]?.geometry).toMatchObject({ width: 10 });
  expect(JSON.stringify(steps)).not.toContain('private');
});

it('keeps cancellation timing independent of the current reply and excludes unrelated node fields', () => {
  const r = evidenceRecorder(() => 0);
  const counts = { capacity: 1, running: 0, draining: 0, oldestMs: 0, completed: 1, cancelled: 1, timedOut: 0, failed: 0, busy: 0 };
  const released = { workMs: 14, cleanupMs: 8, released: true };
  for (const lastCancellation of [
    { ...released, reason: 'private' },
    { ...released, released: false },
    { ...released, cleanupMs: Infinity },
  ]) {
    r.task('latex-compile', {}).commit({ hubMs: 91, node: { prepareMs: 10, compileMs: 77, resources: { ...counts, lastCancellation } } });
  }
  const steps = r.snapshot().steps.filter((s) => s.phase === 'committed');
  expect(steps.map((s) => s.execution?.node?.resources)).toEqual([{ ...counts, lastCancellation: released }, counts, counts]);
});

it.each(['expiry', 'eviction'])('links a matched cancellation only while the original action survives %s', (cause) => {
  let tick = 0;
  const recorder = evidenceRecorder(() => tick);
  const view = {};
  const first = recorder.task('latex-compile', view);
  const key = first.headers()['X-Task-Trace']!;
  expect(key).toMatch(/^[0-9a-f]{32}$/);
  tick++;
  first.abort('user');
  const lastCancellation = { workMs: 10, cleanupMs: 2, released: true, matched: true };
  const resources = {
    capacity: 1,
    running: 0,
    draining: 0,
    oldestMs: 0,
    completed: 1,
    cancelled: 1,
    timedOut: 0,
    failed: 0,
    busy: 0,
    lastCancellation,
  };
  const result = { hubMs: 12, node: { prepareMs: 2, compileMs: 8, resources } };
  const other = recorder.task('latex-compile', {});
  expect(other.headers()['X-Task-Trace']).not.toContain(key);
  other.commit(result);
  const next = recorder.task('latex-compile', view);
  const pair = next.headers()['X-Task-Trace']!;
  expect(pair.split(':')[1]).toBe(key);
  next.commit(result);
  const snapshot = recorder.snapshot();
  expect(snapshot.steps[3]?.execution?.cancelledAction).toBeUndefined();
  expect(snapshot.steps[5]?.execution?.cancelledAction).toBe(snapshot.steps[1]?.action);
  expect(JSON.stringify(snapshot)).not.toContain(key);
  expect(JSON.stringify(snapshot)).not.toContain(pair.split(':')[0]!);
  // Evict only the start. The cancellation and its later measurement still exist.
  if (cause === 'expiry') tick = 15 * 60_000;
  else {
    for (let i = snapshot.steps.length; i <= 512; i++) {
      tick += 10;
      recorder.begin('tool-layout', view);
    }
  }
  const retained = recorder.snapshot().steps;
  expect(retained[0]?.phase).toBe('cancelled');
  const measured = retained.find((s) => s.seq === snapshot.steps[5]!.seq)?.execution;
  expect(measured?.cancelledAction).toBeUndefined();
  expect(measured?.node?.resources?.lastCancellation?.cleanupMs).toBe(2);
  const stale = recorder.task('latex-compile', view);
  expect(stale.headers()['X-Task-Trace']).not.toContain(key);
  recorder.clear();
  expect(stale.headers()).toEqual({});
  recorder.setEnabled(false);
  expect(recorder.task('project-scan', view).headers()).toEqual({});
});
