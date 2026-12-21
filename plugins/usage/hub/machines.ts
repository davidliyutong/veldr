import type { MachineOwner } from '../../../backend/plugin-api/store.ts';
import { Store } from './store.ts';

export const machineState: MachineOwner = {
  storage: 'database',
  forget(id, { file, logger }) {
    new Store(file, logger).forgetMachine(id);
  },
};
