import { expect, test } from 'bun:test';
import { extended } from '../backend/shared/testdata/extended.ts';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { gzipSync } from 'node:zlib';
import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import type { InspectionOutput } from '../packages/desktop-contract/src/contract/inspection.ts';
import { pluginImpact } from './dev-guidance.ts';
import { indexCoverage, indexFiles, guidance, datasetStatus, datasetDetails, localMatches } from './dev.ts';
test('shows integration obligations even without affected unit tests', () => {
  const checks = guidance(['native/pty-holder/protocol.h', 'e2e/cloud-mobile.test.ts']);
  expect(checks.map((c) => c.command)).toEqual([
    'cd backend && EXTENDED_TESTS=1 bun test machine/termcore',
    'native/build.sh release rtc && bun test e2e/cloud-mobile.test.ts',
  ]);
  expect(checks.every((c) => c.status === 'not-run')).toBe(true);
});

test('shared HTTP and usage changes select the plugin scenario once per input', () => {
  const scenario = 'plugins/usage/tests/usage.spec.ts';
  const paths = ['backend/shared/lib/http.ts', 'plugins/usage/machine/scan.ts', 'plugins/usage/ui/UsagePanel.tsx', scenario];
  const checks = guidance(paths);
  expect(
    checks
      .filter((c) => c.command === "make e2e E2E_ARGS='" + scenario + "'")
      .map((c) => c.path)
      .sort(),
  ).toEqual([...paths].sort());
  expect(checks.every((c) => c.status === 'not-run')).toBe(true);
});

test('changes to the layout transports select discovered desktop plugin exercises and emit none when absent', async () => {
  for (const f of [
    'plugins/inspection/desktop/delegation.ts',
    'desktop/src/pluginHost.ts',
    'backend/kernel/access/routes.ts',
    'backend/kernel/hublink/server/types.ts',
    'scripts/layout-client.ts',
    'packages/desktop-contract/src/contract/inspectionRpc.ts',
    'plugins/inspection/ui/LayoutNotice.tsx',
    'renderer/src/state/terms.ts',
  ]) {
    const checks = guidance([f]);
    for (const scenario of ['plugins/inspection/tests/layout-pipe.spec.ts', 'plugins/inspection/tests/inspection.spec.ts']) {
      expect(checks).toContainEqual(
        expect.objectContaining({
          path: f,
          status: 'not-run',
          command: `make e2e E2E_ARGS='${scenario}'`,
        }),
      );
    }
  }
  const emptyRoot = mkdtempSync(join(tmpdir(), 'no-inspection-'));
  try {
    mkdirSync(join(emptyRoot, 'plugins'), { recursive: true });
    expect(guidance(['desktop/src/pluginHost.ts'], emptyRoot).some((c) => c.command.includes('plugins/inspection'))).toBe(false);
    const { operationsInventory } = await import('./dev-inventory.ts');
    const withoutInspection = operationsInventory(emptyRoot, {});
    expect(withoutInspection.layoutInspection.executor).toBeNull();
    expect(withoutInspection.layoutInspection.operations).toEqual([]);
    expect(withoutInspection.fixtureInspection.executor).toBeNull();
    expect(withoutInspection.fixtureInspection.operations).toEqual([]);
  } finally {
    rmSync(emptyRoot, { recursive: true, force: true });
  }
});

test('language and keybinding guidance includes shared package vector tests', () => {
  expect(
    guidance(['spec/languages.json']).some((c) => c.command.includes('pnpm -C renderer test:packages highlight fileLanguage keys')),
  ).toBe(true);
});

