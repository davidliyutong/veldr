// @state machines-work | Machine creation flight state | access change or reload | keep submitted machine additions completing after dialog close | toast unhandled failures and watch SSH login once settled | Hub machines configuration
// @state-input write-context | Window access changes retire active machine additions
// Machine management actions: add, enable/disable, remove, rename, replace target, reorder, and terminal core control.

import { closeDialog, currentDialog, openLogin, type MachineDialog } from './dialogState';
import { beginCore, coreBusy } from './coreActivity';
import { moveMachineOrder } from './order';
import { unfollow } from '@host/followed';
import { workingCopies } from '@host/documents';
import { terms } from '@host/terminals';
import { captureMachineWrite } from '@host/owned/machines';
import { useStore } from '@host/windowState';
import { createWorkVisibility, toastUnhandledErrors, workOwner } from '@host/workOwner';
import { isAttempting } from './connection';
import { backendText, type MachineState } from '@host/machine';
import { t } from '@host/i18n';
import { codeText, failureCode, jsonBody, jsonInit, request } from '@host/http';
import { confirmCheckDialog, confirmDialog } from '@workspace/ui/dialogState';
import { quotedNames, report } from '@host/actionContext';

export const machinesWork = workOwner<string, void, string>({
  formatError: (error) => (error instanceof Error ? error.message : String(error)),
  maxSettled: 0,
});
export const machinesVisibility = createWorkVisibility<string>();
export const addMachineWorkKey = (dialogId: number) => `machines:add:${dialogId}`;

const offMachinesToast = toastUnhandledErrors(machinesWork, machinesVisibility);
if (import.meta.hot) import.meta.hot.dispose(offMachinesToast);

function removalMessage(message: string, paths: string[]) {
  return paths.length ? message + '\n\n' + t('unsaved.replace', { names: paths.join('\n') }) : message;
}

/** Where the machine requests' failure codes have texts of their own
 * (machine.error.<code>), before the common ones. */
const MACHINE_ERRORS = 'machine.error';

/** The reason a machine request failed, from the hub's error code (with
 * the system's reason when the file could not be saved). */
async function machineError(res: Response): Promise<string> {
  const body = await jsonBody(res);
  const code = failureCode(res, body);
  if (code === 'save' && typeof body.detail === 'string' && body.detail) return t('machine.notSavedBecause', { detail: body.detail });
  return codeText(code, MACHINE_ERRORS);
}

/** How long a new machine is watched for a login it needs. */
const LOGIN_WAIT_MS = 2 * 60_000;

// A transient failure can still be waiting for the hub's next dial.
// Once observed, the machine cannot disappear and be replaced under us.
type LoginWatch = { kind: 'awaitingMachine' } | { kind: 'connecting' | 'retrying'; target?: string } | { kind: 'prompt' | 'finished' };

function watchConnection(previous: LoginWatch, machine: MachineState | undefined): LoginWatch {
  if (previous.kind === 'finished' || previous.kind === 'prompt') return previous;
  if (!machine) return previous.kind === 'awaitingMachine' ? previous : { kind: 'finished' };
  if (machine.kind !== 'ssh' || machine.code || ('target' in previous && machine.target !== previous.target)) return { kind: 'finished' };
  if (machine.status === 'auth_required') return { kind: 'prompt' };
  if (isAttempting(machine)) return { kind: machine.status === 'connecting' ? 'connecting' : 'retrying', target: machine.target };
  return { kind: 'finished' };
}

const loginWatches = new Map<string, () => void>();
if (import.meta.hot)
  import.meta.hot.dispose(() => {
    for (const stop of loginWatches.values()) stop();
  });

function awaitLogin(m: string, permitted: ReturnType<typeof captureMachineWrite>) {
  const idle = currentDialog();
  if (idle.kind !== 'closed') return;
  loginWatches.get(m)?.();
  let watch: LoginWatch = { kind: 'awaitingMachine' };
  const stop = () => {
    off();
    clearTimeout(timer);
    if (loginWatches.get(m) === stop) loginWatches.delete(m);
  };
  const update = () => {
    const state = useStore.getState();
    if (!permitted() || !state.sshLogin || currentDialog() !== idle) return stop();
    watch = watchConnection(watch, state.machines[m]);
    if (watch.kind === 'finished' || watch.kind === 'prompt') {
      stop();
      if (watch.kind === 'prompt') openLogin(m);
    }
  };
  const off = useStore.subscribe(update);
  const timer = setTimeout(stop, LOGIN_WAIT_MS);
  loginWatches.set(m, stop);
  update();
}

