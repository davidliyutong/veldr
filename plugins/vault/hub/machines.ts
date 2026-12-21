import { besideSettings, type MachineOwner } from '../../../backend/plugin-api/store.ts';
import { Store } from './store.ts';

export const machineState: MachineOwner = {
  storage: 'settings',
  async forget(id, { settingsFile }) {
    await Store.open(besideSettings(settingsFile, 'vault')).forgetMachine(id);
  },
};
