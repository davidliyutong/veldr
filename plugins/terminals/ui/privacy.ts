import type { ResidentInstaller } from '@host/resident';
import { registerSectionExtension } from '@host/settingsPages';
import { localMachine } from '@host/localMachine';
import { fullDiskAccessAvailable } from './commands';
import { FullDiskAccess, fullDiskAccessMatches } from './FullDiskAccess';
import './privacy.css';

export const installPrivacy: ResidentInstaller = (plan) => {
  registerSectionExtension(plan, 'terminal', {
    row: {
      component: FullDiskAccess,
      matches: (query) => fullDiskAccessAvailable() && !!localMachine() && fullDiskAccessMatches(query),
    },
  });
};
