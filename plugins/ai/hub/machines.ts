import type { MachineOwner } from '../../../backend/plugin-api/store.ts';
import { AiStore } from './store.ts';

export const machineState: MachineOwner = {
  storage: 'database',
  forget(id, { file, logger }) {
    new AiStore(file, logger).clearCache({ scope: 'machine', machine: id });
  },
};
