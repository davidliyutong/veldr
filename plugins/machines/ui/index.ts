import type { ResidentInstaller } from '@host/resident';
import { registerResidentOverlay } from '@host/registry';
import { MachineDialogs } from './dialogs';
import { createElement } from 'react';
import { MACHINE_PAGE, registerSectionExtension } from '@host/settingsPages';
import { MachineSettingsOverview } from './MachineSettingsOverview';
import { KnownHosts } from './KnownHosts';
import { MACHINES_PAGE, MachinesLinks } from './MachinesArea';
import { installDeployProgress } from './DeployProgress';
import { installMachineSidebar } from './sidebar';
import { installDiff } from './MachineDiff';
import './machines.css';

export const install: ResidentInstaller = (plan) => {
  registerResidentOverlay(plan, 'machines', MachineDialogs);
  installMachineSidebar(plan);
  installDeployProgress(plan);
  installDiff(plan);
  registerSectionExtension(plan, MACHINE_PAGE, { overview: MachineSettingsOverview });
  registerSectionExtension(plan, MACHINES_PAGE, {
    header: () => createElement(MachinesLinks, { here: 'all' }),
    footer: KnownHosts,
  });
};
