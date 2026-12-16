// Consumers observe discovery but cannot publish registry edits through
// this entry. Only the provider settings package receives that interface.
import { providers } from '../core/builtinContracts';
export const { parsePurpose } = providers;
export type ProviderView = providers.ProviderView;
import { useProviders as registry } from '../ai/providers';
export { ProviderError, providerFailureText, providerInfoOf, providerName, invalidateProviderModels } from '../ai/providers';

type State = ReturnType<typeof registry.getState>;
type Snapshot = Readonly<Pick<State, 'loaded' | 'error' | 'rev' | 'load'>> & {
  readonly providers: ReadonlyArray<Readonly<State['providers'][number]>>;
};
const snapshots = new WeakMap<State, Snapshot>();
function read(state: State) {
  let snapshot = snapshots.get(state);
  if (!snapshot) {
    const { providers, loaded, error, rev, load } = state;
    snapshot = { providers, loaded, error, rev, load };
    snapshots.set(state, snapshot);
  }
  return snapshot;
}

export const useProviders = Object.assign(
  function useProviderSnapshot<T>(select: (snapshot: Snapshot) => T) {
    return registry((state) => select(read(state)));
  },
  { getState: () => read(registry.getState()) },
);
