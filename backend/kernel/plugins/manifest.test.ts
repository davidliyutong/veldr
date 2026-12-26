import { expect, test } from 'bun:test';
import { activationLevels, activationOrder, needsReload } from './manifest.ts';
import { hubManifest } from '#shared/plugins/manifest.ts';
import { checkClaims } from './routes.ts';
import { declareHub } from './declarations.ts';
import { bool } from '../config/settings/define.ts';

const base = {};
const provider = { id: 'p', order: 3, hub: base };
const client = { id: 'c', order: 1, hub: { ...base, requires: ['p'] } };

test('only required providers determine activation levels, with cycles and unsafe reload edges rejected', () => {
  const observer = { id: 'o', order: 2, hub: { ...base, uses: ['c'] } };
  expect(activationLevels([client, provider, observer]).map((level) => level.map((p) => p.id))).toEqual([['o', 'p'], ['c']]);
  expect(activationOrder([client, provider, observer]).map((p) => p.id)).toEqual(['o', 'p', 'c']);
  const diamond = [
    { id: 'e', order: 1, hub: { requires: ['c', 'd'] } },
    { id: 'd', order: 2, hub: { requires: ['a', 'b'] } },
    { id: 'c', order: 1, hub: { requires: ['a'] } },
    { id: 'b', order: 2, hub: {} },
    { id: 'a', order: 1, hub: {} },
  ];
  expect(activationLevels(diamond).map((level) => level.map((p) => p.id))).toEqual([['a', 'b'], ['c', 'd'], ['e']]);
  expect(activationOrder(diamond).map((p) => p.id)).toEqual(['a', 'b', 'c', 'd', 'e']);
  expect(() => activationOrder([client, { ...provider, hub: { ...base, requires: ['c'] } }])).toThrow('cyclic');
  expect(() => activationOrder([observer])).toThrow('invalid hub dependency');
  expect(() => activationOrder([{ ...client, desktop: true }, provider])).toThrow('reload');
  expect(needsReload({ ...provider, shortcuts: [{}] })).toBe(true);
  expect(needsReload({ ...provider, machine: true, hub: { ...base, reload: false } })).toBe(false);
});

test('only a global backend switch declared by the plugin can control it', () => {
  expect(hubManifest.safeParse({ ...base, toggle: false, defaultOff: false }).success).toBe(false);
  const manifest = { id: 'sample', operation: 'files' as const, hub: { ...base, toggle: 'sample.run' } };
  const routes: never[] = [];
  expect(() => declareHub(manifest, { routes })).toThrow('invalid hub toggle');
  const settings = { 'sample.run': bool({ owner: 'ui', default: false, section: 'test' }) };
  expect(() => declareHub(manifest, { routes, settings: { settings } })).toThrow('invalid hub toggle');
});

test('intersecting parameters with no common sample cannot shadow host routes', () => {
  expect(() =>
    checkClaims([
      { feature: 'host', method: 'GET', path: '/api/p/:item/open' },
      { feature: 'plugin', method: 'ALL', path: '/api/p/files/:action' },
    ]),
  ).toThrow('takes the requests');
});

test('renaming parameters cannot reserve the same route twice within one plugin', () => {
  expect(() =>
    checkClaims([
      { feature: 'files', method: 'GET', path: '/api/m/:id/files/:file' },
      { feature: 'files', method: 'GET', path: '/api/m/:node/files/:name' },
    ]),
  ).toThrow('takes the requests');
});

test('a route cannot reserve HEAD separately or change its method when Hono registers it', () => {
  for (const method of ['HEAD', 'get', 'all'])
    expect(() => checkClaims([{ feature: 'x', method, path: '/api/example' }])).toThrow('unsupported route method');
});

test('reservations include method-independent proxy, upgrade, asset and navigation patterns', () => {
  const claim = (path: string, owner: 'ui' | 'backend' = 'backend') => checkClaims([{ feature: 'x', method: 'ALL', path, owner }]);
  for (const path of ['/api/ui', '/api/ui/*', '/api/ui/:path', '/api/:half/open', '/:prefix/ui', '/api/*', '/*'])
    expect(() => claim(path)).toThrow('UI namespace');
  for (const path of ['/api', '/api/uix', '/:prefix/ui', '/api/:id', '/api/backend/*'])
    expect(() => claim(path, 'ui')).toThrow('UI namespace');
  for (const path of ['/', '/assets/:x', '/m/:id/*', '/m/a/gui/:win', '/@fs/*']) expect(() => claim(path)).toThrow('shell path');
  for (const path of ['/api/:part{.+}', '/api/ui?', '/api/%75i', '/api/ui/../backend', '/api//ui'])
    expect(() => claim(path)).toThrow('unsupported route');
  for (const path of ['/ws', '/api/uix', '/m/:id/gui/:win/ws', '/m/:id/gui/:win/close']) claim(path);
  claim('/api/ui/*', 'ui');
  for (const path of ['/m/:id/code/*', '/m/:other/code', '/api/m/:id/code/:operation'])
    expect(() => claim(path)).toThrow('reserved workbench');
  const route = { feature: 'example', method: 'POST', machineParam: 'id', kind: 'http', owner: 'backend', workbench: 'start' } as const;
  for (const path of ['/api/m/:id/bridge', '/api/m/:id/code/*', '/api/m/:id/code/status'])
    expect(() => checkClaims([{ ...route, path }])).toThrow('invalid isolated workbench grant');
});
