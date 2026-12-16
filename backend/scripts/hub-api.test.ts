import { describe, expect, test } from 'bun:test';
import { REPO_ROOT } from '#shared/lib/repo.ts';
import { buildHubApiSnapshot, checkHubApiSnapshot, diffHubApiSnapshots, type HubApiSnapshot } from './hub-api.ts';

const clone = (s: HubApiSnapshot): HubApiSnapshot => JSON.parse(JSON.stringify(s)) as HubApiSnapshot;

describe('backend API contract snapshot (spec/hub-api/)', () => {
  test('committed spec/hub-api/snapshot.json is in sync with live backend', () => {
    expect(checkHubApiSnapshot(REPO_ROOT)).toEqual([]);
  });

  test('snapshot covers backend routes, proxies, WS protocols, capabilities, and excludes UI routes', () => {
    const snap = buildHubApiSnapshot(REPO_ROOT);
    expect(snap.api).toBeGreaterThanOrEqual(2);
    expect(snap.proto).toBeGreaterThanOrEqual(1);
    expect(snap.capabilities).toContain('forward.stream');
    expect(snap.capabilities).toContain('vault.proof');
    expect(snap.capabilities).toContain('pairing.request');

    // Excludes UI-only routes
    const routePaths = new Set(snap.routes.map((r) => r.path));
    expect(routePaths.has('/api/ui/config')).toBe(false);
    expect(routePaths.has('/api/ui/settings')).toBe(false);
    expect(routePaths.has('/api/keybindings')).toBe(false);
    expect(routePaths.has('/api/web-apps')).toBe(false);
    expect(routePaths.has('/*')).toBe(false);

    // Includes backend routes, devices, proxies, and WS endpoints
    expect(routePaths.has('/api/devices')).toBe(true);
    expect(routePaths.has('/api/devices/:did')).toBe(true);
    expect(routePaths.has('/api/access/pair-requests/:rid/approve')).toBe(true);
    expect(routePaths.has('/api/v1/term')).toBe(true);
    expect(routePaths.has('/api/p/chat/ws')).toBe(true);
    expect(routePaths.has('/m/:id/gui/:win/ws')).toBe(true);
    expect(snap.proxies.map((p) => p.path)).toEqual(['/m/:id/code', '/m/:id/code/*']);

    // Protocols & error codes populated
    expect(snap.wsEvents.out).toContain('machines');
    expect(snap.wsEvents.out).toContain('access');
    expect(snap.protocols.term.methods).toContain('terminal.list');
    expect(snap.protocols.term.methods).toContain('terminal.run');
    expect(snap.protocols.chat.inboundOps).toEqual(['attach', 'command', 'detach']);
    expect(snap.protocols.gui.outboundEvents).toContain('window');
    expect(snap.protocols.hublinkForward).toEqual({ lane: 'bulk', capability: 'forward.stream', openFields: ['m', 'port'] });
    expect(snap.errorCodes).toContain('device_revoked');
    expect(snap.errorCodes).toContain('pair_requests_full');
    expect(snap.errorCodes).not.toContain('proxy_secret');
  });

  test('diffHubApiSnapshots detects breaking changes and requires api bump', () => {
    const base = buildHubApiSnapshot(REPO_ROOT);

    // 1. Identical
    const same = diffHubApiSnapshots(base, clone(base));
    expect(same.inSync).toBe(true);
    expect(same.breaking).toEqual([]);
    expect(same.requiresApiBump).toBe(false);

    // 2. Removed route without api bump -> requiresApiBump
    const removedRoute = clone(base);
    (removedRoute.routes as Array<unknown>).pop();
    const d1 = diffHubApiSnapshots(base, removedRoute);
    expect(d1.breaking.length).toBeGreaterThan(0);
    expect(d1.requiresApiBump).toBe(true);

    // 3. Removed route WITH api bump -> allowed (requiresApiBump = false)
    const bumped = { ...removedRoute, api: base.api + 1 };
    const d2 = diffHubApiSnapshots(base, bumped);
    expect(d2.breaking.length).toBeGreaterThan(0);
    expect(d2.requiresApiBump).toBe(false);

    // 4. Changed route kind without api bump -> breaking
    const changedKind = clone(base);
    (changedKind.routes[0] as { kind: string }).kind = 'ws';
    expect(diffHubApiSnapshots(base, changedKind).requiresApiBump).toBe(true);

    // 5. Removed WS event, term method, chat op, GUI field, or error code -> breaking
    const removedWs = clone(base);
    (removedWs.wsEvents.out as string[]).pop();
    expect(diffHubApiSnapshots(base, removedWs).requiresApiBump).toBe(true);

    const removedTerm = clone(base);
    (removedTerm.protocols.term.methods as string[]).pop();
    expect(diffHubApiSnapshots(base, removedTerm).requiresApiBump).toBe(true);

    const removedErr = clone(base);
    (removedErr.errorCodes as string[]).pop();
    expect(diffHubApiSnapshots(base, removedErr).requiresApiBump).toBe(true);

    // 6. Purely additive route + capability -> non-breaking
    const added = clone(base);
    (added.routes as Array<{ method: string; path: string; kind: 'http' }>).push({
      method: 'GET',
      path: '/api/p/example/new',
      kind: 'http',
    });
    (added.capabilities as string[]).push('example.new');
    const d6 = diffHubApiSnapshots(base, added);
    expect(d6.breaking).toEqual([]);
    expect(d6.requiresApiBump).toBe(false);
    expect(d6.additive.length).toBe(2);
    expect(d6.inSync).toBe(false);
  });
});
