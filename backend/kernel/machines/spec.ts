// What a machine is to the hub: its record (Spec), and what the pages see
// of it (State), re-exported from the shared hub-contract definition.
import type { Info } from '#shared/proto/agentproto/index.ts';
import {
  LOCAL_ID,
  MAX_TARGET_LEN,
  Unusable,
  createMachineState,
  isMachineAttempting,
  isMachineRetrying,
  isMachineStopped,
  sameMachineConnection,
  transitionMachineConnection,
  validTarget,
  withMachineDeploy,
  withMachineTransport,
  type MachineConnectionState,
  type MachineDeploy,
  type MachineErrorRecovery,
  type MachineHC,
  type MachineKind,
  type MachineSpec,
  type MachineState,
  type MachineStatus,
  type MachineTransport,
  type UnusableCode,
} from '../../../packages/hub-contract/src/machine.ts';

export {
  LOCAL_ID,
  MAX_TARGET_LEN,
  Unusable,
  createMachineState,
  isMachineAttempting,
  isMachineRetrying,
  isMachineStopped,
  sameMachineConnection,
  transitionMachineConnection,
  validTarget,
  withMachineDeploy,
  withMachineTransport,
  type MachineConnectionState,
  type MachineErrorRecovery,
  type MachineTransport,
  type UnusableCode,
};

export type Kind = MachineKind;
export type Spec = MachineSpec;
export type Status = MachineStatus;
export type HCState = MachineHC;
export type Deploy = MachineDeploy;
export type State = MachineState<Info>;

/** The local machine, the stored ssh machines and the extra (--ssh) ones
 * not stored, each once. The local machine's stored record gives its
 * enabled flag and, when it has one, its label (else the host's name).
 * Stored machines whose target validTarget refuses are kept (they show an
 * error and are never dialed); extra ones are left out (the hub refuses
 * to start with one). */
export function loadSpecs(stored: readonly Spec[], extra: readonly Partial<Spec>[], hostname: string): Spec[] {
  const local: Spec = { id: LOCAL_ID, label: `${hostname.replace(/\.local$/, '')} (local)`, kind: 'local', enabled: true };
  const specs: Spec[] = [local];
  const seen = new Set([LOCAL_ID]);
  for (const s of stored) {
    if (s.id === LOCAL_ID) {
      local.enabled = s.enabled;
      if (s.label) local.label = s.label;
      continue;
    }
    if (seen.has(s.id) || s.kind !== 'ssh') continue;
    specs.push(s);
    seen.add(s.id);
  }
  for (const e of extra) {
    const target = e.target ?? '';
    const id = e.id || target;
    if (seen.has(id) || !validTarget(target)) continue;
    specs.push({ id, label: e.label || target, kind: 'ssh', target, enabled: e.enabled ?? true });
    seen.add(id);
  }
  return specs;
}

/** ids sorted by order: those order names first, in its order, then the
 * others as they were. */
export function sortByOrder(ids: readonly string[], order: readonly string[]): string[] {
  const out: string[] = [];
  for (const id of order) if (ids.includes(id) && !out.includes(id)) out.push(id);
  for (const id of ids) if (!out.includes(id)) out.push(id);
  return out;
}