test('inventory traces owners and consumers without invoking a live operation', async () => {
  const { inventory, pluginInventory } = await import('./dev-inventory.ts');
  const result = inventory();
  const states = new Map(result.state.map((entry) => [entry.id, entry]));
  const state = (id: string) => {
    const entry = states.get(id);
    if (!entry) throw new Error('Missing state owner ' + id);
    return entry;
  };
  expect(state('hub-partitions').directImporters).toContain('desktop/src/hubs/connections.ts');
  expect(state('whiteboards').directImporters).toContain('plugins/whiteboard/ui/manifest.ts');
  expect(result.commands.find((c) => c.id === 'agent.handTo')).toMatchObject({
    owner: 'basket',
    externalExecution: false,
  });
  expect(result.commands.find((c) => c.id === 'view.panel.next')?.owner).toBe('core');
  expect(result.commands.find((c) => c.id === 'app.fullDiskAccess')?.owner).toBe('terminals');
  expect(result.commands.find((c) => c.id === 'app.addMachine')?.owner).toBe('machines');
  expect(result.collaborationTools).toContain('whoami');
  expect(result.desktopEndpoints.find((row) => row.name === 'windows.openTab')?.windows).toContain('main');
  expect(result.layoutInspection.operations.map((t) => [t.op, t.name, t.effect])).toEqual([
    ['window.list', 'list_windows', 'read'],
    ['layout.read', 'read_layout', 'read'],
    ['performance.sample', 'sample_frame_timing', 'sample'],
    ['window.capture', 'capture_window', 'capture'],
    ['window.capabilities', 'window_capabilities', 'read'],
    ['sidebar.show', 'show_sidebar', 'preference'],
    ['panes.activity', 'read_pane_activity', 'read'],
    ['plugins.list', 'list_plugins', 'read'],
    ['plugins.apply', 'apply_plugin_switch', 'preference'],
  ]);
  expect(result.desktopEndpoints.filter((ep) => ep.name.startsWith('inspection.')).map((ep) => [ep.modes, ep.windows])).toEqual(
    Array(4).fill([['local', 'remote'], ['main']]),
  );
  expect(result.playgroundInspection.operations.map((t) => [t.op, t.permission])).toEqual([
    ['window.list', 'read'],
    ['sample.read', 'read'],
    ['sample.focus', 'interact'],
    ['sample.expand', 'interact'],
    ['sample.collapse', 'interact'],
    ['sample.capture', 'capture'],
  ]);
  expect(result.fixtureInspection.operations.map((t) => [t.op, t.name])).toEqual([
    ['window.list', 'list_fixture_windows'],
    ['layout.read', 'read_fixture_layout'],
  ]);
  expect(result.desktopBrowserRpc).toContain('browser.list');
  expect(result.hubRoutes.find((r) => r.path === '/api/access')).toMatchObject({
    owner: 'backend',
    inApiSnapshot: true,
  });
  expect(result.hubRoutes.find((r) => r.path === '/api/ui/settings')).toMatchObject({ owner: 'ui', inApiSnapshot: false });
  const stop = pluginInventory(result, 'codestop');
  expect(stop.routes).toMatchObject([
    {
      path: '/api/m/:id/code/stop',
      mountedBy: 'codestop',
      enabledBy: null,
      defaultAuditEvents: ['code_server.stop'],
    },
  ]);
  const editor = pluginInventory(result, 'vscode');
  expect(editor.routes.find((r) => r.path.endsWith('/code/start'))?.enabledBy).toBe('plugins.vscode.enabled');
  expect(result.hubRoutes.find((r) => r.path === '/api/m/:id/download')?.mountedBy).toBe('transfers');
  expect(result.layoutInspection.operations.find((o) => o.op === 'sidebar.show')).toMatchObject({
    effect: 'preference',
    sdk: 'showSidebar',
    audit: { success: 'sidebar.show.ok', denied: 'sidebar.show.denied' },
  });
  const events = (method: string, path: string) =>
    result.hubRoutes.find((row) => row.method === method && row.path === path)?.defaultAuditEvents;
  expect(events('POST', '/api/m/:id/p/latex/compile')).toEqual(['latex.compile']);
  expect(events('PUT', '/api/p/providers/:pid/key')).toEqual(['providers.key_set']);
  expect(events('POST', '/api/m/:id/p/statistics/scan')).toEqual([]);
  expect(events('DELETE', '/api/diagnostics')).toEqual(['diagnostics.clear']);
  expect(result.collaborationInputs.map((t) => t.name).sort()).toEqual([...result.collaborationTools].sort());
  expect(state('chat-revisions')).toMatchObject({
    projects: ['packages/conversation'],
    directImporters: expect.arrayContaining(['plugins/chat/ui/state.ts', 'mobile/src/app/hubController.ts']),
  });
  expect(state('price-sessions').authority).not.toBe(state('provider-models').authority);
  const guardedWrites = ['close-confirmation', 'database-page', 'terminal-handoff', 'file-placement', 'upload-selection'];
  const affected = (id: string) => state(id).downstream.map((link) => link.id);
  const consumers = {
    'provider-sources': ['provider-models', 'models'],
    'shared-database': ['pairing-tables', 'saved-forwards', 'collaboration-workspaces'],
    'database-connections': ['database-sessions'],
    'catalog-selection': ['installed-models', 'installed-runtime'],
    'upload-leases': ['upload-operations', 'upload-resumes'],
    'terminal-records': ['terminal-adoption'],
    'keychain-migration': ['desktop-vault-unlock'],
    'plugin-activation': ['plugin-subscriptions', 'git-file-leases', 'assistant-status', 'collaboration-openings'],
    'working-copies': ['board-editor'],
    whiteboards: ['board-editor'],
    'machine-list': ['followed-machines', 'media', 'terminal-layout', 'database-page'],
    'price-publications': ['price-sessions'],
    'database-summaries': ['database-page'],
    'web-profiles': ['browser-profiles', 'web-catalog'],
    'terminal-layout': ['close-confirmation', 'layout-sharing'],
    'hub-config': ['window-access'],
    'window-access': ['whiteboards', 'close-confirmation', 'layout-sharing', 'database-summaries', 'database-page'],
    'write-context': ['collaboration-openings', ...guardedWrites],
    'client-scope': ['pane-registration', 'terminal-prelude', 'cli-to-chat'],
    'file-clipboard': ['file-placement'],
    'mobile-sessions': ['mobile-actions', 'mobile-sync', 'mobile-navigation', 'mobile-projection'],
    'mobile-actions': ['mobile-sync'],
  };
  for (const [source, targets] of Object.entries(consumers)) {
    expect(affected(source), source).toEqual(expect.arrayContaining(targets));
  }
  expect(affected('hub-access')).not.toContain('window-access');
  expect(affected('provider-sources')).not.toContain('price-sessions');
  expect(affected('machine-list')).not.toContain('whiteboards');
  expect(affected('machine-list')).not.toContain('database-summaries');
  expect(affected('web-catalog')).not.toContain('browser-profiles');
  expect(affected('mobile-actions')).not.toContain('mobile-navigation');
  const transfer = state('cli-to-chat');
  expect(transfer.projects).toEqual(['renderer']);
  expect(transfer.sites.map((s) => s.symbol)).toEqual(
    expect.arrayContaining(['model.guardProgram', 'capturePane', 'captureWrite', 'writeClaims']),
  );
  expect(state('write-context').viaHost).toContainEqual(
    expect.objectContaining({
      path: transfer.owner,
      entry: '@host/writeContext',
    }),
  );
  const using = (signal: string) => result.state.filter((s) => s.sites.some((site) => site.signal === signal)).map((s) => s.id);
  expect(using('read-owner')).toEqual(
    expect.arrayContaining([
      'database-summaries',
      'models',
      'web-catalog',
      'whiteboards',
      'project-search',
      'forward-list',
      'dependency-report',
      'remote-settings',
      'chat-discovery',
      'keybindings',
      'hub-config',
      'effective-settings',
    ]),
  );
  expect(using('write-guard')).toEqual(expect.arrayContaining(guardedWrites));
  expect(state('web-catalog').tests).toContain('plugins/browser/ui/__tests__/browserWebApps.test.tsx');
  expect(state('database-page').tests).toContain('plugins/databases/ui/__tests__/databases.test.tsx');
  expect(state('close-confirmation').directImporters).toEqual(
    expect.arrayContaining(['renderer/src/actions/panes.ts', 'renderer/src/actions/workspaces.ts']),
  );
  expect(state('layout-sharing').sites.map((s) => s.symbol)).toEqual(
    expect.arrayContaining(['useAccess.subscribe', 'useStore.subscribe', 'useTerms.subscribe']),
  );
  expect(state('price-publications').tests).toContain('plugins/pricing/hub/__tests__/pricing.test.ts');
  expect(state('price-sessions').tests).toContain('plugins/pricing/shared/__tests__/pricing.test.ts');
  expect(state('models').directImporters).toContain('plugins/providers/ui/ModelPicker.tsx');
  expect(result.discovery.unclassified.length).toBeGreaterThan(0);
});

test('pricing can be inspected without a Git change or network request', async () => {
  const dataset = await datasetDetails('pricing');
  expect(dataset.version).toMatch(/^[a-f0-9]{64}$/);
  expect(dataset.consumers).toContain('plugins/usage/machine/scan.ts');
  expect(dataset.consumers).toContain('plugins/pricing/hub/index.ts');
  expect(datasetStatus(false, 1)).toBe('failed');
  expect(datasetStatus(true, 1)).toBe('review-required');
  expect(datasetStatus(true, 2)).toBe('collection-failed');
});

test('catalog discovery uses the same baseline as the dependency resolver', async () => {
  const { compiledModelCatalogVersion } = await import('../backend/shared/artifacts/descriptors.ts');
  const row = await datasetDetails('model-catalog');
  expect(row).toMatchObject(compiledModelCatalogVersion());
  expect(row.consumers).toContain('plugins/ai/shared/models/manager.ts');
  expect(row.replay).toContain('plugins/deps/hub/__tests__/deps.test.ts');
  expect(guidance([row.owner]).some((c) => c.command.endsWith('dataset model-catalog'))).toBe(true);
});

