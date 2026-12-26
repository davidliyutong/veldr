import { createElement, lazy } from 'react';
import type { ResidentInstaller } from '@host/resident';
import { registerResidentOverlay } from '@host/registry';
import { MachineDialogs } from './dialogs';
import { MACHINE_PAGE, registerSectionExtension } from '@host/settingsPages';
import { MACHINES_PAGE } from './pages';
import { installDeployProgress } from './DeployProgress';
import { installMachineSidebar } from './sidebar';
import { installDiff } from './MachineDiff';
import './machines.css';

const MachineSettingsOverview = lazy(() =>
  import('./MachineSettingsOverview').then((m) => ({
    default: m.MachineSettingsOverview,
  })),
);
const KnownHosts = lazy(() => import('./KnownHosts').then((m) => ({ default: m.KnownHosts })));
const MachinesLinks = lazy(() => import('./MachinesArea').then((m) => ({ default: m.MachinesLinks })));
const MachinesHeader = () => createElement(MachinesLinks, { here: 'all' });

export const install: ResidentInstaller = (plan) => {
  registerResidentOverlay(plan, 'machines', MachineDialogs);
  installMachineSidebar(plan);
  installDeployProgress(plan);
  installDiff(plan);
  registerSectionExtension(plan, MACHINE_PAGE, {
    overview: MachineSettingsOverview,
  });
  registerSectionExtension(plan, MACHINES_PAGE, {
    header: MachinesHeader,
    footer: KnownHosts,
  });
};
