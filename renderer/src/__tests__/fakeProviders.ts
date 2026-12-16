// Consumer tests supply discovery results without gaining registry operations.
import { afterEach } from 'vitest';
import { useProviders } from '../ai/providers';
import type { ProviderView } from '../plugin-host/providers';

afterEach(() => useProviders.setState(useProviders.getInitialState(), true));

export function supplyProviders(providers?: ProviderView[]) {
  useProviders.setState({ loaded: !!providers, providers: providers ?? [], error: undefined, models: {}, purposes: [] });
}

export function testProvider(fields: Pick<ProviderView, 'id' | 'type'> & Partial<ProviderView>): ProviderView {
  return {
    editRevision: 'before',
    name: '',
    enabled: true,
    visibleModels: [],
    manualModels: [],
    caps: [],
    status: { available: true },
    ...fields,
  };
}

export const agent = (kind: string, fields?: Partial<ProviderView>) =>
  testProvider({ id: kind, type: 'agent', kind, caps: [`chat:${kind}`], ...fields });