async function addMachine(form: { target: string; label: string }, owner: Extract<MachineDialog, { kind: 'add' }>) {
  const permitted = captureMachineWrite();
  const machine = form.label.trim() || form.target.trim();
  const settled = await machinesWork.run(
    addMachineWorkKey(owner.id),
    async ({ permitted: stillPermitted }) => {
      const res = await request('/api/machines', jsonInit('POST', { target: form.target.trim(), label: form.label.trim() }));
      if (!res.ok) {
        const body = await jsonBody(res.clone());
        const message = t('machine.addFailed', { machine, detail: await machineError(res) });
        throw Object.assign(new Error(message), { code: failureCode(res, body), params: { message } });
      }
      const st = (await res.json()) as { id: string };
      if (!stillPermitted()) return;
      if (currentDialog() === owner) closeDialog(owner);
      useStore.getState().toast(t('addMachine.addedToast', { machine }));
      awaitLogin(st.id, permitted);
    },
    { authority: permitted, retain: 'none' },
  );
  if (settled?.kind === 'failed') {
    throw Object.assign(new Error(settled.error), { code: settled.code, params: { message: settled.error } });
  }
}

/** Enables or disables a machine (PUT /api/m/{id}/enabled); failures are reported. */
async function putEnabled({ id: m, enabled: before }: MachineState, after: boolean) {
  try {
    const res = await request(`/api/m/${encodeURIComponent(m)}/enabled`, jsonInit('PUT', { before, after }));
    if (!res.ok) throw new Error(t('machine.enableFailed', { detail: await machineError(res) }));
  } catch (e) {
    report(e);
  }
}

/** Starts, restarts or stops a machine's terminal core
 * (POST /api/m/{id}/hc/{action}) without asking; one action at a time per
 * machine. Failures are reported. */
async function runCore(m: string, action: 'start' | 'restart' | 'stop'): Promise<boolean> {
  const s = useStore.getState();
  const machine = s.machines[m]?.label ?? m;
  const operation = beginCore(m);
  if (!operation) return false;
  const { current, release } = operation;
  try {
    const res = await request(`/api/m/${encodeURIComponent(m)}/hc/${action}`, { method: 'POST' });
    if (!res.ok) throw new Error(t('core.failed', { machine, error: backendText(failureCode(res, await jsonBody(res))) }));
    if (!current()) return false;
    s.toast(t(action === 'stop' ? 'core.stopped' : action === 'restart' ? 'core.restarted' : 'core.started', { machine }));
    // A started core is followed again.
    if (action !== 'stop') terms.subscribe(m);
    return true;
  } catch (e) {
    if (current()) report(e);
    return false;
  } finally {
    release();
  }
}

// A prompt describes a particular SSH target and connection state.
// Refreshes of unrelated telemetry do not invalidate it.
function sameMachine(st: MachineState | undefined, checkStatus = true) {
  if (!st) return false;
  const now = useStore.getState().machines[st.id];
  return (
    !!now &&
    now.kind === st.kind &&
    now.target === st.target &&
    now.label === st.label &&
    now.enabled === st.enabled &&
    (!checkStatus || (now.status === st.status && now.code === st.code))
  );
}

