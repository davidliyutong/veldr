// Model the settings owner independently of the optimistic UI. After
// overlapping edits a read returns the owner's complete snapshot.

import { useHubPlugins } from '../core/hubPlugins';
import { hubPlugins } from '../core/hubPlugins.gen';
import { vi } from 'vitest';
import { builtinDefaults, useSettings, type SettingState } from '../core/settings';

/** For feature fakes that also serve their own routes. A 2xx response
 * without a settings snapshot is an unconfirmed write. */
export function savedSettingResponse(body: RequestInit['body']) {
  const { key, value } = JSON.parse(String(body));
  const previous = useSettings.getState().values;
  return Response.json({ defsRev: 0, values: { ...previous, [key]: { ...previous[key], value, source: 'global' } }, problems: [] });
}

export function fakeHubPlugins(values: Record<string, SettingState> = {}) {
  const previous = useHubPlugins.getState().document;
  const revision = (previous?.revision ?? 0) + 1;
  useHubPlugins.setState({
    document: {
      hubId: 'test',
      bootId: 'test',
      generation: 1,
      revision,
      catalogRevision: 1,
      capabilities: [],
      hubRestartRequired: false,
      plugins: [...hubPlugins].map((id, i) => {
        const key = 'plugins.' + id + '.enabled';
        const on = (values[key]?.value ?? builtinDefaults[key]) !== false;
        const old = previous?.plugins.find((p) => p.id === id);
        return {
          id,
          applied: on,
          desired: on,
          reload: !(key in builtinDefaults),
          state: !on
            ? { kind: 'off' }
            : old?.state.kind === 'active'
              ? old.state
              : { kind: 'active', activation: { plugin: id, generation: 1, seq: revision * 100 + i } },
        };
      }),
    },
    retained: new Set(),
  });
}

export function fakeSettingsApi() {
  const writes: Array<{ method: string; url: string; body?: unknown }> = [];
  let values: Record<string, SettingState> | undefined;
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    const endpoint = new URL(String(url), 'http://localhost');
    const method = init?.method ?? 'GET';
    const route = /^\/api\/(backend|ui)\/settings(\/global)?$/.exec(endpoint.pathname);
    if (!route) return Response.json({ error: 'unknown' }, { status: 404 });
    const scope = route[2] && 'global';
    values ??= { ...useSettings.getState().values };
    if (method === 'PUT') {
      const body = JSON.parse(String(init?.body));
      writes.push({ method, url: String(url), body });
      const previous = values[body.key];
      if (scope && (!previous || previous.source !== body.source || JSON.stringify(previous.value) !== JSON.stringify(body.expected)))
        return Response.json({ error: 'conflict' }, { status: 409 });
      if (scope && body.value === null) values[body.key] = { ...previous, value: builtinDefaults[body.key], source: 'default' };
      else if (!scope || JSON.stringify(previous?.value) !== JSON.stringify(body.value))
        values[body.key] = { ...previous, value: body.value, source: 'global' };
      if (useHubPlugins.getState().document && body.key.startsWith('plugins.')) fakeHubPlugins(values);
      if (scope) return Response.json({ defsRev: 0, values, problems: [], applied: { key: body.key, scope } });
    } else if (method === 'DELETE') {
      const key = endpoint.searchParams.get('key');
      if (!key || !Object.hasOwn(builtinDefaults, key)) return Response.json({ error: 'unknown' }, { status: 404 });
      writes.push({ method, url: String(url) });
      values[key] = { ...values[key], value: builtinDefaults[key], source: 'default' };
    } else if (method !== 'GET') return Response.json({ error: 'unknown' }, { status: 405 });
    return Response.json({ defsRev: 0, values, problems: [] });
  });
  return writes;
}

/** Turns VS Code on in tests (plugins.vscode.enabled is off by default). */
export function vscodeOn() {
  useSettings.setState((s) => ({ values: { ...s.values, 'plugins.vscode.enabled': { value: true, source: 'global' } } }));
}
