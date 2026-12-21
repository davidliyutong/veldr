import { expect } from 'bun:test';
import { extended } from '#shared/testdata/extended.ts';
import { join } from 'node:path';
import { tempDir } from '#shared/testdata/tempdir.ts';
import { builtins } from './source-fixtures.ts';
import { testHub, testMachines, running } from '#kernel/testing.ts';
import { enableSetting } from '#kernel/config/toggles.ts';
import { needsReload } from '#kernel/plugins/manifest.ts';
import type { CatalogEntry } from '#kernel/plugins/catalog.ts';
import { restartRequest } from '../../../packages/hub-contract/src/plugins.ts';

// Run the host's generated loaders, including every opt-in plugin, against
// one isolated settings file. Missing machines let us exercise the real
// guards without connecting to a node.
extended('every built-in owns its routes through withdrawal and republication', exerciseCatalog, 30_000);

async function exerciseCatalog() {
  const plugins = builtins();
  const during = new Map<string, [number, string | null, string]>();
  const settings: Record<string, boolean> = {};
  const probe = async (p: CatalogEntry): Promise<[number, string | null, string]> => {
    const route = p.declarations().routes.find((r) => r.method === 'GET') ?? p.declarations().routes[0];
    if (!route) throw Error('no route');
    const path = route.path.replace(/:\w+|\*/g, 'absent');
    const res = await t.request(route.method === 'ALL' ? 'GET' : route.method, path, { desktop: true });
    const text = await res.text();
    return [res.status, res.headers.get('Retry-After'), text];
  };
  const features = plugins.map((p) => {
    const key = enableSetting(p.declarations());
    if (key) settings[key] = true;
    if ('extension' in p || key || !p.declarations().routes.length) return p;
    // Keep the retiring window open for a request, without a timer.
    return {
      ...p,
      async load() {
        const { activate } = await p.load();
        return {
          activate: async (ctx) => {
            await activate(ctx);
            ctx.dispose(async (reason) => {
              if (reason === 'restart') during.set(p.manifest.id, await probe(p));
            });
          },
        };
      },
    } satisfies CatalogEntry;
  });
  const t = testHub({
    catalog: features,
    settings,
    machines: testMachines([]),
    storage: { hubId: 'catalog', settingsPath: join(tempDir('hub-catalog-'), 'settings.json') },
  });
  const stop = running(t.hub);
  const runtime = t.hub.plugins;
  const get = () => runtime.document();
  const active = async (p: CatalogEntry) => {
    const state = get().plugins.find((q) => q.id === p.manifest.id)!.state;
    expect(state, p.manifest.id).toMatchObject({ kind: 'active' });
    if (p.declarations().routes.length) {
      const [status, , text] = await probe(p);
      expect(status, p.manifest.id).toBeLessThan(500);
      expect(text, p.manifest.id).not.toMatch(/"error":"plugin_(?:disabled|unavailable|failed)"/);
    }
    return state;
  };
  const restart = async () => {
    const d = get();
    const res = await t.request('POST', '/api/plugins/restart', { body: JSON.stringify(restartRequest(d)), desktop: true });
    expect(res.status).toBe(202);
    await res.text();
    await runtime.idle();
    expect(get()).toMatchObject({ hubRestartRequired: false, generation: d.generation + 1, restart: { phase: 'finished' } });
  };
  try {
    await t.hub.ready;
    expect(get().plugins).toHaveLength(plugins.length);
    for (const p of plugins) {
      const previous = await active(p);
      const key = enableSetting(p.declarations());
      if (!key) continue;
      const otherStates = () =>
        get()
          .plugins.filter((q) => q.id !== p.manifest.id)
          .map((q) => q.state);
      const others = otherStates();
      const reload = needsReload(p.manifest);
      await t.setSetting(key, false);
      if (reload) await restart();
      if (p.declarations().routes.length) {
        const [status, , text] = await probe(p);
        expect([status, JSON.parse(text).error], p.manifest.id).toEqual([404, 'plugin_disabled']);
      }
      if (!reload) expect(otherStates(), p.manifest.id).toEqual(others);
      await t.setSetting(key, true);
      if (reload) await restart();
      expect(await active(p), p.manifest.id).not.toEqual(previous);
      if (!reload) expect(otherStates(), p.manifest.id).toEqual(others);
    }
    const previous = get().plugins;
    await restart();
    for (const p of plugins) {
      if (!enableSetting(p.declarations()) && p.declarations().routes.length) {
        const [status, retry, text] = during.get(p.manifest.id)!;
        expect([status, retry, JSON.parse(text).error], p.manifest.id).toEqual([503, '1', 'plugin_unavailable']);
      }
      expect(await active(p)).not.toEqual(previous.find((q) => q.id === p.manifest.id)!.state);
    }
  } finally {
    await stop();
  }
}
