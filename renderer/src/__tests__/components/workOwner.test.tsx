// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { withTestRoot } from '@test/teardown';
import { PanelShownContext, useAsyncAction } from '@workspace/ui';
import { confirmDialog, useDialog } from '@workspace/ui/dialogState';
import { resetTasks, tasks } from '@workspace/ui/tasks';
import { ApiError } from '../../lib/api';
import type { MachineState } from '../../lib/machine';
import { useAccess } from '../../platform/access';
import { useStore } from '../../state/store';
import { createPluginHost, createServiceRegistry } from '../../plugin-host/platform';
import {
  bridgeTaskProgress,
  confirmWork,
  createAuthorityScope,
  createWorkVisibility,
  machineOfWorkKey,
  toastUnhandledErrors,
  useWork,
  workKey,
  workOwner,
  workResources,
  type WorkEvent,
  type WorkState,
} from '../../plugin-host/workOwner';

function deferred<T = string>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function setVisibility(state: 'visible' | 'hidden', dispatch = true) {
  Object.defineProperty(document, 'visibilityState', { value: state, configurable: true });
  Object.defineProperty(document, 'hidden', { value: state === 'hidden', configurable: true });
  if (dispatch) document.dispatchEvent(new Event('visibilitychange'));
}

function machine(id: string, target = id): MachineState {
  return { id, label: id, kind: 'ssh', target, status: 'ready', enabled: true, updated_at: 0 };
}

const initialAccess = useAccess.getState();

beforeEach(() => {
  setVisibility('visible', false);
  resetTasks();
  useDialog.setState({ current: undefined });
  useAccess.setState(initialAccess, true);
  useStore.setState({
    connected: true,
    machines: { m1: machine('m1'), m2: machine('m2') },
    toasts: [],
  });
});

afterEach(() => {
  setVisibility('visible', false);
  resetTasks();
  useDialog.setState({ current: undefined });
  useAccess.setState(initialAccess, true);
  useStore.setState({ toasts: [], connected: true, machines: {} });
  vi.restoreAllMocks();
});

