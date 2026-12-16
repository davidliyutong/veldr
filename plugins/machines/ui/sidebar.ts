import { registerMachineSidebar } from '@host/owned/machines';
import type { ResidentInstaller } from '@host/resident';
import { machineActions } from './actions';
import { coreBusy, observeCore } from './coreActivity';
import { MachineStatus } from './MachineStatus';
import { machineMenu, machinesMenu } from './menus';

export const installMachineSidebar: ResidentInstaller = (plan) =>
  registerMachineSidebar(plan, {
    status: MachineStatus,
    menu: machineMenu,
    selectionMenu: machinesMenu,
    rename: machineActions.startRename,
    remove: machineActions.removeMachines,
    move: machineActions.moveMachines,
    enable: (m) => machineActions.setMachinesEnabled([m], true),
    restartCore: (m) => machineActions.terminalCore(m, 'restart'),
    coreBusy,
    observeCore,
  });
