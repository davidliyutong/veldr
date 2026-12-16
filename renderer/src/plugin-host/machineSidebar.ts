import { createElement, memo, useCallback, useSyncExternalStore, type ComponentType } from 'react';
import { create } from 'zustand';
import { ownedMenu, type MenuEntry } from '@workspace/ui/contextMenu';
import { residentRegistry, type ResidentPlan } from '../core/residentRegistry';
import type { MachineState } from '../lib/machine';
import { captureWrite } from '../state/writeContext';

type StatusProps = { m: MachineState; backendError?: string };
type MachineSidebar = {
  status: ComponentType<StatusProps>;
  menu(m: string): MenuEntry[];
  selectionMenu(ids: string[]): MenuEntry[];
  rename(m: string): void;
  remove(ids: string[]): Promise<void>;
  move(ids: string[], slot: number): Promise<void>;
  enable(m: string): Promise<void>;
  restartCore(m: string): Promise<void>;
  coreBusy(m: string): boolean;
  observeCore(m: string, notify: () => void): () => void;
};

const useOwner = create<{ current?: MachineSidebar }>(() => ({}));
const sidebar = residentRegistry<MachineSidebar>('machine sidebar', (values) => useOwner.setState({ current: values.get('sidebar') }));
const owner = () => useOwner.getState().current;

export function registerMachineSidebar(plan: ResidentPlan, contribution: MachineSidebar): undefined {
  // Keep each installation distinct when a replacement reuses its functions.
  sidebar.register(plan, 'sidebar', { ...contribution });
}

// Replacing the plugin retires outstanding confirmations and rename fields.
export function captureMachineWrite(...args: Parameters<typeof captureWrite>) {
  const visit = owner();
  const permitted = captureWrite(...args);
  return () => visit === owner() && permitted();
}

export const MachineStatus = memo(function MachineStatus(props: StatusProps) {
  const status = useOwner((s) => s.current?.status);
  return status ? createElement(status, props) : null;
});

export function machineMenu(m: string) {
  const visit = owner();
  return visit ? ownedMenu(visit.menu(m), () => owner() === visit) : [];
}

export function machinesMenu(ids: string[]) {
  const visit = owner();
  return visit ? ownedMenu(visit.selectionMenu(ids), () => owner() === visit) : [];
}

export function captureMachineMove() {
  const visit = owner();
  return async (ids: string[], slot: number) => {
    if (visit && owner() === visit) await visit.move(ids, slot);
  };
}

export const startMachineRename = (m: string) => owner()?.rename(m);
export const removeMachines = (ids: string[]) => owner()?.remove(ids);

export function useCoreBusy(m: string) {
  const visit = useOwner((s) => s.current);
  const subscribe = useCallback((notify: () => void) => visit?.observeCore(m, notify) ?? (() => {}), [visit, m]);
  return useSyncExternalStore(subscribe, () => visit?.coreBusy(m) ?? true);
}

export const machineControl = {
  async enable(m: string) {
    await owner()?.enable(m);
  },
  async restartCore(m: string) {
    await owner()?.restartCore(m);
  },
};
