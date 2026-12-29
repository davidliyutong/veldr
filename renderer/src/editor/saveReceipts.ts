// @state save-receipts | Working copy and submitted model revision | baseline change or disposal | read back exact bytes without replay | window memory only | Machine content
// @state-input working-copies | Only the submitting model can accept a recovered baseline
import type { WorkingCopy } from '../core/workingCopy';
import { useStore } from '../state/store';
import { useAccess } from '../platform/access';
import { captureMachine } from '../state/writeContext';

// Keep only the digest while disconnected. Never retain a second copy of
// document text. The file can be identical even if someone else wrote it.

export interface Submission {
  m: string;
  path: string;
  at: number;
  size: number;
  hash: string;
  current: () => boolean;
}
export type Observation<T> = ({ kind: 'match' } & T) | { kind: 'different' | 'unknown' };

export function saveReceipts<P extends Submission, T>(
  observe: (p: P, signal: AbortSignal) => Promise<Observation<T>>,
  accept: (copy: WorkingCopy, p: P, result: T) => void,
  baseline: (copy: WorkingCopy) => unknown = (copy) => copy.fileVersion,
) {
  type Reading = {
    kind: 'reading' | 'retry';
    cancel: () => void;
    current: () => boolean;
    result: Promise<Observation<T>>;
  };
  type Pending = { data: P; phase: { kind: 'idle' | 'queued' } | Reading; off: () => void };
  const unknown = { kind: 'unknown' } as const;
  const pending = new WeakMap<WorkingCopy, Pending>();
  const writing = new WeakMap<WorkingCopy, () => boolean>();
  const saving = (copy: WorkingCopy) => writing.has(copy);
  const activeRead = ({ phase }: Pending) => (phase.kind === 'reading' || phase.kind === 'retry' ? phase : undefined);

  function claim(copy: WorkingCopy, m: string, path: string) {
    const model = copy.model;
    const version = baseline(copy);
    const uri = copy.uri;
    const current = () =>
      !copy.disposed && copy.m === m && copy.path === path && copy.uri === uri && copy.model === model && baseline(copy) === version;
    if (!current() || saving(copy)) return;
    const connected = captureMachine(m);
    writing.set(copy, connected);
    return {
      current,
      connected,
      release() {
        if (writing.get(copy) !== connected) return;
        writing.delete(copy);
        const p = pending.get(copy);
        // A disconnect followed by restoration can precede the fetch rejection.
        if (p && (!connected() || p.phase.kind === 'queued')) scheduleRecovery(copy, p);
      },
    };
  }

  // Only copies awaiting a receipt subscribe. A reconnect may race the save
  // or the previous verification read. Let it run once both have settled.
  function scheduleRecovery(copy: WorkingCopy, p: Pending) {
    const reading = activeRead(p);
    if (reading) {
      reading.kind = 'retry';
      reading.cancel();
      return;
    }
    p.phase = { kind: 'queued' };
    if (saving(copy)) return;
    queueMicrotask(() => {
      if (pending.get(copy) !== p || p.phase.kind !== 'queued' || saving(copy)) return;
      p.phase = { kind: 'idle' };
      const state = useStore.getState();
      if (copy.disposed || (!copy.holderCount && !copy.dirty) || !state.connected || state.machines[p.data.m]?.status !== 'ready') return;
      void recover(copy);
    });
  }

  function read(p: Pending): Reading {
    const connected = captureMachine(p.data.m);
    const abort = new AbortController();
    const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(10000)]);
    const current = () => !signal.aborted && connected();
    // Publish the shared read before invoking an observer that can reenter.
    const result = Promise.resolve()
      .then(() => (current() && p.data.current() ? observe(p.data, signal) : unknown))
      .catch(() => unknown);
    return (p.phase = { kind: 'reading', cancel: () => abort.abort(), current, result });
  }

  function remember(copy: WorkingCopy, data: P) {
    if (!data.current()) return;
    const { m } = data;
    const previous = pending.get(copy);
    const stopCopy = copy.subscribe(({ type }) => {
      if (pending.get(copy) === p && type !== 'content' && type !== 'save-failed' && type !== 'external-changed') forgetSubmission(copy);
    });
    const stopWindow = useStore.subscribe((next, prev) => {
      if (next.connected === prev.connected && next.machines[m]?.status === prev.machines[m]?.status) return;
      if (next.connected && next.machines[m]?.status === 'ready') scheduleRecovery(copy, p);
      else activeRead(p)?.cancel();
    });
    const stopAccess = useAccess.subscribe(() => scheduleRecovery(copy, p));

    const p: Pending = {
      data,
      phase: { kind: 'idle' },
      off() {
        stopCopy();
        stopWindow();
        stopAccess();
        activeRead(p)?.cancel();
      },
    };
    pending.set(copy, p);
    previous?.off();
  }

  function forgetSubmission(copy: WorkingCopy) {
    const p = pending.get(copy);
    pending.delete(copy);
    p?.off();
  }

  async function verify(copy: WorkingCopy, mode: 'check' | 'recover') {
    const p = pending.get(copy);
    if (!p || (mode === 'recover' && saving(copy))) return;
    const reading = activeRead(p) ?? read(p);
    const observed = await reading.result;
    if (pending.get(copy) !== p) return;
    if (!p.data.current()) {
      forgetSubmission(copy);
      return;
    }
    if (p.phase === reading) {
      p.phase = { kind: 'idle' };
      if (reading.kind === 'retry') scheduleRecovery(copy, p);
    }
    const result = reading.current() ? observed : unknown;
    // Only background recovery can commit here. An explicit save owns
    // its decision and can have acquired the write while this read ran.
    if (mode === 'recover') {
      if (result.kind !== 'match' || saving(copy)) return;
      forgetSubmission(copy);
      accept(copy, p.data, result);
    }
    return { p: p.data, result };
  }
  const check = (copy: WorkingCopy) => verify(copy, 'check');
  const recover = async (copy: WorkingCopy) => !!(await verify(copy, 'recover'));
  return { claim, remember, check, forget: forgetSubmission, saving, recover };
}
