// @state machine-connection-actions | Window and machine | Dial or target changes | Read the current connection options | Release observers when the view leaves | Machine status
// @state-input write-context | Retire callbacks captured for a previous connection
import type { MachineState } from '@host/machine';
import { useStore } from '@host/windowState';
import { useAccess } from '@host/access';
import { captureMachine, captureWrite } from '@host/writeContext';

// A failed dial with a pending retry offers both Stop and Retry now.
export function isAttempting(m: MachineState) {
  return !m.code && (m.status === 'connecting' || (m.status === 'error' && !!m.retrying));
}

export function connectionOptions(m: MachineState, sshLogin: boolean) {
  const usable = !m.code;
  return {
    authenticate: usable && sshLogin && m.kind === 'ssh' && m.status === 'auth_required',
    stop: isAttempting(m),
    retry: usable && (m.status === 'error' || m.status === 'auth_required'),
    enable: usable && m.status === 'disabled',
    disable: usable && m.status !== 'disabled',
  };
}

// A menu or overflow item can outlive the dial it described. A change of
// progress alone does not retire it.
export function captureConnection(m: MachineState) {
  const current = captureWrite(m.id, 'configured');
  return () => {
    const now = useStore.getState().machines[m.id];
    return (
      current() &&
      now &&
      now.kind === m.kind &&
      now.target === m.target &&
      now.status === m.status &&
      now.code === m.code &&
      now.retrying === m.retrying &&
      now.stopped === m.stopped
    );
  };
}

// Observe the same identity changes that invalidate a captured operation,
// including a disconnect and reconnect between renders.
export function observeConnection(id: string | undefined, reset: () => void) {
  const capture = () => (id === undefined ? captureWrite() : captureMachine(id));
  let current = capture();
  const check = () => {
    if (current()) return;
    current = capture();
    reset();
  };
  const offWindow = useStore.subscribe(check);
  const offAccess = useAccess.subscribe(check);
  return () => {
    offWindow();
    offAccess();
  };
}
