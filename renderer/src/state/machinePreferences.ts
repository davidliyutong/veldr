// @state machine-preferences | Browser partition and machine id | Directory choice or history change | Read the latest stored map per operation | Prune missing machines on write after a complete list | Local directory preferences
// @state-input machine-list | Only a complete list, including an empty one, proves absence
// @state-input browser-preferences | Preserve other machines' values across window updates
import { readPersistent, restoreRecord, writePersistent } from '@workspace/ui/persistentState';
import { useStore } from './store';

/** The caller owns one machine's value. Other entries can belong to a
 * different window or a machine whose snapshot has yet to arrive. */
export function machinePreferences<T>(key: string, decode: (value: unknown) => T) {
  const read = () => restoreRecord(readPersistent(key, {}));
  const get = (all: Record<string, unknown>, m: string) => decode(Object.hasOwn(all, m) ? all[m] : undefined);
  return {
    get: (m: string) => get(read(), m),
    update(m: string, change: (previous: T) => T | undefined) {
      const previous = read();
      const all = { ...previous, [m]: change(get(previous, m)) };
      if (all[m] === undefined) delete all[m];
      const { machinesLoaded, machines } = useStore.getState();
      if (machinesLoaded) for (const id of Object.keys(all)) if (!Object.hasOwn(machines, id)) delete all[id];
      writePersistent(key, Object.keys(all).length ? all : undefined);
    },
  };
}
