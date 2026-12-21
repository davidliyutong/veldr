import { create } from 'zustand';
import { useStore } from '@host/windowState';

export type MachineDialog = { kind: 'closed' } | { kind: 'add'; id: number } | { kind: 'login'; id: number; machine: string };
const state = create<MachineDialog>(() => ({ kind: 'closed' }));
export const useMachineDialog = () => state();
export const currentDialog = state.getState;
let sequence = 0;

// Each opening owns its callbacks, including a close arriving after a
// second visit to the same machine. Watch the connection even during lazy loading.
function loginTarget(m: string) {
  const { machines, sshLogin } = useStore.getState();
  const machine = machines[m];
  return sshLogin && machine?.kind === 'ssh' && !machine.code && machine.status !== 'ready' && machine.status !== 'disabled'
    ? machine
    : undefined;
}

let unsubscribe: (() => void) | undefined;
state.subscribe((dialog) => {
  unsubscribe?.();
  unsubscribe = undefined;
  if (dialog.kind === 'closed') return;
  const original = dialog.kind === 'login' ? loginTarget(dialog.machine) : undefined;
  unsubscribe = useStore.subscribe((next, prev) => {
    if (next.connected !== prev.connected) return closeDialog(dialog);
    if (dialog.kind === 'login') {
      const current = loginTarget(dialog.machine);
      if (!current || current.target !== original?.target) closeDialog(dialog);
    }
  });
});
if (import.meta.hot) import.meta.hot.dispose(() => unsubscribe?.());

export function openAddMachine() {
  if (currentDialog().kind === 'closed') state.setState({ kind: 'add', id: ++sequence }, true);
}
export function openLogin(machine: string) {
  if (currentDialog().kind !== 'add' && loginTarget(machine)) state.setState({ kind: 'login', id: ++sequence, machine }, true);
}
export function closeDialog(dialog: MachineDialog) {
  if (currentDialog() === dialog) state.setState({ kind: 'closed' }, true);
}
