import type { MachineOwner } from '../../../backend/plugin-api/store.ts';
import { SavedForwards } from './saved.ts';

export const machineState: MachineOwner = {
  storage: 'database',
  forget(id, { file, logger }) {
    new SavedForwards(file, logger).removeMachine(id);
  },
};
