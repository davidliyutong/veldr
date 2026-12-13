// Machine management actions: add, enable/disable, remove, rename, replace target, reorder, and terminal core control.

import * as L from '../workbench/layout';
import { terms } from '../state/terms';
import { useStore } from '../state/store';
import { unfollow } from '../state/followed';
import { backendText, type MachineState } from '../lib/machine';
import { t } from '../i18n';
import { codeText, failureCode, jsonBody, jsonInit, request } from '../lib/api';
import { confirmCheckDialog, confirmDialog } from '../dialog';
import { quotedNames, report } from './context';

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

/** Opens the authentication terminal once a machine just added turns
 * auth_required; stops watching once it connected or failed otherwise. */
function awaitLogin(m: string) {
  const decide = (): 'login' | 'done' | undefined => {
    // The machine may reach the store after the reply that added it.
    const st = useStore.getState().machines[m];
    if (st?.status === 'ready' || st?.status === 'error' || st?.status === 'disabled') return 'done';
    return st?.status === 'auth_required' ? 'login' : undefined;
  };
  let off = () => {};
  let timer: ReturnType<typeof setTimeout> | undefined;
  const settle = (d: 'login' | 'done' | undefined) => {
    if (!d) return false;
    off();
    clearTimeout(timer);
    if (d === 'login' && useStore.getState().sshLogin) useStore.getState().openAuth(m);
    return true;
  };
  if (settle(decide())) return;
  off = useStore.subscribe(() => void settle(decide()));
  timer = setTimeout(() => off(), LOGIN_WAIT_MS);
}

/** Adds an SSH machine as addMachine does, failing with an error that says
 * it whole and carries the hub's code (code), for a form that shows the
 * failure at its field (the Add Machine dialog). */
async function requestAddMachine(form: { target: string; label: string }): Promise<string> {
  const machine = form.label.trim() || form.target.trim();
  const res = await request('/api/machines', jsonInit('POST', { target: form.target.trim(), label: form.label.trim() }));
  if (!res.ok) {
    const body = await jsonBody(res.clone());
    const message = t('machine.addFailed', { machine, detail: await machineError(res) });
    throw Object.assign(new Error(message), { code: failureCode(res, body), params: { message } });
  }
  const st = (await res.json()) as { id: string };
  useStore.getState().toast(t('addMachine.addedToast', { machine }));
  awaitLogin(st.id);
  return st.id;
}

