// Changes to the registry belong to its settings page. Reads and the
// request generation are shared with consumers of model discovery.
import { providerRequest, useProviders, ProviderError } from '@host/owned/providers';
import { t } from '@host/i18n';
import {
  providerEditPath,
  type ProviderView,
  type FimStyle,
  type ProviderType,
  type AgentKind,
  type ProviderModelsResponse,
} from '../shared/contract.ts';
import { captureWrite } from '@host/writeContext';

async function call<T>(method: string, path: string, body?: unknown, publish?: (saved: T) => void, signal?: AbortSignal): Promise<T> {
  const current = captureWrite();
  if (!current()) throw new DOMException('Access changed', 'AbortError');
  const result = await providerRequest<T>(method, path, body, signal).catch(async (error: unknown) => {
    if (error instanceof ProviderError && error.code === 'provider_changed' && current()) {
      await useProviders.getState().load(true);
      if (current()) throw new Error(t('providers.changed'));
    }
    if (!current()) throw new DOMException('Access changed', 'AbortError');
    throw error;
  });
  if (!current()) throw new DOMException('Access changed', 'AbortError');
  publish?.(result);
  return result;
}

// A dialog, picker or menu must use the entry it displayed, including
// when the hub has not yet delivered another window's change event.
export function sameProvider(p: ProviderView) {
  const row = useProviders.getState().providers.find((candidate) => candidate.id === p.id);
  return row?.editRevision === p.editRevision;
}

function change(entry: ProviderView, method: string, path: '' | '/key', body?: unknown) {
  return call<ProviderView>(method, providerEditPath(entry, path), body, (saved) => useProviders.getState().put(saved, entry));
}

export const providerCommands = {
  create: (body: { type: ProviderType; name?: string; baseUrl?: string; fim?: FimStyle; kind?: AgentKind; apiKey?: string }) =>
    call<ProviderView>('POST', '', body, (saved) => useProviders.getState().put(saved)),
  update: (
    entry: ProviderView,
    body: Partial<{
      name: string;
      enabled: boolean;
      baseUrl: string;
      fim: FimStyle | null;
      visibleModels: string[];
      manualModels: string[];
    }>,
  ) => change(entry, 'PATCH', '', body),
  remove: (entry: ProviderView) =>
    call<{ ok: true }>('DELETE', providerEditPath(entry), undefined, () => useProviders.getState().removed(entry)),
  setKey: (entry: ProviderView, apiKey: string) => change(entry, 'PUT', '/key', { apiKey }),
  deleteKey: (entry: ProviderView) => change(entry, 'DELETE', '/key'),
  test: (entry: ProviderView) => call<{ ok: true; latencyMs: number; models: number }>('POST', providerEditPath(entry, '/test'), {}),
  refreshModels: (entry: ProviderView, machine?: string) =>
    useProviders
      .getState()
      .refreshModels(entry.id, machine, (signal) =>
        call<ProviderModelsResponse>('POST', providerEditPath(entry, '/models'), machine ? { machine } : {}, undefined, signal),
      ),
};