describe('workOwner pure core', () => {
  it('enforces closed transitions without exposing an update() escape hatch and records ApiError codes', async () => {
    const owner = workOwner<string, string>();
    expect('update' in owner).toBe(false);
    expect('set' in owner).toBe(false);

    const events: WorkEvent<string, string, string>[] = [];
    const off = owner.onEvent((e) => events.push(e));
    const before = workResources();

    const first = deferred<string>();
    const p1 = owner.run('job-1', () => first.promise, { cancellable: true });
    expect(owner.isRunning('job-1')).toBe(true);
    expect(owner.get('job-1')).toMatchObject({ kind: 'running', cancellable: true });
    // Dismiss never touches a running entry.
    expect(owner.dismiss('job-1')).toBe(false);

    first.resolve('ok-value');
    const out1 = await p1;
    expect(out1).toMatchObject({ kind: 'done', value: 'ok-value' });
    expect(owner.get('job-1')).toEqual(out1);
    expect(owner.isRunning('job-1')).toBe(false);

    const p2 = owner.run('job-2', async () => {
      throw new ApiError('conflict', 'already exists', 409);
    });
    const out2 = await p2;
    expect(out2).toMatchObject({ kind: 'failed', code: 'conflict' });
    expect(owner.get('job-2')).toEqual(out2);

    expect(owner.dismiss('job-1')).toBe(true);
    expect(owner.get('job-1')).toBeUndefined();
    expect(owner.dismiss('job-1')).toBe(false);
    expect(owner.dismiss('job-2')).toBe(true);

    expect(events.map((e) => e.type)).toEqual(['started', 'settled', 'started', 'settled', 'removed', 'removed']);
    expect(workResources()).toMatchObject({
      running: before.running,
      retained: before.retained,
      started: before.started + 2,
      succeeded: before.succeeded + 1,
      failed: before.failed + 1,
      dismissed: before.dismissed + 2,
      lastSettledAgoMs: expect.any(Number),
    });
    off();
  });

  it('supports dedupe and replace modes and publishes replacements before abort listeners run', async () => {
    const owner = workOwner<string, string>();
    const before = workResources();
    const d1 = deferred<string>();
    const exec1 = vi.fn(({ signal }: { signal: AbortSignal }) => {
      signal.addEventListener('abort', () => {
        // Re-entrant dedupe sees the replacement already running.
        void owner.run('k', async () => 'should-be-deduped');
      });
      return d1.promise;
    });

    const p1 = owner.run('k', exec1);
    // Concurrent dedupe is ignored.
    const dup = await owner.run('k', async () => 'dup');
    expect(dup).toBeUndefined();
    expect(workResources().deduped).toBe(before.deduped + 1);

    // Replace aborts p1 and runs replacement.
    const d2 = deferred<string>();
    const p2 = owner.run('k', () => d2.promise, { mode: 'replace' });
    expect(await p1).toMatchObject({ kind: 'cancelled' });

    d1.resolve('stale');
    d2.resolve('fresh');
    expect(await p2).toMatchObject({ kind: 'done', value: 'fresh' });
    expect(owner.get('k')).toMatchObject({ kind: 'done', value: 'fresh' });

    // Clean up settled entry so retained returns to baseline.
    owner.dismiss('k');
    expect(workResources()).toMatchObject({
      running: before.running,
      draining: before.draining,
      retained: before.retained,
      replaced: before.replaced + 1,
      discarded: before.discarded + 1,
    });
  });

  it('never caches values or errors in store state when retain is none (Vault safety)', async () => {
    const owner = workOwner<string, string>();
    const before = workResources();
    const settledEvents: WorkEvent<string, string, string>[] = [];
    owner.onEvent((e) => {
      if (e.type === 'settled') settledEvents.push(e);
    });

    const secret = 'TOP_SECRET_API_KEY';
    const done = await owner.run('vault:reveal', async () => secret, { retain: 'none' });
    expect(done).toMatchObject({ kind: 'done', value: secret });
    expect(owner.get('vault:reveal')).toBeUndefined();
    expect(owner.getState()).toEqual({});
    expect(workResources().retained).toBe(before.retained);

    const failed = await owner.run(
      'vault:unlock',
      async () => {
        throw new Error('wrong passphrase');
      },
      { retain: 'none' },
    );
    expect(failed).toMatchObject({ kind: 'failed', error: 'wrong passphrase' });
    expect(owner.get('vault:unlock')).toBeUndefined();
    expect(owner.getState()).toEqual({});
    expect(workResources().retained).toBe(before.retained);
    expect(settledEvents).toHaveLength(2);

    // retain: 'done' keeps done but does not keep failed/cancelled.
    const d = deferred<string>();
    const cancelRun = owner.run('vault:cancel', () => d.promise, { retain: 'done' });
    expect(owner.cancel('vault:cancel')).toBe(true);
    expect(await cancelRun).toMatchObject({ kind: 'cancelled' });
    expect(owner.get('vault:cancel')).toBeUndefined();
    d.resolve('late');
  });

  it('evicts oldest settled entries beyond maxSettled while never evicting running entries', async () => {
    const owner = workOwner<string, string>({ maxSettled: 2 });
    const evicted: string[] = [];
    owner.onEvent((e) => {
      if (e.type === 'removed' && e.reason === 'evict') evicted.push(e.key);
    });

    const running = deferred<string>();
    const pRun = owner.run('live', () => running.promise);
    await owner.run('s1', async () => 'one');
    await owner.run('s2', async () => 'two');
    await owner.run('s3', async () => 'three');

    expect(evicted).toEqual(['s1']);
    expect(owner.get('live')).toMatchObject({ kind: 'running' });
    expect(owner.get('s1')).toBeUndefined();
    expect(owner.get('s2')).toMatchObject({ kind: 'done', value: 'two' });
    expect(owner.get('s3')).toMatchObject({ kind: 'done', value: 'three' });

    running.resolve('finished');
    await pRun;
    expect(evicted).toEqual(['s1', 's2']);
    expect(owner.get('s2')).toBeUndefined();
    expect(owner.get('s3')).toMatchObject({ kind: 'done', value: 'three' });
    expect(owner.get('live')).toMatchObject({ kind: 'done', value: 'finished' });
    owner.retire();
  });

  it('retires affected keys on plugin deactivation, access change, machine removal/replacement, and lost authority', async () => {
    const host = createPluginHost({ services: createServiceRegistry() });
    const owner = workOwner<string, string>({ machineOf: machineOfWorkKey });
    const onReset = vi.fn();
    host.register({
      id: 'work-probe',
      activate(ctx) {
        owner.bind(ctx.signal, onReset);
      },
    });
    await host.activate('work-probe');

    const k1 = workKey('m1', 'repo-a');
    const k2 = workKey('m2', 'repo-b');
    const d1 = deferred<string>();
    const d2 = deferred<string>();
    let sig1!: AbortSignal;
    let sig2!: AbortSignal;

    const p1 = owner.run(k1, ({ signal }) => {
      sig1 = signal;
      return d1.promise;
    });
    const p2 = owner.run(k2, ({ signal }) => {
      sig2 = signal;
      return d2.promise;
    });

    // Replacing machine m1's target retires ONLY m1, leaving m2 untouched.
    useStore.setState((s) => ({ machines: { ...s.machines, m1: machine('m1', 'replaced-target') } }));
    expect(sig1.aborted).toBe(true);
    expect(sig2.aborted).toBe(false);
    expect(await p1).toMatchObject({ kind: 'cancelled' });
    expect(owner.get(k1)).toBeUndefined();
    expect(owner.get(k2)).toMatchObject({ kind: 'running' });
    expect(onReset).not.toHaveBeenCalled();

    // Removing m2 retires m2.
    useStore.setState((s) => {
      const next = { ...s.machines };
      delete next.m2;
      return { machines: next };
    });
    expect(sig2.aborted).toBe(true);
    expect(await p2).toMatchObject({ kind: 'cancelled' });

    // Restore machines and test access change -> retires all and calls onReset.
    useStore.setState({ machines: { m1: machine('m1'), m2: machine('m2') } });
    const d3 = deferred<string>();
    const p3 = owner.run(k1, () => d3.promise);
    useAccess.setState({ user: 'another-user' });
    expect(await p3).toMatchObject({ kind: 'cancelled' });
    expect(onReset).toHaveBeenCalledTimes(1);

    // Custom authority loss during execution discards stale resolved value.
    let allowed = true;
    const d4 = deferred<string>();
    const p4 = owner.run(k1, () => d4.promise, { authority: () => allowed });
    allowed = false;
    d4.resolve('stale-after-authority-loss');
    expect(await p4).toMatchObject({ kind: 'cancelled' });
    expect(owner.get(k1)).toBeUndefined();
    // Refuses to start when authority is already false.
    expect(await owner.run(k1, async () => 'nope', { authority: () => false })).toBeUndefined();

    // Plugin deactivation retires work and blocks admission until reactivated.
    const d5 = deferred<string>();
    const p5 = owner.run(k1, () => d5.promise);
    host.deactivate('work-probe');
    expect(await p5).toMatchObject({ kind: 'cancelled' });
    expect(owner.enabled()).toBe(false);
    expect(onReset).toHaveBeenCalledTimes(2);
    expect(await owner.run(k1, async () => 'blocked')).toBeUndefined();

    await host.activate('work-probe');
    expect(owner.enabled()).toBe(true);
    expect(await owner.run(k1, async () => 'resumed')).toMatchObject({ kind: 'done', value: 'resumed' });
    host.unregister('work-probe');
    expect(owner.get(k1)).toBeUndefined();
    d1.resolve('x');
    d2.resolve('x');
    d3.resolve('x');
    d5.resolve('x');
  });

  it('createAuthorityScope provides isolated cancellation and machine/access retirement for custom domain stores', () => {
    const scope = createAuthorityScope<string>({ machineOf: machineOfWorkKey });
    const ac = new AbortController();
    const retired: Array<{ all: boolean; matchesM1: boolean; matchesM2: boolean }> = [];
    scope.bind(ac.signal, (match, all) => {
      retired.push({ all, matchesM1: match(workKey('m1', 'a')), matchesM2: match(workKey('m2', 'b')) });
    });

    const s1 = scope.acquire(workKey('m1', 'a'));
    const s2 = scope.acquire(workKey('m2', 'b'));
    const auth1 = scope.authoritySignal(workKey('m1', 'a'));
    const auth2 = scope.authoritySignal(workKey('m2', 'b'));

    useStore.setState({ machines: { m2: machine('m2') } });
    expect(s1.aborted).toBe(true);
    expect(auth1.aborted).toBe(true);
    expect(s2.aborted).toBe(false);
    expect(auth2.aborted).toBe(false);
    expect(retired).toEqual([{ all: false, matchesM1: true, matchesM2: false }]);

    ac.abort();
    expect(s2.aborted).toBe(true);
    expect(auth2.aborted).toBe(true);
    expect(scope.enabled()).toBe(false);
  });
});