/** Enables or disables a machine (PUT /api/m/{id}/enabled); failures are reported. */
async function putEnabled(m: string, enabled: boolean) {
  try {
    const res = await request(`/api/m/${encodeURIComponent(m)}/enabled`, jsonInit('PUT', { enabled }));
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
  if (s.hcBusy[m]) return false;
  s.setHcBusy(m, true);
  try {
    const res = await request(`/api/m/${encodeURIComponent(m)}/hc/${action}`, { method: 'POST' });
    if (!res.ok) throw new Error(t('core.failed', { machine, error: backendText(failureCode(res, await jsonBody(res))) }));
    s.toast(t(action === 'stop' ? 'core.stopped' : action === 'restart' ? 'core.restarted' : 'core.started', { machine }));
    // A started core is followed again.
    if (action !== 'stop') terms.subscribe(m);
    return true;
  } catch (e) {
    report(e);
    return false;
  } finally {
    useStore.getState().setHcBusy(m, false);
  }
}

export interface MachineActionDeps {
  setMachineEnabled(m: string, enabled: boolean): Promise<void>;
  removeMachine(m: string): Promise<void>;
  moveMachines(ids: string[], slot: number): Promise<void>;
}

export function createMachineActions(self: MachineActionDeps) {
  return {
    /** Adds an SSH machine to the hub's machines (docs/features/02) and
     * reports whether it was added, a failure in a toast. It connects at
     * once; when it needs an interactive login (auth_required) the
     * authentication terminal opens. */
    async addMachine(form: { target: string; label: string }): Promise<boolean> {
      try {
        await requestAddMachine(form);
        return true;
      } catch (e) {
        report(e);
        return false;
      }
    },

    requestAddMachine,

    /** Enables or disables a machine (stored by the hub). Disabling a
     * connected machine asks first (and offers to stop its terminal service):
     * its agent disconnects, while its terminals keep running there.
     * Already-offline machines disable directly without asking. */
    async setMachineEnabled(m: string, enabled: boolean) {
      const st = useStore.getState().machines[m];
      const machine = st?.label ?? m;
      let stop = false;
      if (!enabled && st?.status === 'ready' && !st.code) {
        const res = await confirmCheckDialog({
          title: t('confirm.disableMachineTitle', { machine }),
          message: t('confirm.disableMachine'),
          confirm: t('menu.disableMachine'),
          danger: true,
          check: t('confirm.disableStopCore'),
          checked: false,
        });
        if (!res) return;
        stop = res.checked;
      }
      // Stopped before the session ends; a failed stop is reported and the
      // machine is disabled all the same.
      if (stop) await runCore(m, 'stop');
      await putEnabled(m, enabled);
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
      if (list.length <= 1) return list[0] && self.setMachineEnabled(list[0].id, enabled);
      let stop = false;
      if (!enabled && list.some((st) => st.status === 'ready')) {
        const res = await confirmCheckDialog({
          title: t('confirm.disableMachinesTitle', { n: list.length }),
          message: t('confirm.disableMachines', { machines: quotedNames(list.map((st) => st.label)) }),
          confirm: t('confirm.disable'),
          danger: true,
          check: t('confirm.disableStopCores'),
          checked: false,
        });
        if (!res) return;
        stop = res.checked;
      }
      await Promise.all(
        list.map(async (st) => {
          if (stop && st.status === 'ready') await runCore(st.id, 'stop');
          await putEnabled(st.id, enabled);
        }),
      );
    },

    /** Removes an SSH machine from the hub's machines after asking. A
     * connected one offers to stop its terminal service first: once it is
     * removed nothing in the app can end the terminals it left running. A
     * stop that fails keeps the machine, so that it can be tried again. */
    async removeMachine(m: string) {
      const st = useStore.getState().machines[m];
      const machine = st?.label ?? m;
      const ask = {
        title: t('confirm.removeMachineTitle', { machine }),
        message: t('confirm.removeMachine', { target: st?.target ?? machine }),
        confirm: t('confirm.remove'),
        danger: true,
      };
      if (st?.status === 'ready' && !st.code) {
        const res = await confirmCheckDialog({ ...ask, check: t('confirm.disableStopCore'), checked: false });
        if (!res) return;
        if (res.checked && !(await runCore(m, 'stop'))) return;
      } else if (!(await confirmDialog(ask))) return;
      try {
        const res = await request(`/api/m/${encodeURIComponent(m)}`, { method: 'DELETE' });
        if (!res.ok) throw new Error(t('machine.removeFailed', { machine, detail: await machineError(res) }));
        useStore.getState().toast(t('machine.removed', { machine }));
      } catch (e) {
        report(e);
      }
    },

    /** Removes several SSH machines after asking once, naming them. */
    async removeMachines(ids: string[]) {
      const s = useStore.getState();
      const list = ids.map((id) => s.machines[id]).filter((st) => st?.kind === 'ssh');
      if (list.length <= 1) return list[0] && self.removeMachine(list[0].id);
      const ask = {
        title: t('confirm.removeMachinesTitle', { n: list.length }),
        message: t('confirm.removeMachines', { machines: quotedNames(list.map((st) => st.label)) }),
        confirm: t('confirm.remove'),
        danger: true,
      };
      const connected = (st: MachineState) => st.status === 'ready' && !st.code;
      let stop = false;
      if (list.some(connected)) {
        const res = await confirmCheckDialog({ ...ask, check: t('confirm.disableStopCores'), checked: false });
        if (!res) return;
        stop = res.checked;
      } else if (!(await confirmDialog(ask))) return;
      let removed = 0;
      for (const st of list) {
        // One whose terminal service could not be stopped stays.
        if (stop && connected(st) && !(await runCore(st.id, 'stop'))) continue;
        try {
          const res = await request(`/api/m/${encodeURIComponent(st.id)}`, { method: 'DELETE' });
          if (!res.ok) throw new Error(t('machine.removeFailed', { machine: st.label, detail: await machineError(res) }));
          removed++;
        } catch (e) {
          report(e);
        }
      }
      if (removed) useStore.getState().toast(t('machine.removedMany', { n: removed }));
    },

    /** Stops following a machine ("Show Terminals" undone): its workspaces
     * leave the sidebar until it is shown again, its terminals run on. */
    hideTerminals(m: string) {
      unfollow(m);
      terms.forget(m);
    },

    /** Sends a terminal's program an interrupt, as Ctrl+C does. */
    async interruptTerminal(m: string, terminal: string) {
      await terms.call(m, 'terminal.interrupt', { terminal }).catch(report);
    },

    /** Ends terminals' programs now (no undo: the user held the item that
     * said so, or confirmed); their panes go with them. Those that could
     * not be ended are said. */
    async endTerminals(m: string, terminals: string[]) {
      const done = await Promise.all(terminals.map((a) => terms.kill(m, a)));
      const failed = done.filter((ok) => !ok).length;
      if (failed) useStore.getState().toast(t('terms.endFailedN', { n: failed }), undefined, undefined, 'error');
    },

    /** Renames an SSH machine. */
    async renameMachine(m: string, label: string) {
      const st = useStore.getState().machines[m];
      if (!label || !st || label === st.label) return;
      try {
        const res = await request(`/api/m/${encodeURIComponent(m)}/label`, jsonInit('PUT', { label }));
        if (!res.ok) throw new Error(t('machine.renameFailed', { machine: st.label, detail: await machineError(res) }));
      } catch (e) {
        report(e);
      }
    },

    /** Replaces an SSH machine's target atomically (new id, old id forgotten in
     * every feature including vault grants; keeps custom label and sidebar
     * position). Returns the new machine state, or undefined if cancelled/failed. */
    async replaceMachineTarget(m: string, target: string): Promise<MachineState | undefined> {
      const st = useStore.getState().machines[m];
      const next = target.trim();
      if (!st || st.kind !== 'ssh' || !next) return undefined;
      if (next === st.target) return st;
      const machine = st.label;
      if (
        !(await confirmDialog({
          title: t('confirm.replaceTargetTitle', { machine }),
          message: t('confirm.replaceTarget', { target: next }),
          confirm: t('confirm.replaceTargetConfirm'),
        }))
      )
        return undefined;
      try {
        const res = await request(`/api/m/${encodeURIComponent(m)}/target`, jsonInit('PUT', { target: next }));
        if (!res.ok) throw new Error(t('machine.replaceFailed', { machine, detail: await machineError(res) }));
        const created = (await res.json()) as MachineState;
        if (created.id !== m) {
          useStore.getState().replaceMachine(m, created);
          useStore.getState().toast(t('machine.targetUpdated', { machine: created.label }));
          awaitLogin(created.id);
        }
        return created;
      } catch (e) {
        report(e);
        return undefined;
      }
    },

    /** Moves a machine to a slot of the machines (0 before the first, the
     * machine count after the last): shown at once, stored by the hub
     * (PUT /api/machines/order), which sends every page the new list. */
    async moveMachine(m: string, slot: number) {
      return self.moveMachines([m], slot);
    },

    /** Moves machines, in their order, as one block to a slot of the
     * machines; stored as moveMachine does. */
    async moveMachines(ids: string[], slot: number) {
      const before = useStore.getState().order;
      const order = L.movedBlock(
        before,
        ids.map((id) => before.indexOf(id)),
        slot,
      );
      if (order.every((x, i) => x === before[i])) return;
      useStore.setState({ order });
      try {
        const res = await request('/api/machines/order', jsonInit('PUT', { order }));
        if (!res.ok) throw new Error(t('machine.orderFailed', { detail: await machineError(res) }));
      } catch (e) {
        if (useStore.getState().order === order) useStore.setState({ order: before });
        report(e);
      }
    },

    /** Starts, restarts or stops a machine's terminal core
     * (POST /api/m/{id}/hc/{action}); restarting and stopping ask first. One
     * action at a time per machine. */
    async terminalCore(m: string, action: 'start' | 'restart' | 'stop') {
      const s = useStore.getState();
      const machine = s.machines[m]?.label ?? m;
      if (s.hcBusy[m]) return;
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
      await runCore(m, action);
    },
  };
}
