import { useStore } from './store';

/** The hub's local machine, whose processes the access concerns. */
export function localMachine(s = useStore.getState()): string | undefined {
  return s.order.find((id) => s.machines[id]?.kind === 'local');
}
