import type { ResidentInstaller } from '@host/resident';
import { registerSectionExtension } from '@host/settingsPages';
import { localMachine } from '@host/localMachine';
import { permissionsAvailable } from './commands';
import { Permissions, permissionsMatch } from './Permissions';
import './privacy.css';

export const installPrivacy: ResidentInstaller = (plan) => {
  registerSectionExtension(plan, 'terminal', {
    row: {
      component: Permissions,
      matches: (query) => permissionsAvailable() && !!localMachine() && permissionsMatch(query),
    },
  });
};
