import type { MachineOwner } from '../../../backend/plugin-api/store.ts';
import { SavedHiddenSessions } from './hidden.ts';
import { SavedHandoverStore } from './handover.ts';

export const machineState: MachineOwner = {
  storage: 'database',
  forget(id, { file, logger }) {
    new SavedHiddenSessions(file, logger).removeMachine(id);
    new SavedHandoverStore(file, logger).removeMachine(id);
  },
};
