// Every route the hub serves has an operation category, and mobile clients
// reach exactly the routes of their operation set (docs/features/08,
// SECURITY.md): the routes are kernel/ownership.ts's table, which
// scripts/ownership.ts keeps equal to the composed hub's.
import { describe, expect, test } from 'bun:test';
import { ROUTE_OWNERSHIP } from '../ownership.ts';
import { Access, deviceClassAllows, levelAllows, OPERATIONS } from './index.ts';
import { requestTarget } from './target.ts';

/** A path the pattern matches: each parameter and wildcard one segment. */
const concrete = (pattern: string) =>
  pattern
    .split('/')
    .map((s) => (s.startsWith(':') || s === '*' ? 'x' : s))
    .join('/');

const targets = () => {
  const access = new Access();
  return ROUTE_OWNERSHIP.map((r) => ({
    route: `${r.method} ${r.path}`,
    target: requestTarget(r.method === 'ALL' ? 'GET' : r.method, concrete(r.path), access),
  }));
};

describe('request categories', () => {
  test('every route has one', () => {
    const unclassified = targets()
      .filter((t) => t.target.operation === undefined)
      .map((t) => t.route);
    expect(unclassified).toEqual([]);
  });

  test('mobile clients reach the attention inbox, chats and the terminal protocol only', () => {
    const mobile = targets()
      .filter((t) => deviceClassAllows('mobile', t.target.operation))
      .map((t) => t.route)
      .sort();
    expect(mobile).toEqual(
      [
        'GET /ws',
        'GET /api/ui/ws',
        'GET /api/config',
        'GET /api/ui/config',
        'GET /api/backend/config',
        'GET /api/settings',
        'GET /api/ui/settings',
        'GET /api/backend/settings',
        'GET /api/keybindings',
        'GET /api/access/capabilities',
        'PUT /api/push/target',
        'DELETE /api/push/target',
        'PUT /api/push/presence',
        'GET /api/machines',
        'GET /api/v1/term',
        'GET /api/m/:id/p/agents/candidates',
        'GET /api/m/:id/p/agents/resolve',
        'GET /api/m/:id/p/agents/tail',
        'GET /api/p/chat/states',
        'GET /api/p/chat/ws',
        'GET /api/m/:id/p/chat/agents',
        'POST /api/m/:id/p/agents/choose',
        'POST /api/m/:id/p/chat/agents',
        'GET /api/m/:id/p/chat/chats',
        'POST /api/m/:id/p/chat/sessions',
        'POST /api/m/:id/p/chat/sessions/hide',
        'POST /api/m/:id/p/chat/new',
        'POST /api/m/:id/p/chat/close',
        'DELETE /api/m/:id/p/chat/chat',
        'POST /api/m/:id/p/chat/archive',
        'POST /api/m/:id/p/chat/unarchive',
        'POST /api/m/:id/p/chat/seen',
        'POST /api/m/:id/p/chat/handoff',
        'POST /api/m/:id/p/chat/trust',
        'POST /api/m/:id/p/chat/untrust',
        'GET /api/m/:id/p/chat/trusted',
        'POST /api/m/:id/p/chat/trusted',
        'GET /api/m/:id/p/chat/models',
        'POST /api/m/:id/p/chat/models',
        'POST /api/m/:id/p/chat/fork',
        'POST /api/m/:id/p/chat/switch',
        'GET /api/m/:id/p/chat/export',
        'GET /api/m/:id/p/chat/events',
      ].sort(),
    );
  });

  // A viewer reaches the routes of the categories a phone does, for its own
  // reason: what it observes (the shell, terminals, the agents' state,
  // chats) and nothing else; what changes things among them refuses it in
  // each route (checkGuarded).
  test('viewers reach the routes of the same categories as phones', () => {
    const viewed = targets()
      .filter((t) => levelAllows('view', t.target.operation))
      .map((t) => t.route)
      .sort();
    const phone = targets()
      .filter((t) => deviceClassAllows('mobile', t.target.operation))
      .map((t) => t.route)
      .sort();
    expect(viewed).toEqual(phone);
  });

  // What a user granted some resources only reads without a grant on the
  // route's own tags: the shell, its own phone's target and presence, and
  // what serves several machines, which tells each caller only of the
  // machines it may view (the machine list, the channels, the chats'
  // states; docs/features/08-web-access-and-security.md).
  test('the discovery reads', () => {
    const bootstrap = targets()
      .filter((t) => t.target.isBootstrapRead)
      .map((t) => t.route)
      .sort();
    expect(bootstrap).toEqual(
      [
        'GET /ws',
        'GET /api/ui/ws',
        'GET /api/config',
        'GET /api/ui/config',
        'GET /api/backend/config',
        'GET /api/settings',
        'GET /api/ui/settings',
        'GET /api/backend/settings',
        'GET /api/keybindings',
        'GET /api/access/capabilities',
        'PUT /api/push/target',
        'DELETE /api/push/target',
        'PUT /api/push/presence',
        'GET /api/machines',
        'GET /api/v1/term',
        'GET /api/p/chat/states',
        'GET /api/p/chat/ws',
      ].sort(),
    );
  });

  test("the terminal core's and chat host's lifecycle and Collaboration are not the mobile set's", () => {
    const access = new Access();
    const op = (method: string, path: string) => requestTarget(method, path, access).operation;
    expect(op('GET', '/api/m/local/hc')).toBe('machines');
    for (const action of ['start', 'stop', 'restart']) expect(op('POST', `/api/m/local/hc/${action}`)).toBe('machines');
    expect(op('GET', '/api/m/local/privacy')).toBe('machines');
    expect(op('POST', '/api/m/local/p/chat/host/stop')).toBe('machines');
    expect(op('GET', '/api/p/chat/hosts')).toBe('machines');
    expect(op('GET', '/api/m/local/p/monitor/volumes')).toBe('machines');
    for (const action of ['mount', 'unmount', 'eject']) expect(op('POST', `/api/m/local/p/monitor/volumes/${action}`)).toBe('machines');
    expect(op('GET', '/api/v1/term')).toBe('terminal');
    for (const path of ['/api/p/collab', '/api/p/collab/mcp', '/api/p/collab/sessions', '/api/p/collab/config/publish'])
      expect(op('POST', path)).toBe('collab');
    for (const o of ['machines', 'collab'] as const) expect(deviceClassAllows('mobile', o)).toBe(false);
  });

  test('monitor/volumes requires machine-level access, denying users who only hold monitor:operate while metrics and signal stay allowed', () => {
    const access = new Access([
      { subject: 'mon-only', tag: 'plugin:monitor', level: 'operate' },
      { subject: 'mon-scoped', tag: 'machine:x,plugin:monitor', level: 'operate' },
      { subject: 'mach-ops', tag: 'machine:x', level: 'operate' },
    ]);
    const check = (user: string, method: string, path: string, requiredLevel: 'view' | 'operate' = 'operate') => {
      const target = requestTarget(method, path, access);
      return access.evaluate({
        user,
        client: 'remote',
        deviceClass: 'desktop',
        resourceTags: target.tags,
        requiredLevel,
        operation: target.operation,
      });
    };

    for (const u of ['mon-only', 'mon-scoped']) {
      // Metrics and process signals remain allowed for monitor:operate users.
      expect(check(u, 'GET', '/api/m/x/p/monitor/metrics', 'view').allowed).toBe(true);
      expect(check(u, 'POST', '/api/m/x/p/monitor/signal', 'operate').allowed).toBe(true);
      // Removable volume listing and mutations are denied (machines category without plugin:monitor tag).
      expect(check(u, 'GET', '/api/m/x/p/monitor/volumes', 'view').allowed).toBe(false);
      for (const action of ['mount', 'unmount', 'eject']) {
        expect(check(u, 'POST', `/api/m/x/p/monitor/volumes/${action}`, 'operate').allowed).toBe(false);
      }
    }

    // Machine operators can list and act on removable volumes.
    expect(check('mach-ops', 'GET', '/api/m/x/p/monitor/volumes', 'view').allowed).toBe(true);
    for (const action of ['mount', 'unmount', 'eject']) {
      expect(check('mach-ops', 'POST', `/api/m/x/p/monitor/volumes/${action}`, 'operate').allowed).toBe(true);
    }
  });

  test('a path without a category fails closed for mobile clients only', () => {
    const access = new Access();
    for (const [method, path] of [
      ['GET', '/api/nothing'],
      ['POST', '/api/p/unknownplugin/do'],
      ['POST', '/api/m/local/p/unknownplugin/do'],
      ['GET', '/api/m/local/unknown'],
      ['POST', '/api/config'],
      ['POST', '/ws'],
    ]) {
      const t = requestTarget(method, path, access);
      expect(t.operation).toBeUndefined();
      expect(deviceClassAllows('mobile', t.operation)).toBe(false);
      expect(deviceClassAllows('desktop', t.operation)).toBe(true);
    }
    for (const o of OPERATIONS) expect(deviceClassAllows('desktop', o)).toBe(true);
  });
});