test('the inventory separates private model lists from compiled CLI compatibility rules', async () => {
  const { describeDatasets } = await import('./dev-datasets.ts');
  const rows = await describeDatasets();
  const local = rows.find((row) => row.id === 'provider-models')!;
  expect(local).toMatchObject({
    owner: 'plugins/providers/hub/registry.ts',
    scope: 'private',
    version: null,
    baseline: null,
  });
  expect(local.consumers).toContain('plugins/providers/hub/index.ts');
  expect(local.consumers).not.toContain('plugins/providers/hub/routes.ts');
  expect(rows.find((row) => row.id === 'subscription-gates')?.sha256).toMatch(/^[0-9a-f]{64}$/);
  expect(guidance(['plugins/providers/hub/modelcache.ts']).map((c) => c.command)).toContain('bun scripts/dev.ts dataset provider-models');
});

test('new snapshots require an owner, failure policy, real sample and a single parser', async () => {
  const { scanDatasets } = await import('./dev-datasets.ts');
  const dir = mkdtempSync(join(tmpdir(), 'dataset-'));
  try {
    const write = (file: string, source: string) => writeFileSync(join(dir, file), source);
    for (const part of ['spec/datasets', 'backend/shared', 'renderer/src', 'packages/sample/src'])
      mkdirSync(join(dir, part), { recursive: true });
    write('packages/sample/package.json', JSON.stringify({ name: '@workspace/sample', exports: {} }));
    write('spec/datasets/sample.json', '{}');
    expect(() => scanDatasets(dir)).toThrow(/Undeclared/);
    const row = {
      id: 'sample',
      maintainer: 'Owner',
      comparison: 'Fields',
      authority: 'Official',
      freshness: 'Daily',
      delivery: 'Review',
      fallback: 'Keep baseline',
      replay: ['backend/shared/sample.test.ts'],
      snapshot: 'spec/datasets/sample.json',
    };
    write('backend/shared/sample.test.ts', '');
    write('backend/shared/sample.ts', '');
    const declare = (patch: object) => write('backend/shared/sample.dataset.json', JSON.stringify({ ...row, ...patch }));
    for (const bad of [
      { maintainer: '' },
      { scope: 'private' },
      { unrecognised: true },
      { fallback: '' },
      { replay: [] },
      { replay: ['--help'] },
      { replay: ['shared/../sample.test.ts'] },
    ]) {
      declare(bad);
      expect(() => scanDatasets(dir)).toThrow(/Invalid/);
    }
    declare({});
    expect(() => scanDatasets(dir)).toThrow(/Missing owner import/);
    write('backend/shared/sample.ts', "import raw from '../../spec/datasets/sample.json'");
    const { planChangedTests } = await import('./test-changed.ts');
    expect(planChangedTests([row.snapshot], dir).selections.find((s) => s.suite === 'backend')?.tests).toContain(
      'backend/shared/sample.test.ts',
    );
    expect(scanDatasets(dir)[0]?.id).toBe('sample');
    for (const [file, bypass] of [
      ['renderer/src/example.ts', "export { default } from '../../spec/datasets/sample.json'"],
      ['packages/sample/src/helper.mts', "import('../../../spec/datasets/../datasets/sample.json?raw')"],
      ['renderer/vite.config.ts', "require('/spec/datasets/sample.json')"],
      ['backend/shared/direct.ts', "import { readFileSync } from 'node:fs'; readFileSync('spec/datasets/sample.json', 'utf8');"],
      ['backend/shared/joined.ts', "import { join } from 'node:path'; join(dir, 'spec', 'datasets', 'sample.json');"],
    ] as const) {
      write(file, bypass);
      expect(() => scanDatasets(dir)).toThrow(/must import backend/);
      write(file, '');
    }
    mkdirSync(join(dir, 'scripts'), { recursive: true });
    write('scripts/leak.sh', 'cat spec/datasets/sample.json\n');
    expect(() => scanDatasets(dir)).toThrow(/must use backend\/shared\/sample\.ts/);
    rmSync(join(dir, 'scripts/leak.sh'));
    expect(scanDatasets(dir)[0]?.id).toBe('sample');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('generated files, plugin styles and Pi protocol point back to their verification paths', () => {
  expect(guidance(['backend/kernel/ownership.ts']).map((c) => c.command)).toContain('make tokens && pnpm -C desktop build');
  const checks = guidance(['spec/generated/registry.json', 'plugins/files/ui/files.css', 'plugins/chat/machine/pi/rpc.ts']);
  expect(checks.map((c) => c.command)).toContain('make tokens');
  expect(checks.some((c) => c.command.includes('playground'))).toBe(true);
  expect(checks.some((c) => c.command.includes('cssOwnership'))).toBe(true);
  expect(checks.some((c) => c.reason.includes('Full access denial'))).toBe(true);
  const replay = guidance(['renderer/scripts/playgroundEvidence.mjs', 'renderer/src/plugin-host/registry.ts']);
  expect(replay.some((c) => c.command.includes('plugin-hmr.spec.ts'))).toBe(true);
  expect(replay.some((c) => c.command.includes('--extended --evidence'))).toBe(true);
  expect(localMatches('x\ny').status).toBe('invalid-query');
});

test('tool changes select focused zoom and Electron checks while ordinary panels keep the short run', () => {
  const checks = (path: string) => guidance([path]).map((row) => row.command);
  for (const path of ['packages/ui/src/lib/nativeHints.ts', 'packages/session-views/src/conversation/ToolCall.tsx']) {
    const selected = checks(path);
    expect(selected.some((cmd) => cmd.includes('zoom150 --scene command'))).toBe(true);
    expect(selected.some((cmd) => cmd.includes('zoom125 --scene wide'))).toBe(true);
    expect(selected.some((cmd) => cmd.includes('plugins/chat/tests/chat.spec.ts'))).toBe(true);
    expect(selected.some((cmd) => cmd.includes('--extended'))).toBe(false);
  }
  for (const path of ['packages/ui/vite.mjs', 'spec/tokens.json', 'scripts/lib/playgroundSample.mjs'])
    expect(checks(path)).toContain('bun scripts/dev.ts playground --check --extended --evidence');
  expect(checks('plugins/files/ui/files.css').filter((cmd) => cmd.includes('playground'))).toEqual([
    'bun scripts/dev.ts playground --check',
  ]);
});

test('Playground evidence identifies linked sources and the same command used by the chat fixture', async () => {
  const { sourceDigest } = await import('../renderer/scripts/playgroundEvidence.mjs');
  const { sampleCommand } = await import('./lib/playgroundSample.mjs');
  expect(sampleCommand()).toBe('echo ' + 'x'.repeat(4096));
  expect(sampleCommand('wide')).toBe('cat ' + '目录/'.repeat(20) + '文档.tex');
  expect(sampleCommand('multiline')).toBe('echo first\necho second');
  const root = mkdtempSync(join(tmpdir(), 'playground-'));
  try {
    const renderer = join(root, 'renderer');
    for (const path of ['renderer/src', 'renderer/scripts', 'scripts/lib', 'packages/ui/src/__tests__'])
      mkdirSync(join(root, path), { recursive: true });
    writeFileSync(
      join(renderer, 'package.json'),
      JSON.stringify({
        dependencies: { '@workspace/ui': 'link:../packages/ui' },
      }),
    );
    for (const file of [
      'playground.html',
      'pnpm-lock.yaml',
      'scripts/playground.mjs',
      'scripts/playgroundEvidence.mjs',
      '../scripts/lib/playgroundSample.mjs',
    ])
      writeFileSync(join(renderer, file), '');
    let previous = sourceDigest(renderer);
    for (const file of [
      'packages/ui/src/Tooltip.tsx',
      'packages/ui/src/tokens.css',
      'packages/ui/src/font.woff2',
      'packages/ui/vite.mjs',
      'packages/ui/pnpm-lock.yaml',
      'scripts/lib/playgroundSample.mjs',
    ]) {
      writeFileSync(join(root, file), 'fixture');
      const value = sourceDigest(renderer);
      expect(value).not.toBe(previous);
      previous = value;
    }
    writeFileSync(join(root, 'packages/ui/src/__tests__/sample.ts'), 'test');
    expect(sourceDigest(renderer)).toBe(previous);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('diagnostics replay requires causal continuity and never echoes or executes report text', async () => {
  const { replayPlan } = await import('./dev-replay.ts');
  const extra = 'sensitive-fixture-value';
  const start = {
    seq: 1,
    action: 1,
    owner: 1,
    scenario: 'plugin-activation',
    phase: 'start',
  };
  const invalidated = { ...start, seq: 2, parent: 1, phase: 'invalidated' };
  const late = {
    ...start,
    seq: 3,
    parent: 2,
    phase: 'discarded',
    argv: [extra],
  };
  const plan = (steps: unknown[]) => replayPlan({ format: 1, timeline: { steps }, logs: [extra] });
  const result = plan([start, invalidated, late]);
  expect(result.filter((s) => s.available).map((s) => s.id)).toEqual(['plugin-activation']);
  expect(JSON.stringify(result)).not.toContain(extra);
  for (const steps of [
    [start, late],
    [start, invalidated, { ...late, owner: 2 }],
    [{ ...start, scenario: extra }, invalidated, late],
  ]) {
    expect(plan(steps).some((s) => s.available)).toBe(false);
  }
  const subscription = [start, invalidated, late].map((step) => ({
    ...step,
    scenario: 'plugin-subscription',
  }));
  expect(
    plan(subscription)
      .filter((s) => s.available)
      .map((s) => s.id),
  ).toEqual(['plugin-subscription']);
  expect(plan([subscription[0], invalidated, subscription[2]]).some((s) => s.available)).toBe(false);
  expect(plan([subscription[0], { ...subscription[2], parent: 1 }]).some((s) => s.available)).toBe(false);
  expect(() => plan([start, start])).toThrow();
  expect(() => replayPlan({ format: 2 })).toThrow();
});

test('replay distinguishes observed failures and overflow from incomplete or ordinary results', async () => {
  const { replayPlan } = await import('./dev-replay.ts');
  const ready = (scenario: string, outcome: object) => {
    const start = { seq: 1, action: 1, owner: 1, phase: 'start', scenario };
    const end = { ...start, seq: 2, parent: 1, ...outcome };
    return replayPlan({ format: 1, timeline: { steps: [start, end] } })
      .filter((s) => s.available)
      .map((s) => s.id);
  };
  for (const [scenario, stage, reason, id] of [
    ['plugin-activation', 'load', 'exception', 'plugin-load-failure'],
    ['latex-compile', 'request', 'compiler', 'latex-compiler-failure'],
  ] as const) {
    const failure = { phase: 'failed', stage, reason };
    expect(ready(scenario, failure)).toEqual([id]);
    for (const invalid of [{ stage: 'activate' }, { reason: 'unknown' }, { owner: 2 }, { parent: 2 }, { phase: 'committed' }])
      expect(ready(scenario, { ...failure, ...invalid })).toEqual([]);
    expect(ready(id, failure)).toEqual([]);
  }
  const measured = (geometry: object) => ready('tool-layout', { phase: 'measured', geometry });
  const row = { width: 240, viewport: 720, scale: 125, overflow: 20 };
  expect(measured(row)).toEqual(['tool-layout']);
  for (const invalid of [{ overflow: 0 }, { overflow: 1 }, { overflow: undefined }, { width: 0 }, { viewport: 65536 }, { scale: -1 }])
    expect(measured({ ...row, ...invalid })).toEqual([]);
});

test('a layout replay requires the single complete Chromium fixture even across output chunks', async () => {
  const { runReplay } = await import('./dev-replay.ts');
  const exercise = (text: string, code = 0) =>
    runReplay('tool-layout', async (argv, output) => {
      expect(argv).toEqual(['node', 'renderer/scripts/playground.mjs', '--check', '--case', 'zoom150', '--scene', 'command']);
      output!('http://127.0.0.1/\n' + text.slice(0, 3));
      output!(text.slice(3));
      return code;
    });
  const pass = 'PASS zoom150 command\r\n';
  expect(await exercise(pass)).toBe(true);
  expect(await exercise(pass, 1)).toBe(false);
  const partial = 'PARTIAL zoom150 command';
  for (const text of ['', partial, 'PASS desktop command', 'PASS zoom150 wide', pass + pass, pass + partial])
    expect(await exercise(text)).toBe(false);
});

test('a cancelled scan needs an unbroken chain even with other scans in flight', async () => {
  const { replayPlan } = await import('./dev-replay.ts');
  const start = {
    seq: 1,
    action: 1,
    scenario: 'project-scan',
    phase: 'start',
    owner: 1,
  };
  const cancelled = { ...start, seq: 3, parent: 1, phase: 'cancelled' };
  const ready = (step: object) =>
    replayPlan({ format: 1, timeline: { steps: [start, step, cancelled] } })
      .filter((s) => s.available)
      .map((s) => s.id);
  expect(ready({ ...start, action: 2, seq: 2 })).toEqual(['project-scan']);
  for (const invalid of [{ owner: 3 }, { parent: 4 }, { scenario: 'other' }, { scenario: 'latex-compile' }]) {
    expect(ready({ ...cancelled, seq: 2, ...invalid })).toEqual([]);
  }
});

test('a zero exit code cannot turn a missing, renamed, skipped or ambiguous replay into a pass', async () => {
  const { runReplay } = await import('./dev-replay.ts');
  const assertion = {
    title: 'replays a discarded lazy activation in causal order',
    status: 'passed',
  };
  const name = '/renderer/src/__tests__/diagnosticEvidence.test.ts';
  const file = { name, assertionResults: [assertion] };
  const report = { testResults: [file], success: true, numPassedTests: 1 };
  const exercise = async (data: unknown, code = 0) => {
    let path = '';
    const ok = await runReplay('plugin-activation', async (cmd) => {
      path = cmd.at(-1)!.slice('--outputFile.json='.length);
      if (data !== undefined) writeFileSync(path, JSON.stringify(data));
      return code;
    });
    expect(path).toBeTruthy();
    expect(existsSync(path)).toBe(false);
    return ok;
  };
  expect(await exercise(report)).toBe(true);
  expect(await exercise(report, 1)).toBe(false);
  expect(await exercise(undefined)).toBe(false);
  expect(await exercise({ ...report, numPassedTests: 0 })).toBe(false);
  for (const other of [
    { ...file, name: '/other.test.ts' },
    { name, assertionResults: [{ ...assertion, status: 'skipped' }] },
    { name, assertionResults: [{ ...assertion, title: 'unrelated' }] },
    { name, assertionResults: [assertion, assertion] },
  ])
    expect(await exercise({ ...report, testResults: [other] })).toBe(false);
});

test('selects the price replay only with a reported mismatch or a missing legacy node digest', async () => {
  const { replayPlan } = await import('./dev-replay.ts');
  const expected = 'f'.repeat(12);
  const ready = (version: string | null, state: string) =>
    replayPlan({
      format: 1,
      pricing: { costs: { expected, nodes: [{ state, version }] } },
    }).find((s) => s.id === 'pricing-version')?.available;
  expect(ready(expected, 'different')).toBe(false);
  expect(ready('a'.repeat(12), 'different')).toBe(true);
  expect(ready(null, 'missing')).toBe(true);
  expect(ready('untrusted', 'different')).toBe(false);
});

extended(
  'reader ownership follows aliases and ignores homonyms and test callers',
  async () => {
    const { readerInventory } = await import('./dev-inventory.ts');
    const root = mkdtempSync(join(tmpdir(), 'reader-map-'));
    try {
      const write = (file: string, source: string) => {
        const path = join(root, file);
        mkdirSync(join(path, '..'), { recursive: true });
        writeFileSync(path, source);
      };
      write(
        'renderer/tsconfig.json',
        JSON.stringify({
          compilerOptions: {
            types: [],
            noLib: true,
            paths: { '@host/listReader': ['./src/shared.ts'] },
          },
          include: ['src', '../plugins/*/ui/**/*.ts'],
        }),
      );
      write('renderer/src/shared.ts', 'export function listReader(){} export function readOwner(){} export function latestLoad(){}');
      write('renderer/src/barrel.ts', "export {readOwner as make} from './shared';");
      write(
        'renderer/src/owned.ts',
        "// @state sample | page | change | reload | release | source\nimport * as shared from './shared'; shared.listReader();",
      );
      write(
        'plugins/sample/ui/view.ts',
        "import {make as build} from '../../../renderer/src/barrel'; const factory = build; factory();\nconst sample = `\n// @state fake | page | change | reload | release | source\n`;",
      );
      write('renderer/src/other.ts', 'function readOwner(){} readOwner();');
      write('renderer/src/__tests__/sample.ts', "import {readOwner} from '../shared'; readOwner();");
      write('renderer/src/indirect.ts', "import {latestLoad} from './shared'; export const callbacks = [latestLoad];");
      const report = await readerInventory(root);
      expect(report.calls).toHaveLength(2);
      expect(report.calls).toContainEqual(expect.objectContaining({ factory: 'listReader', states: ['sample'] }));
      expect(report.missing).toEqual([
        expect.objectContaining({
          path: 'plugins/sample/ui/view.ts',
          factory: 'readOwner',
        }),
      ]);
      expect(report.indirect).toContainEqual(
        expect.objectContaining({
          path: 'renderer/src/indirect.ts',
          factory: 'latestLoad',
        }),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
  30000,
);

test('state guidance separates lazy consumers, type references, test candidates and unclassified resources', async () => {
  const { stateInventory, stateImpact } = await import('./dev-inventory.ts');
  const root = mkdtempSync(join(tmpdir(), 'state-map-'));
  try {
    const write = (file: string, source: string) => {
      const path = join(root, file);
      mkdirSync(join(path, '..'), { recursive: true });
      writeFileSync(path, source);
    };
    const declaration = '// @state example | machine | logout | refresh | drop derived bytes | original';
    write(
      'backend/shared/state.ts',
      declaration +
        "\nimport {events} from './events.ts';\nevents.subscribe(reset);\n// onReconnect(stale)\nconst text='storage.watch(secret)';",
    );
    write('backend/shared/events.ts', 'export const events = makeSource();');
    write('backend/shared/testdata/timers.ts', 'setTimeout(fakeReply);');
    write('backend/shared/testing.ts', 'new Map();');
    write('plugins/f/hub/load.ts', "export const load=()=>import('#shared/state.ts');");
    write('plugins/f/hub/types.ts', "import type {T} from '#shared/state.ts';");
    write('plugins/f/hub/load.test.ts', "import { load } from './load.ts';");
    write('renderer/src/timer.ts', "// new Map()\ntype Cache = Map<string, number>; const s='localStorage'; setTimeout(run);");
    const analysis = stateInventory(root);
    const changed = stateImpact(['plugins/f/hub/load.ts', 'renderer/src/timer.ts'], analysis);
    expect(analysis.candidates.map(({ path }) => path)).toEqual(['renderer/src/timer.ts']);
    expect(analysis.byDirectory['backend/shared']).toMatchObject({
      declared: ['example'],
      unclassified: 0,
    });
    expect(analysis.byDirectory['renderer/src']).toMatchObject({
      projects: ['renderer'],
      unclassified: 1,
    });
    expect(changed.owners[0]?.directImporters).toEqual(['plugins/f/hub/load.ts']);
    expect(stateImpact(['backend/shared/events.ts'], analysis).owners.map((o) => o.id)).toEqual(['example']);
    expect(changed.owners[0]?.sites).toEqual([{ line: 3, signal: 'subscription', symbol: 'events.subscribe' }]);
    write('backend/shared/state.ts', declaration);
    expect(stateInventory(root).owners[0]?.sites).toEqual([]);
    expect(changed.owners[0]?.references.map((r) => r.kind)).toEqual(['dynamic', 'type']);
    expect(changed.owners[0]?.tests).toEqual(['plugins/f/hub/load.test.ts']);
    expect(changed.unclassified).toEqual([
      {
        path: 'renderer/src/timer.ts',
        signals: ['timer'],
        sites: [{ line: 2, signal: 'timer', symbol: 'setTimeout' }],
      },
    ]);
    write(
      'renderer/src/form.ts',
      "captureMachine(id); signal.addEventListener('abort', stop); el.addEventListener('input', update); onChange(value);",
    );
    write('renderer/src/watch.ts', 'captureMachine(id); onFileScopeChange(refresh);');
    write('renderer/src/source.ts', "readFile(path); fsWatch(dir, cb); import {watch as fsWatch} from 'node:fs';");
    const leads = stateInventory(root);
    expect(leads.intersections).toEqual(['renderer/src/source.ts', 'renderer/src/watch.ts']);
    expect(leads.candidates.find((x) => x.path === 'renderer/src/form.ts')?.signals).toEqual([
      'cancellation',
      'change-callback',
      'interaction',
      'write-guard',
    ]);
    write('renderer/src/bad.ts', declaration.replace('logout', ''));
    expect(() => stateInventory(root)).toThrow('Invalid state declaration');
    write('renderer/src/bad.ts', declaration);
    expect(() => stateInventory(root)).toThrow('Invalid state declaration');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('state inventory filters local callbacks and callback property invocations without dropping real subscriptions', async () => {
  const { stateInventory } = await import('./dev-inventory.ts');
  const root = mkdtempSync(join(tmpdir(), 'state-scope-'));
  try {
    const write = (file: string, source: string) => {
      const path = join(root, file);
      mkdirSync(join(path, '..'), { recursive: true });
      writeFileSync(path, source);
    };
    write(
      'renderer/src/propCallbacks.tsx',
      `export function Picker({ value, onChange }: { value: string; onChange(v: string): void }) {
  const onReconnect = (id: string) => id;
  const watch = () => {};
  const readFile = (p: string) => p;
  function own(subscribe: () => () => void) { return subscribe(); }
  onChange(value);
  onReconnect(value);
  watch();
  readFile(value);
  own(() => () => {});
  return null;
}
export function Forwarder(props: { onChange(v: string): void; value: string }) {
  props.onChange(props.value);
  return null;
}
export class Emitter {
  constructor(private readonly o: { onChange?: (rev: number, stopped?: string[]) => void }) {}
  emit(rev: number) {
    this.o.onChange?.(rev);
    this.onChange(rev, true);
  }
  private onChange(_rev: number, _urgent: boolean) {}
}`,
    );
    write(
      'plugins/sample/hub/sub.ts',
      `import { watch as readTokens } from './read.ts';
export function mount(
  settings: { onChange(fn: () => void): () => void },
  o: { deps?: { onChange(fn: () => void): () => void } },
  onItem: (v: string) => void,
  subscribe: (fn: () => void) => () => void,
  onChange: (fn: () => void) => () => void,
) {
  const changed = () => {};
  settings.onChange(changed);
  settings.onChange(() => onItem('x'));
  const wire = (fn: () => void) => o.deps!.onChange(fn);
  const tag = Usage.etag(readTokens('r'));
  const off = subscribe(changed);
  let stop: (() => void) | undefined;
  stop = onChange(changed);
  const list: Array<() => void> = [];
  list.push(subscribe(() => onItem('y')));
  return { wire, tag, off, stop, list };
}`,
    );
    write('plugins/sample/hub/read.ts', 'export function watch(x: string) { return x; }');
    const analysis = stateInventory(root);
    expect(analysis.candidates.find((c) => c.path === 'renderer/src/propCallbacks.tsx')).toBeUndefined();
    const sub = analysis.candidates.find((c) => c.path === 'plugins/sample/hub/sub.ts');
    expect(sub?.sites).toEqual([
      { line: 10, signal: 'subscription', symbol: 'settings.onChange' },
      { line: 11, signal: 'subscription', symbol: 'settings.onChange' },
      { line: 12, signal: 'subscription', symbol: 'deps.onChange' },
      { line: 13, signal: 'validator', symbol: 'Usage.etag' },
      { line: 14, signal: 'subscription', symbol: 'subscribe' },
      { line: 16, signal: 'subscription', symbol: 'onChange' },
      { line: 18, signal: 'subscription', symbol: 'subscribe' },
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('an invalidation travels across processes only along declared state relationships', async () => {
  const { stateInventory, stateImpact } = await import('./dev-inventory.ts');
  const root = mkdtempSync(join(tmpdir(), 'state-rel-'));
  try {
    const write = (file: string, id: string, input?: string) => {
      const path = join(root, file);
      mkdirSync(join(path, '..'), { recursive: true });
      writeFileSync(
        path,
        `// @state ${id} | scope | reload | read | forget | source
${input ? '// @state-input ' + input + ' | changed event\n' : ''}`,
      );
    };
    write('backend/shared/key.ts', 'key');
    write('backend/shared/list.ts', 'list', 'key');
    write('renderer/src/read.ts', 'read', 'list');
    write('renderer/src/price.ts', 'price');
    writeFileSync(join(root, 'renderer/src/loader.ts'), "import './read'; import(secretPath);");
    const data = stateInventory(root);
    const read = data.owners.find((o) => o.id === 'read')!;
    expect(read.upstream.map((o) => o.id)).toEqual(['list', 'key']);
    expect(read.upstream[1]?.via).toBe('list');
    expect(read.directImporters).toEqual(['renderer/src/loader.ts']);
    const impact = stateImpact(['backend/shared/key.ts'], data);
    expect(impact.owners.map((o) => o.id).sort()).toEqual(['key', 'list', 'read']);
    expect(impact.propagation).toContainEqual({
      source: 'key',
      target: 'read',
      via: 'list',
      trigger: 'changed event',
    });
    expect(data.computedImports).toEqual([{ path: 'renderer/src/loader.ts', line: 1 }]);
    expect(JSON.stringify(data)).not.toContain('secretPath');
    write('backend/shared/key.ts', 'key', 'read');
    expect(
      stateInventory(root)
        .owners.find((o) => o.id === 'key')!
        .upstream.map((o) => o.id),
    ).toEqual(['read', 'list']);
    write('backend/shared/key.ts', 'key', 'unknown');
    expect(() => stateInventory(root)).toThrow('Invalid state input');
    writeFileSync(join(root, 'backend/shared/key.ts'), '// @state-input read | orphan');
    expect(() => stateInventory(root)).toThrow('Invalid state input');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('checks index hashes against local files without assuming the index is complete', () => {
  const root = mkdtempSync(join(tmpdir(), 'guide-index-'));
  try {
    const paths = ['src.ts', 'missing.ts', 'outside.ts', '../src.ts'];
    const absent = indexCoverage(
      root,
      Array.from({ length: 50 }, (_, i) => i + '.ts'),
    );
    expect(absent.counts).toEqual({ unverified: 50 });
    expect(absent.examples.length).toBeLessThan(50);
    expect(indexFiles(root, paths).every((row) => row.state === 'unverified')).toBe(true);
    mkdirSync(join(root, '.codegraph'));
    const db = new Database(join(root, '.codegraph', 'codegraph.db'));
    try {
      db.exec('CREATE TABLE files(path TEXT PRIMARY KEY,content_hash TEXT,errors TEXT)');
      const hash = createHash('sha256').update('first').digest('hex');
      for (const name of ['src.ts', 'missing.ts', '../src.ts']) db.run('INSERT INTO files VALUES (?, ?, NULL)', [name, hash]);
    } finally {
      db.close();
    }
    writeFileSync(join(root, 'src.ts'), 'first');
    expect(indexFiles(root, paths).map((row) => row.state)).toEqual(['matched', 'missing', 'not-indexed', 'unverified']);
    expect(indexCoverage(root, [...paths, 'src.ts'])).toMatchObject({
      scanned: 4,
      counts: { matched: 1, missing: 1, 'not-indexed': 1, unverified: 1 },
    });
    writeFileSync(join(root, 'src.ts'), 'second');
    expect(indexFiles(root, ['src.ts'])[0]?.state).toBe('stale');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('replay bounds decompressed reports and derives the expected build independently', async () => {
  const { readReport } = await import('./dev-replay.ts');
  const root = mkdtempSync(join(tmpdir(), 'dev-replay-'));
  try {
    const path = join(root, 'report.gz');
    const report = JSON.stringify({
      format: 1,
      build: { hub: 'v1.3.2', expected: 'v1.3.2' },
      logs: ['private'],
      timeline: { steps: [] },
    });
    writeFileSync(path, report);
    const plain = readReport(path);
    expect(plain.build).toEqual({
      hub: 'v1.3.2',
      expected: null,
      status: 'missing',
    });
    writeFileSync(path, gzipSync(report));
    expect(readReport(path)).toEqual(plain);
    expect(readReport(path, 'v1.3.2').build.status).toBe('matched');
    expect(readReport(path, 'v1.3.3').build.status).toBe('different');
    expect(JSON.stringify(plain)).not.toContain('private');
    expect(() => readReport(path, 'not a build')).toThrow();
    writeFileSync(path, gzipSync(report + ' '.repeat(1 << 20)));
    expect(() => readReport(path)).toThrow('invalid diagnostic report');
    writeFileSync(path, gzipSync(report).subarray(0, 15));
    expect(() => readReport(path)).toThrow();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('verifying templates previews only and reports static dependencies through shared chunks', async () => {
  const { verifyTemplates, lazyTemplateChunks, verifiedTemplateTests, digestTree, differentFiles } = await import('./dev-plugins.ts');
  let calls = 0;
  const { verifyPackages } = await import('./dev-packages.ts');
  const packages = await verifyPackages('missing', false, async () => {
    calls++;
    return 0;
  });
  expect(packages.status).toBe('not-run');
  expect(packages.orders).toEqual([['latex'], ['statistics'], ['latex', 'statistics'], ['statistics', 'latex']]);
  expect(guidance(['plugins/latex/manifest.json']).some((g) => g.command.includes('verify --packages --run'))).toBe(true);
  const plan = await verifyTemplates('missing', false, async () => {
    calls++;
    return 0;
  });
  expect(plan.status).toBe('not-run');
  expect(calls).toBe(0);
  const testCommand = plan.commands.find((cmd) => cmd.includes('test'));
  expect(testCommand).toContain('--reporter=default');
  expect(testCommand).toContain('--outputFile.json=template-tests.json');
  const testResults = plan.templates.map(({ id }) => ({
    name: '/plugins/' + id + '/ui/__tests__/' + id + '.test.ts',
    assertionResults: [{ status: 'passed' }],
  }));
  expect(verifiedTemplateTests({ testResults })).toHaveLength(2);
  testResults[0]!.assertionResults[0]!.status = 'skipped';
  expect(() => verifiedTemplateTests({ testResults })).toThrow('activation test');
  expect(() => verifiedTemplateTests({ testResults: [] })).toThrow('activation test');
  const chunks = [
    '../plugins/samplepanel/ui/index.tsx',
    '../plugins/samplepanel/ui/commands.ts',
    '../plugins/samplecommand/ui/commands.ts',
  ];
  const shared = {
    file: 'lib.js',
    imports: ['index.html'],
    dynamicImports: [...chunks],
  };
  const manifest = {
    'index.html': { file: 'app.js', isEntry: true, imports: ['shared'] },
    shared,
    ...Object.fromEntries(chunks.map((name, i) => [name, { file: i + '.js', isDynamicEntry: true }])),
  };
  expect(lazyTemplateChunks(manifest)).toEqual(chunks);
  shared.imports.push(chunks[0]!);
  expect(() => lazyTemplateChunks(manifest)).toThrow('lazy template');
  shared.imports.pop();
  shared.file = '0.js';
  expect(() => lazyTemplateChunks(manifest)).toThrow('lazy template');
  shared.file = 'lib.js';
  shared.dynamicImports.pop();
  expect(() => lazyTemplateChunks(manifest)).toThrow('lazy template');
  const base = new Map([
    ['ui.js', 'content'],
    ['ui.js.map', 'a'],
  ]);
  const changed = new Map(base);
  changed.set('ui.js.map', 'b');
  expect(digestTree(base)).not.toEqual(digestTree(changed));
  expect(digestTree(base, true)).toEqual(digestTree(changed, true));
  expect(differentFiles(base, changed)).toEqual(['ui.js.map']);
  changed.set('ui.js', 'different');
  expect(digestTree(base, true)).not.toEqual(digestTree(changed, true));
});

test('layout SDK checks each reply against the requested target and terminates on malformed data', async () => {
  const { layoutClient, locateView, locatePanel } = await import('./layout-client.ts');
  const { PassThrough } = await import('node:stream');
  const stdout = new PassThrough(),
    stdin = new PassThrough();
  const client = layoutClient(stdout, stdin);
  const target = {
    window: '01234567-89ab-4def-a123-456789abcdef',
    revision: 2,
  };
  let id = 0;
  const sent = (request: unknown) => expect(JSON.parse(String(stdin.read()))).toEqual({ id: ++id, request });
  const frame = (result: InspectionOutput, idNumber = id) => JSON.stringify({ id: idNumber, result }) + '\n';
  try {
    const first = client.list();
    expect(await client.list()).toEqual({ ok: false, error: 'unavailable' });
    sent({ op: 'window.list' });
    const firstReply = frame({ ok: true, windows: [target] });
    stdout.write(firstReply.slice(0, 8));
    stdout.write(firstReply.slice(8));
    expect(await first).toEqual({ ok: true, windows: [target] });
    const query = client.capabilities(target);
    sent({ op: 'window.capabilities', ...target });
    const status = {
      ok: true,
      target,
      capabilities: {
        'layout.read': true,
        'performance.sample': false,
        'window.capture': true,
      },
    } satisfies InspectionOutput;
    stdout.write(frame(status));
    expect(await query).toEqual(status);
    const layoutRead = client.read(target);
    sent({ op: 'layout.read', ...target });
    const layout = {
      version: 3,
      workspace: 0,
      tab: 0,
      viewport: { width: 960, height: 540 },
      panes: [
        {
          index: 0,
          role: 'plugin',
          focused: true,
          view: { plugin: 'files', kind: 'editor' },
          rect: { x: 10, y: 30, width: 420, height: 440 },
        },
      ],
      keyboardFocus: { panel: 'files' },
      panels: [
        {
          id: 'files',
          command: 'view.panel.files',
          selected: 'right',
          rect: { x: 560, y: 30, width: 400, height: 500 },
        },
      ],
    } satisfies Extract<InspectionOutput, { layout: unknown }>['layout'];
    stdout.write(frame({ ok: true, target, layout }));
    const read = await layoutRead;
    expect(read).toEqual({ ok: true, target, layout });
    if (!read.ok) throw Error(read.error);
    const command = 'view.panel.files';
    expect(locatePanel(read, { command })).toEqual({
      status: 'found',
      target,
      ...layout.panels[0],
    });
    read.layout.panels.push({ id: 'other', command, selected: null });
    expect(locatePanel(read, { command })).toEqual({ status: 'ambiguous' });
    expect(locatePanel(read, { id: 'other' })).toMatchObject({
      status: 'unmeasured',
      target,
    });
    const selector = { plugin: 'files', kind: 'editor' };
    expect(locateView(read, selector)).toEqual({
      status: 'found',
      target,
      index: 0,
      rect: layout.panes[0]!.rect,
    });
    expect(locateView(read, { ...selector, kind: 'compare' })).toEqual({
      status: 'missing',
    });
    read.layout.panes.push({ ...read.layout.panes[0]!, index: 1 });
    expect(locateView(read, selector)).toEqual({ status: 'ambiguous' });
    const activity = client.readPaneActivity(target);
    sent({ op: 'panes.activity', ...target });
    const statusReply = {
      ok: true,
      target,
      activity: [{ index: 0, kind: 'editor', dirty: true }],
    } satisfies InspectionOutput;
    stdout.write(frame(statusReply));
    expect(await activity).toEqual(statusReply);
    const listing = client.listPlugins(target);
    sent({ op: 'plugins.list', ...target });
    const catalog = {
      ok: true,
      target,
      plugins: [{ id: 'files', enabled: true, suspended: false, switchable: true }],
    } satisfies InspectionOutput;
    stdout.write(frame(catalog));
    expect(await listing).toEqual(catalog);
    const showing = client.showSidebar(target);
    sent({ op: 'sidebar.show', ...target });
    const shown = {
      ok: true,
      target,
      sidebar: { open: true, changed: true },
    } satisfies InspectionOutput;
    stdout.write(frame(shown));
    expect(await showing).toEqual(shown);
    const choice = { id: 'files', enabled: false } as const;
    const applying = client.applyPluginSwitch(target, choice);
    sent({ op: 'plugins.apply', ...target, plugin: choice });
    const applied = {
      ok: true,
      target,
      pluginSwitch: choice,
    } satisfies InspectionOutput;
    stdout.write(frame(applied));
    expect(await applying).toEqual(applied);
    const second = client.read(target);
    sent({
      op: 'layout.read',
      ...target,
    });
    stdout.write(frame({ ok: false, error: 'stale_target' }));
    expect(await second).toEqual({ ok: false, error: 'stale_target' });
    const shot = client.capture(target);
    sent({ op: 'window.capture', ...target });
    const image = {
      mimeType: 'image/png',
      data: 'iVBORw0KGgoA' + 'ABCD'.repeat(20000),
    } satisfies Extract<InspectionOutput, { image: unknown }>['image'];
    const packet = frame({ ok: true, target, image });
    stdout.write(packet.slice(0, 42000));
    stdout.write(packet.slice(42000));
    expect(await shot).toEqual({ ok: true, target, image });
    // Same operation, same result and same target, but from the first exchange.
    const duplicate = client.list();
    sent({ op: 'window.list' });
    stdout.write(firstReply);
    expect(await duplicate).toEqual({ ok: false, error: 'unavailable' });
    expect(client.closeReason()).toBe('invalid_response');
    expect(await client.list()).toEqual({ ok: false, error: 'unavailable' });
    // A matching id does not authorize a different response shape.
    for (const reason of ['invalid_response', 'transport'] as const) {
      const half = new PassThrough({ autoDestroy: false });
      const replies = new PassThrough();
      const waiting = layoutClient(replies, half);
      try {
        const read = waiting.read(target);
        if (reason === 'transport')
          half.end(); // A writable may finish without emitting close.
        else replies.write(firstReply);
        expect(await read).toEqual({ ok: false, error: 'unavailable' });
        replies.write(frame({ ok: true, target, layout }, 1));
        expect(await waiting.list()).toEqual({
          ok: false,
          error: 'unavailable',
        });
        expect(waiting.closeReason()).toBe(reason);
      } finally {
        waiting.close();
        replies.destroy();
        half.destroy();
      }
    }
  } finally {
    client.close();
    stdin.destroy();
    stdout.destroy();
  }
});

test('plugin coverage derives local and shared scenarios without evaluating repository text', () => {
  const root = mkdtempSync(join(tmpdir(), 'coverage-'));
  try {
    const owned = join(root, 'plugins/sample/tests');
    mkdirSync(owned, { recursive: true });
    writeFileSync(join(owned, 'multi.spec.ts'), 'throw Error("never load a spec");');
    const spec = join(root, 'e2e/tests');
    mkdirSync(spec, { recursive: true });
    for (const [name, header] of [
      ['sample', ''],
      ['multi', '// @covers-plugin sample other'],
      ['unrelated', '// @covers-plugin sample;echo'],
      ['bad name', '// @covers-plugin sample'],
    ] as const)
      writeFileSync(join(spec, name + '.spec.ts'), header + '\nthrow Error("never load a spec");');
    const files = [
      'plugins/sample/machine/index.ts',
      'plugins/other/ui/i18n/en.ts',
      'plugins/sample/hub/__tests__/ops.test.ts',
      'renderer/src/plugin-host/platform/host.ts',
    ];
    const packages = pluginImpact(files, root);
    expect(packages.map((p) => p.id)).toEqual(['other', 'sample']);
    expect(packages[0]?.scenarios).toEqual(['e2e/tests/multi.spec.ts']);
    expect(packages[1]).toMatchObject({
      manifest: null,
      scenarios: ['e2e/tests/multi.spec.ts', 'plugins/sample/tests/multi.spec.ts'],
    });
    const commands = guidance(files, root).map((row) => row.command);
    expect(commands).toContain("make e2e E2E_ARGS='e2e/tests/multi.spec.ts'");
    expect(commands).toContain("make e2e E2E_ARGS='plugins/sample/tests/multi.spec.ts'");
    expect(commands.every((c) => !c.includes('bad name') && !c.includes('echo'))).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