describe('workView & workAdapters effective visibility (keepMounted, window hidden, unmount)', () => {
  const ui = withTestRoot();

  it('distinguishes keepMounted hidden panels from visible views for toastUnhandledErrors, bridgeTaskProgress, and reconciliation', async () => {
    const owner = workOwner<string, string>();
    const visibility = createWorkVisibility<string>();
    const offToast = toastUnhandledErrors(owner, visibility);
    const bridge = bridgeTaskProgress(owner, visibility, (key) => ({
      title: `Work ${key}`,
      unit: 'items',
      total: 10,
      done: 0,
    }));

    let renderCount = 0;
    let latestState: WorkState<string, string> | undefined;
    function PanelView({ id }: { id: string }) {
      renderCount++;
      const state = useWork(owner, id, { visibility });
      latestState = state;
      return createElement('div', { 'data-kind': state?.kind ?? 'idle' }, state?.kind === 'done' ? state.value : (state?.kind ?? 'idle'));
    }

    try {
      await ui.renderAsync(createElement(PanelShownContext.Provider, { value: true }, createElement(PanelView, { id: 'git:commit' })));
      expect(visibility.isVisible('git:commit')).toBe(true);

      // Start cancellable work while panel is visible -> task starts in foreground.
      const d1 = deferred<string>();
      let p1!: ReturnType<typeof owner.run>;
      act(() => {
        p1 = owner.run('git:commit', () => d1.promise, { cancellable: true });
      });
      expect(tasks()).toHaveLength(1);
      expect(tasks()[0]!.background).toBe(false);
      expect(tasks()[0]!.cancel).toBeDefined();

      bridge.progress('git:commit', { done: 4, detail: 'Staging' });
      expect(tasks()[0]!.done).toBe(4);
      expect(tasks()[0]!.detail).toBe('Staging');

      // Hide the keepMounted panel (component STAYS mounted, PanelShownContext flips false).
      await ui.renderAsync(createElement(PanelShownContext.Provider, { value: false }, createElement(PanelView, { id: 'git:commit' })));
      expect(visibility.isVisible('git:commit')).toBe(false);
      // Task immediately moves to background when keepMounted panel hides!
      expect(tasks()[0]!.background).toBe(true);

      // Failure while keepMounted panel is hidden MUST emit error toast and NOT cause store-driven re-renders while hidden.
      const rendersWhileHidden = renderCount;
      await act(async () => {
        d1.reject(new Error('merge conflict'));
        await p1;
      });
      expect(renderCount).toBe(rendersWhileHidden);
      expect(tasks()).toHaveLength(0);
      expect(useStore.getState().toasts).toHaveLength(1);
      expect(useStore.getState().toasts[0]).toMatchObject({ msg: 'merge conflict', kind: 'error' });

      // Returning the keepMounted panel to shown reconciles immediately to the failed state.
      await ui.renderAsync(createElement(PanelShownContext.Provider, { value: true }, createElement(PanelView, { id: 'git:commit' })));
      expect(visibility.isVisible('git:commit')).toBe(true);
      expect(latestState).toMatchObject({ kind: 'failed', error: 'merge conflict' });

      // Failure while effectively visible MUST NOT emit a redundant toast.
      useStore.setState({ toasts: [] });
      await act(async () => {
        await owner.run('git:commit', async () => {
          throw new Error('inline error');
        });
      });
      expect(useStore.getState().toasts).toHaveLength(0);

      // Window hidden (document.hidden = true) while panel is shown ALSO makes effective visibility false!
      const d2 = deferred<string>();
      let p2!: ReturnType<typeof owner.run>;
      act(() => {
        p2 = owner.run('git:commit', () => d2.promise, { cancellable: true });
      });
      expect(tasks()[0]!.background).toBe(false);
      act(() => setVisibility('hidden'));
      expect(visibility.isVisible('git:commit')).toBe(false);
      expect(tasks()[0]!.background).toBe(true);

      // Cancel from status bar task forwards directly to owner.cancel(key).
      await act(async () => {
        await tasks()[0]!.cancel!.run();
        expect(await p2).toMatchObject({ kind: 'cancelled' });
      });
      expect(tasks()).toHaveLength(0);
      d2.resolve('ignored');

      // Non-cancellable work exposes no cancel handle in bridgeTaskProgress and starts backgrounded when already hidden.
      const d3 = deferred<string>();
      let p3!: ReturnType<typeof owner.run>;
      act(() => {
        p3 = owner.run('git:push', () => d3.promise, { cancellable: false });
      });
      expect(tasks()).toHaveLength(1);
      expect(tasks()[0]!.background).toBe(true);
      expect(tasks()[0]!.cancel).toBeUndefined();
      await act(async () => {
        d3.resolve('pushed');
        await p3;
      });
      expect(tasks()).toHaveLength(0);
    } finally {
      bridge.dispose();
      offToast();
      act(() => {
        owner.retire();
      });
    }
  });

  it('ref-counts multiple visible pane views and respects explicit shown override', async () => {
    const owner = workOwner<string, string>();
    const visibility = createWorkVisibility<string>();

    function Pane({ shown }: { shown: boolean }) {
      useWork(owner, 'shared-key', { visibility, shown });
      return null;
    }

    await ui.renderAsync(
      createElement(
        PanelShownContext.Provider,
        { value: false },
        createElement(Pane, { shown: true }),
        createElement(Pane, { shown: true }),
      ),
    );
    expect(visibility.count('shared-key')).toBe(2);
    expect(visibility.isVisible('shared-key')).toBe(true);

    await ui.renderAsync(
      createElement(
        PanelShownContext.Provider,
        { value: false },
        createElement(Pane, { shown: true }),
        createElement(Pane, { shown: false }),
      ),
    );
    expect(visibility.count('shared-key')).toBe(1);
    expect(visibility.isVisible('shared-key')).toBe(true);

    await ui.renderAsync(
      createElement(
        PanelShownContext.Provider,
        { value: false },
        createElement(Pane, { shown: false }),
        createElement(Pane, { shown: false }),
      ),
    );
    expect(visibility.count('shared-key')).toBe(0);
    expect(visibility.isVisible('shared-key')).toBe(false);
  });

  it('confirmWork survives triggering component unmount and aborts on authority loss', async () => {
    const owner = workOwner<string, string>({ machineOf: machineOfWorkKey });
    const ac = new AbortController();
    owner.bind(ac.signal);
    const key = workKey('m1', 'delete');
    const exec = vi.fn(async () => 'deleted');

    let trigger!: () => Promise<unknown>;
    function TriggerView() {
      trigger = () =>
        confirmWork(
          owner,
          key,
          (signal) => confirmDialog({ title: 'Delete?', message: 'Proceed?', confirm: 'Delete', danger: true }, signal),
          exec,
        );
      return createElement('div', null, 'mounted');
    }

    await ui.renderAsync(createElement(TriggerView));
    const pendingConfirm = trigger();
    const req = useDialog.getState().current;
    expect(req?.kind).toBe('confirm');

    // Unmount the triggering component BEFORE the user confirms.
    ui.unmount();
    expect(useDialog.getState().current).toBe(req);

    // User clicks Confirm -> work still executes and completes!
    if (req?.kind === 'confirm') req.resolve(true);
    expect(await pendingConfirm).toMatchObject({ kind: 'done', value: 'deleted' });
    expect(exec).toHaveBeenCalledTimes(1);

    // Now test authority loss while confirmation dialog is open: removing machine m1 closes dialog and blocks exec.
    const exec2 = vi.fn(async () => 'should-not-run');
    const pendingConfirm2 = confirmWork(
      owner,
      key,
      (signal) => confirmDialog({ title: 'Again?', message: 'Proceed?', confirm: 'Go' }, signal),
      exec2,
    );
    expect(useDialog.getState().current?.kind).toBe('confirm');
    useStore.setState({ machines: { m2: machine('m2') } });
    expect(useDialog.getState().current).toBeUndefined();
    expect(await pendingConfirm2).toBeUndefined();
    expect(exec2).not.toHaveBeenCalled();

    // Test connection drop before confirm -> re-checked captureWrite rejects execution even if ask resolves true.
    useStore.setState({ connected: true, machines: { m1: machine('m1') } });
    const askGate = deferred<boolean>();
    const exec3 = vi.fn(async () => 'never');
    const pendingConfirm3 = confirmWork(owner, key, () => askGate.promise, exec3);
    useStore.setState({ connected: false });
    askGate.resolve(true);
    expect(await pendingConfirm3).toBeUndefined();
    expect(exec3).not.toHaveBeenCalled();

    ac.abort();
  });
});

