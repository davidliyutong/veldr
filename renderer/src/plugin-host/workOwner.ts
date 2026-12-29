// @state work-owner-host | Window work authority wiring | machine removal, replacement or write-context change | re-register bridge on reload | unsubscribe when no machine-scoped owner is bound | Window write context and machine stream
// @state-input write-context | Supplies captureWrite for work admission and confirmation checks
// @state-input machine-list | Machine removal or replacement retires only that machine's work
import { captureWrite } from '../state/writeContext';
import { useStore } from '../state/store';
import { configureWorkAuthority } from '../lib/workOwner';

configureWorkAuthority({
  captureWrite: (machine) => captureWrite(machine),
  subscribeMachines: (onMachinesChange) =>
    useStore.subscribe((next, prev) => {
      if (next.machines === prev.machines) return;
      onMachinesChange((machine) => {
        const a = prev.machines[machine];
        const b = next.machines[machine];
        return !b || (!!a && (a.kind !== b.kind || a.target !== b.target));
      });
    }),
});

export {
  workOwner,
  workKey,
  machineOfWorkKey,
  workResources,
  createAuthorityScope,
  type AuthorityScope,
  type WorkEvent,
  type WorkOwner,
  type WorkOwnerOptions,
  type WorkResourcesSnapshot,
  type WorkRetain,
  type WorkRunContext,
  type WorkRunOptions,
  type WorkRunningState,
  type WorkSettledState,
  type WorkState,
} from '../lib/workOwner';

export { createWorkVisibility, useWork, useWorkVisibility, type UseWorkOptions, type WorkVisibility } from '../lib/workView';

export {
  toastUnhandledErrors,
  bridgeTaskProgress,
  confirmWork,
  type ToastUnhandledErrorsOptions,
  type WorkTaskBridge,
  type WorkTaskDescription,
  type WorkTaskPatch,
} from '../lib/workAdapters';
