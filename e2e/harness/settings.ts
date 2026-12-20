import { DEFS_HEADER } from '../../packages/hub-contract/src/settings.ts';
import type { PluginsDocument } from '../../packages/hub-contract/src/plugins.ts';
import { waitFor } from './wait.ts';

type Endpoint = { api<T>(method: string, path: string, body?: unknown): Promise<T> };

export async function settingHeaders(endpoint: Endpoint, method: string, path: string): Promise<Record<string, string>> {
  const base = /^(\/api\/(ui|backend)\/settings)(?:[/?]|$)/.exec(path)?.[1];
  if (!base || method === 'GET') return {};
  const { defsRev } = await endpoint.api<{ defsRev: number }>('GET', base);
  return { [DEFS_HEADER]: String(defsRev) };
}

// A write confirms the desired value only. A fixture that needs a running
// plugin waits for its actual binding before using it.
export async function switchHot(endpoint: Endpoint, id: string, enabled: boolean) {
  await endpoint.api('PUT', '/api/backend/settings', { key: 'plugins.' + id + '.enabled', value: enabled });
  await waitFor(
    async () => {
      const doc = await endpoint.api<PluginsDocument>('GET', '/api/plugins');
      return doc.plugins.some((p) => p.id === id && !p.reload && p.state.kind === (enabled ? 'active' : 'off'));
    },
    { what: id + (enabled ? ' activation' : ' retirement'), timeout: 20_000 },
  );
}