describe('useAsyncAction onUnhandledError', () => {
  const ui = withTestRoot();

  it('calls onUnhandledError only when an in-flight action rejects after unmount', async () => {
    const onUnhandledError = vi.fn();
    let trigger!: () => Promise<void>;
    let gate = deferred<void>();

    function ActionProbe() {
      const [run, state] = useAsyncAction(
        () => gate.promise,
        (e) => (e instanceof Error ? e.message : String(e)),
        { onUnhandledError },
      );
      trigger = run;
      return createElement('span', null, state.busy ? 'busy' : (state.error ?? 'idle'));
    }

    await ui.renderAsync(createElement(ActionProbe));

    // Rejection while mounted sets inline error and does NOT invoke onUnhandledError.
    let p1!: Promise<void>;
    act(() => {
      p1 = trigger();
    });
    await act(async () => {
      gate.reject(new Error('inline failure'));
      await p1;
    });
    expect(ui.host.textContent).toBe('inline failure');
    expect(onUnhandledError).not.toHaveBeenCalled();

    // Rejection after unmount invokes onUnhandledError with formatted message.
    gate = deferred<void>();
    let p2!: Promise<void>;
    act(() => {
      p2 = trigger();
    });
    ui.unmount();
    gate.reject(new Error('unmounted failure'));
    await p2;
    expect(onUnhandledError).toHaveBeenCalledTimes(1);
    expect(onUnhandledError).toHaveBeenCalledWith('unmounted failure');
  });
});