export const machineActions = {
  startRename(m: string) {
    const s = useStore.getState();
    const before = s.machines[m]?.label;
    if (before === undefined) return;
    const writable = captureMachineWrite(m, 'configured');
    if (!s.sidebarOpen) s.toggleSidebar();
    s.setRenaming({
      kind: 'machine',
      m,
      id: m,
      save(name) {
        if (name && writable() && useStore.getState().machines[m]?.label === before) void machineActions.renameMachine(m, before, name);
      },
    });
  },

  /** Stop following this machine without ending its programs. */
  hideTerminals(m: string) {
    unfollow(m);
    terms.forget(m);
  },

  addMachine,

  /** Enables or disables a machine (stored by the hub). Disabling a
   * connected machine asks first (and offers to stop its terminal service):
   * its agent disconnects, while its terminals keep running there.
   * Already-offline machines disable directly without asking. */
  async setMachineEnabled(m: string, enabled: boolean) {
    const permitted = captureMachineWrite(m, 'configured');
    const st = useStore.getState().machines[m];
    const machine = st?.label ?? m;
    let stop = false;
    if (!enabled && st?.status === 'ready' && !st.code) {
      const res = await confirmCheckDialog({
        title: t('machine.confirm.disableMachineTitle', { machine }),
        message: t('machine.confirm.disableMachine'),
        confirm: t('machine.menu.disableMachine'),
        danger: true,
        check: t('machine.confirm.disableStopCore'),
        checked: false,
      });
      if (!res) return;
      stop = res.checked;
    }
    // Stopped before the session ends; a failed stop is reported and the
    // machine is disabled all the same.
    if (!permitted() || !sameMachine(st)) return;
    if (stop) await runCore(m, 'stop');
    if (permitted() && sameMachine(st, false)) await putEnabled(st, enabled);
  },

  /** Enables or disables several machines; disabling asks once when any is
   * connected, naming them, and may stop the terminal services of those
   * connected. Already-offline machines disable directly without asking.
   * Machines already so, and those never connected (a code), are left. */
  async setMachinesEnabled(ids: string[], enabled: boolean) {
    const s = useStore.getState();
    const list = ids
      .map((id) => s.machines[id])
      .filter((st) => st && !st.code && (enabled ? st.status === 'disabled' : st.status !== 'disabled'));
    if (list.length <= 1) return list[0] && machineActions.setMachineEnabled(list[0].id, enabled);
    const targets = list.map((st) => ({ st, permitted: captureMachineWrite(st.id, 'configured') }));
    let stop = false;
    if (!enabled && list.some((st) => st.status === 'ready')) {
      const res = await confirmCheckDialog({
        title: t('machine.confirm.disableMachinesTitle', { n: list.length }),
        message: t('machine.confirm.disableMachines', { machines: quotedNames(list.map((st) => st.label)) }),
        confirm: t('confirm.disable'),
        danger: true,
        check: t('machine.confirm.disableStopCores'),
        checked: false,
      });
      if (!res) return;
      stop = res.checked;
    }
    await Promise.all(
      targets.map(async ({ st, permitted }) => {
        if (!permitted() || !sameMachine(st)) return;
        if (stop && st.status === 'ready') await runCore(st.id, 'stop');
        if (permitted() && sameMachine(st, false)) await putEnabled(st, enabled);
      }),
    );
  },

  /** Removes an SSH machine from the hub's machines after asking. A
   * connected one offers to stop its terminal service first: once it is
   * removed nothing in the app can end the terminals it left running. A
   * stop that fails keeps the machine, so that it can be tried again. */
  async removeMachine(m: string) {
    const permitted = captureMachineWrite(m, 'configured');
    const st = useStore.getState().machines[m];
    const machine = st?.label ?? m;
    const review = workingCopies.reviewRemoval([m]);
    const ask = {
      title: t('machine.confirm.removeMachineTitle', { machine }),
      message: removalMessage(t('machine.confirm.removeMachine', { target: st?.target ?? machine }), review.paths),
      confirm: t('confirm.remove'),
      danger: true,
    };
    if (st?.status === 'ready' && !st.code) {
      const res = await confirmCheckDialog({ ...ask, check: t('machine.confirm.disableStopCore'), checked: false });
      if (!res) return;
      if (!permitted() || !sameMachine(st)) return;
      if (res.checked && !(await runCore(m, 'stop'))) return;
    } else if (!(await confirmDialog(ask)) || !sameMachine(st)) return;
    if (!permitted() || !sameMachine(st, false)) return;
    try {
      const res = await request(`/api/m/${encodeURIComponent(m)}`, { method: 'DELETE' });
      if (!res.ok) throw new Error(t('machine.removeFailed', { machine, detail: await machineError(res) }));
      review.removed(m);
      useStore.getState().toast(t('machine.removed', { machine }));
    } catch (e) {
      report(e);
    }
  },

  /** Removes several SSH machines after asking once, naming them. */
  async removeMachines(ids: string[]) {
    const s = useStore.getState();
    const list = ids.map((id) => s.machines[id]).filter((st) => st?.kind === 'ssh');
    if (list.length <= 1) return list[0] && machineActions.removeMachine(list[0].id);
    const targets = list.map((st) => ({ st, permitted: captureMachineWrite(st.id, 'configured') }));
    const review = workingCopies.reviewRemoval(list.map((st) => st.id));
    const ask = {
      title: t('machine.confirm.removeMachinesTitle', { n: list.length }),
      message: removalMessage(t('machine.confirm.removeMachines', { machines: quotedNames(list.map((st) => st.label)) }), review.paths),
      confirm: t('confirm.remove'),
      danger: true,
    };
    const connected = (st: MachineState) => st.status === 'ready' && !st.code;
    let stop = false;
    if (list.some(connected)) {
      const res = await confirmCheckDialog({ ...ask, check: t('machine.confirm.disableStopCores'), checked: false });
      if (!res) return;
      stop = res.checked;
    } else if (!(await confirmDialog(ask))) return;
    let removed = 0;
    for (const { st, permitted } of targets) {
      // One whose terminal service could not be stopped stays.
      if (!permitted() || !sameMachine(st)) continue;
      if (stop && connected(st) && !(await runCore(st.id, 'stop'))) continue;
      if (!permitted() || !sameMachine(st, false)) continue;
      try {
        const res = await request(`/api/m/${encodeURIComponent(st.id)}`, { method: 'DELETE' });
        if (!res.ok) throw new Error(t('machine.removeFailed', { machine: st.label, detail: await machineError(res) }));
        review.removed(st.id);
        removed++;
      } catch (e) {
        report(e);
      }
    }
    if (removed) useStore.getState().toast(t('machine.removedMany', { n: removed }));
  },

  async renameMachine(m: string, before: string, after: string) {
    after = after.trim();
    if (!after || after === before) return;
    const state = useStore.getState();
    const failed = (detail: string) => t('machine.renameFailed', { machine: before, detail });
    if (state.machines[m]?.label !== before) {
      state.toast(failed(t('machine.error.conflict')), undefined, undefined, 'error');
      return;
    }
    try {
      const res = await request(`/api/m/${encodeURIComponent(m)}/label`, jsonInit('PUT', { before, after }));
      if (!res.ok) throw new Error(failed(await machineError(res)));
    } catch (e) {
      report(e);
    }
  },

  /** Replaces an SSH machine's target atomically (new id, old id forgotten in
   * every feature including vault grants; keeps custom label and sidebar
   * position). Returns the new machine state, or undefined if cancelled/failed. */
  async replaceMachineTarget(m: string, target: string): Promise<MachineState | undefined> {
    const permitted = captureMachineWrite();
    const original = captureMachineWrite(m, 'configured');
    const st = useStore.getState().machines[m];
    const next = target.trim();
    if (!st || st.kind !== 'ssh' || !next) return undefined;
    if (next === st.target) return st;
    const machine = st.label;
    if (
      !(await confirmDialog({
        title: t('machine.confirm.replaceTargetTitle', { machine }),
        message: t('machine.confirm.replaceTarget', { target: next }),
        confirm: t('machine.confirm.replaceTargetConfirm'),
      }))
    )
      return undefined;
    if (!original() || !sameMachine(st, false)) return;
    try {
      const res = await request(
        `/api/m/${encodeURIComponent(m)}/target`,
        jsonInit('PUT', { before: { target: st.target ?? '', enabled: st.enabled }, after: next }),
      );
      if (!res.ok) throw new Error(t('machine.replaceFailed', { machine, detail: await machineError(res) }));
      const created = (await res.json()) as MachineState;
      if (!permitted()) return;
      if (created.id === m) return original() ? created : undefined;
      // The machine stream can publish the replacement before HTTP
      // completes. Keep its newer status and never resurrect a removed id.
      const state = useStore.getState();
      const published = state.machines[created.id];
      if (published) {
        if (state.machines[m] || published.kind !== created.kind || published.target !== created.target) return;
      } else {
        if (!original() || !sameMachine(st, false)) return;
        state.replaceMachine(m, created);
      }
      const current = published ?? created;
      state.toast(t('machine.targetUpdated', { machine: current.label }));
      awaitLogin(current.id, permitted);
      return current;
    } catch (e) {
      if (permitted()) report(e);
      return undefined;
    }
  },

  /** Moves a machine to a slot of the machines (0 before the first, the
   * machine count after the last): shown at once, stored by the hub
   * (PUT /api/machines/order), which sends every page the new list. */
  async moveMachine(m: string, slot: number) {
    return machineActions.moveMachines([m], slot);
  },

  /** Moves machines, in their order, as one block to a slot of the
   * machines; stored as moveMachine does. */
  async moveMachines(ids: string[], slot: number) {
    try {
      await moveMachineOrder(ids, slot, async (order, before) => {
        const res = await request('/api/machines/order', jsonInit('PUT', { before, after: order }));
        if (!res.ok) throw new Error(t('machine.orderFailed', { detail: await machineError(res) }));
      });
    } catch (e) {
      report(e);
    }
  },

  /** Starts, restarts or stops a machine's terminal core
   * (POST /api/m/{id}/hc/{action}); restarting and stopping ask first. One
   * action at a time per machine. */
  async terminalCore(m: string, action: 'start' | 'restart' | 'stop') {
    const permitted = captureMachineWrite(m);
    const s = useStore.getState();
    const machine = s.machines[m]?.label ?? m;
    if (!permitted() || coreBusy(m)) return;
    if (
      action !== 'start' &&
      !(await confirmDialog({
        title: t(action === 'stop' ? 'core.stopTitle' : 'core.restartTitle', { machine }),
        message: t(action === 'stop' ? 'core.stopInfo' : 'core.restartInfo'),
        confirm: t(action === 'stop' ? 'core.stop' : 'core.restart'),
        danger: action === 'stop',
      }))
    )
      return;
    if (permitted() && sameMachine(s.machines[m])) await runCore(m, action);
  },
};
