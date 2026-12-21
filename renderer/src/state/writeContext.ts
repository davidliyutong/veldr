// @state write-context | Current window and target | connection or identity transition | capture the current machine | retire outstanding confirmations | Window and target lifecycle
// @state-input window-access | A new identity invalidates pending decisions
// @state-input machine-list | Retire machine-scoped decisions when a target leaves or changes
import { useAccess } from '../platform/access';
import { useStore } from './store';

// Both stores live for this window. A generation also records changes that
// settle between two renders.
let generation = Symbol();
let selection = Symbol();
const targets = new Map<string, symbol>();
const invalidate = () => {
  generation = Symbol();
  targets.clear();
};
const offAccess = useAccess.subscribe(invalidate);
const offWindow = useStore.subscribe((next, previous) => {
  if (next.machineId !== previous.machineId) selection = Symbol();
  if (next.connected !== previous.connected) invalidate();
  if (next.machines !== previous.machines)
    for (const id of targets.keys()) {
      const a = previous.machines[id],
        b = next.machines[id];
      if (!a || !b || a.kind !== b.kind || a.target !== b.target || a.status !== b.status) targets.delete(id);
    }
});
if (import.meta.hot)
  import.meta.hot.dispose(() => {
    offAccess();
    offWindow();
  });

function machineToken(machine: string) {
  const token = targets.get(machine) ?? Symbol();
  targets.set(machine, token);
  return token;
}

// Explicit destinations (for example handing a draft to another machine)
// can change the foreground selection themselves. Keep the destination
// bound independently of focus.
export function captureMachine(machine: string) {
  const window = generation;
  const machines = useStore.getState().machines;
  const target = machines[machine] ? machineToken(machine) : undefined;
  return () =>
    generation === window && (target === undefined ? useStore.getState().machines === machines : targets.get(machine) === target);
}

// Navigation also belongs to the original selection, even after a round trip.
export function captureNavigation(machine?: string) {
  const selected = selection;
  const window = generation;
  const target = machine ? captureMachine(machine) : undefined;
  return () => selected === selection && (target ? target() : generation === window);
}

// Capture before showing a confirmation or reading the inputs to a write.
// Machine ids can be reused. Retain a token only while the same target
// stays in the observed connection state, even if it leaves and comes
// back between renders. Hub configuration can target an offline node.
export function captureWrite(machine?: string, requirement: 'ready' | 'configured' = 'ready') {
  const window = generation;
  if (machine === undefined) return () => window === generation;
  const state = useStore.getState();
  const target = state.machines[machine];
  if (!state.connected || !target || (requirement === 'ready' && target.status !== 'ready')) return () => false;
  const token = machineToken(machine);
  return () => window === generation && targets.get(machine) === token;
}

// Each caller owns its key namespace and decides when the operation has
// settled. A delayed release must never unlock a successor with the same key.
export function writeClaims<K>() {
  const held = new Map<K, symbol>();
  return (key: K, permitted = captureWrite()) => {
    if (!permitted() || held.has(key)) return;
    const token = Symbol();
    held.set(key, token);
    return {
      current: () => held.get(key) === token && permitted(),
      release: () => {
        if (held.get(key) === token) held.delete(key);
      },
    };
  };
}
