// Tests for backend/scripts/ownership.ts: verifies the real repository passes
// all hub UI vs backend split checks and that each check catches violations.
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { REPO_ROOT } from '#shared/lib/repo.ts';
import { extractImports } from './import-graph.ts';
import { bool, defineModule } from '#kernel/config/settings/index.ts';
import { ROUTE_OWNERSHIP, WS_EVENTS } from '#kernel/ownership.ts';
import {
  checkOwnershipFileSync,
  checkRouteOwnership,
  checkSettingsOwnership,
  checkUiDependencyDirection,
  checkWsEvents,
  collectOwnershipData,
  renderOwnershipModule,
  runAllOwnershipChecks,
} from './ownership.ts';

const temps: string[] = [];
afterAll(() => {
  for (const d of temps) rmSync(d, { recursive: true, force: true });
});

describe('ownership check script', () => {
  test('repository passes every ownership and dependency check', () => {
    expect(runAllOwnershipChecks(REPO_ROOT)).toEqual([]);
  });

  test('checkRouteOwnership flags missing and stale routes', () => {
    const live = ROUTE_OWNERSHIP.map(({ method, path }) => ({ method, path }));
    expect(checkRouteOwnership(live, ROUTE_OWNERSHIP)).toEqual([]);

    const withExtra = [...live, { method: 'GET', path: '/api/untagged' }];
    expect(checkRouteOwnership(withExtra, ROUTE_OWNERSHIP).some((e) => e.includes('/api/untagged'))).toBe(true);

    const missingOne = live.filter((r) => r.path !== '/api/ui/config');
    expect(checkRouteOwnership(missingOne, ROUTE_OWNERSHIP).some((e) => e.includes('stale route'))).toBe(true);
  });

  test('checkWsEvents flags missing inbound, stale inbound, and backend owner on /api/ui/ws', () => {
    const inbound = {
      '/ws': WS_EVENTS.filter((e) => e.channel === '/ws' && e.direction === 'in').map((e) => e.type),
      '/api/ui/ws': WS_EVENTS.filter((e) => e.channel === '/api/ui/ws' && e.direction === 'in').map((e) => e.type),
    };
    expect(checkWsEvents(inbound, WS_EVENTS)).toEqual([]);

    const extraIn = { ...inbound, '/ws': [...inbound['/ws'], 'unregistered_event'] };
    expect(checkWsEvents(extraIn, WS_EVENTS).some((e) => e.includes('unregistered_event'))).toBe(true);

    const badChannel = [
      ...WS_EVENTS,
      { type: 'oops', direction: 'out' as const, owner: 'backend' as const, channel: '/api/ui/ws' as const },
    ];
    expect(checkWsEvents(inbound, badChannel).some((e) => e.includes("must have owner 'ui'"))).toBe(true);

    const outbound = {
      '/ws': WS_EVENTS.filter((e) => e.channel === '/ws' && e.direction === 'out'),
      '/api/ui/ws': WS_EVENTS.filter((e) => e.channel === '/api/ui/ws' && e.direction === 'out'),
    };
    expect(checkWsEvents(inbound, WS_EVENTS, outbound)).toEqual([]);
    const extraOut = {
      ...outbound,
      '/ws': [
        ...outbound['/ws'],
        { type: 'unregistered_out', direction: 'out' as const, owner: 'backend' as const, channel: '/ws' as const },
      ],
    };
    expect(checkWsEvents(inbound, WS_EVENTS, extraOut).some((e) => e.includes('unregistered_out'))).toBe(true);
  });

  test('renderOwnershipModule emits zero imports and checkOwnershipFileSync detects drift', () => {
    const data = collectOwnershipData();
    const rendered = renderOwnershipModule(data);
    expect(extractImports(rendered)).toEqual([]);
    expect(checkOwnershipFileSync(REPO_ROOT, data)).toEqual([]);

    const root = mkdtempSync(join(tmpdir(), 'ownership-sync-'));
    temps.push(root);
    mkdirSync(join(root, 'backend/kernel'), { recursive: true });
    writeFileSync(join(root, 'backend/kernel/ownership.ts'), '// stale\n');
    expect(checkOwnershipFileSync(root, data).some((e) => e.includes('out of date'))).toBe(true);
  });

  test('checkSettingsOwnership catches backend code reading UI-owned settings', () => {
    const good = defineModule({
      sections: [{ id: 's', order: 1 }],
      settings: { 's.k0': bool({ owner: 'ui', default: false, section: 's' }) },
    });
    expect(checkSettingsOwnership([good])).toEqual([]);

    const root = mkdtempSync(join(tmpdir(), 'ownership-settings-'));
    temps.push(root);
    mkdirSync(join(root, 'plugins/demo/hub'), { recursive: true });
    writeFileSync(
      join(root, 'plugins/demo/hub/hub.ts'),
      'const example = "settings.bool(\'s.k0\')"; export const x = (settings: any) => settings?.bool(`s.k0`);\n',
    );
    const errs = checkSettingsOwnership([good], root);
    expect(errs).toEqual([expect.stringContaining("reads UI-owned setting 's.k0'")]);

    const badUi = defineModule({
      sections: [{ id: 's', order: 1 }],
      settings: { 's.backend': bool({ owner: 'backend', default: false, section: 's' }) },
    });
    const uiErrs = checkSettingsOwnership([good], undefined, badUi);
    expect(uiErrs.some((e) => e.includes('UI setting s.backend') && e.includes("owner 'ui'"))).toBe(true);
  });

  test('checkUiDependencyDirection rejects backend internal imports and ownership.ts imports', () => {
    const root = mkdtempSync(join(tmpdir(), 'ownership-deps-'));
    temps.push(root);
    mkdirSync(join(root, 'backend/kernel/ui'), { recursive: true });
    writeFileSync(join(root, 'backend/kernel/ownership.ts'), "import { x } from '#shared/lib/brand.ts';\nexport const y = x;\n");
    writeFileSync(
      join(root, 'backend/kernel/ui/bad.ts'),
      "import { Machines } from '#kernel/machines/manager.ts';\nimport { chatFeature } from '../../../plugins/chat/hub/index.ts';\nexport const z = [Machines, chatFeature];\n",
    );
    const catalog = join(root, 'plugins/browser/hub/webapps');
    mkdirSync(catalog, { recursive: true });
    writeFileSync(join(catalog, 'routes.ts'), "import './store.ts';\nimport '../forwards.ts';\nimport '../../shared/contract.ts';\n");
    mkdirSync(join(root, 'plugins/browser/shared'));
    writeFileSync(join(root, 'plugins/browser/shared/contract.ts'), "import 'node:fs';\n");
    const errors = checkUiDependencyDirection(root);
    expect(errors.filter((e) => e.startsWith('plugins/browser/'))).toEqual([
      expect.stringContaining('../forwards.ts'),
      expect.stringContaining('contract.ts: must have zero imports'),
    ]);
    expect(errors.some((e) => e.includes('ownership.ts') && e.includes('zero imports'))).toBe(true);
    expect(errors.some((e) => e.includes('bad.ts') && e.includes('#kernel/machines/manager.ts'))).toBe(true);
    expect(errors.some((e) => e.includes('bad.ts') && e.includes('../../../plugins/chat/hub/index.ts'))).toBe(true);
  });
});
