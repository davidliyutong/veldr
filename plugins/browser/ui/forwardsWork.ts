// @state browser-forwards-work | Port forward mutations per machine and port | plugin deactivation, access change or machine loss | serialize per-row mutations across panel unmounts | retire on deactivation and toast failures when panel is hidden or unmounted | Browser port forward mutations
// @state-input plugin-activation | Deactivating browser plugin retires pending port mutations
// @state-input window-access | Identity changes invalidate pending port mutations
// @state-input machine-list | Removing or replacing a machine retires only its pending port work
import { confirmDialog } from '@workspace/ui/dialogState';
import { apiErrorText } from '@host/http';
import { hasMessage, t, type MessageKey } from '@host/i18n';
import { useStore } from '@host/windowState';
import { captureMachine, captureWrite } from '@host/writeContext';
import { confirmWork, createWorkVisibility, machineOfWorkKey, toastUnhandledErrors, workKey, workOwner } from '@host/workOwner';
import { undoToast } from '@workspace/ui';
import {
  browserApi,
  BrowserError,
  errorText,
  isRemote,
  loadForwards,
  noteForward,
  requestForward,
  type Forward,
  type ForwardChangeInput,
} from './api';
import { transitionForward, unloadForward } from './frames';
import { noteFailure, noteScan, noteScanError, noteStopped, rowId, usePorts, type PortRow } from './ports';

/** A local port the user may name: the system's are below. */
export const LOCAL_MIN = 1024;

class ForwardWorkError extends Error {
  readonly raw: unknown;
  readonly code?: string;
  constructor(message: string, raw: unknown) {
    super(message);
    this.raw = raw;
    if (raw instanceof BrowserError) this.code = raw.code;
  }
}

export const forwardWorkKey = (m: string, port: number) => workKey(m, port);

export const forwardsWork = workOwner<string, Forward | void, string>({
  machineOf: machineOfWorkKey,
  formatError: (error) => (error instanceof ForwardWorkError ? error.message : errorText(error)),
});

export const forwardsVisibility = createWorkVisibility<string>();

toastUnhandledErrors(forwardsWork, forwardsVisibility);

const rescanTimers = new Set<ReturnType<typeof setTimeout>>();

function clearRescanTimers() {
  for (const id of rescanTimers) clearTimeout(id);
  rescanTimers.clear();
}

export function bindForwardsWork(signal: AbortSignal): void {
  forwardsWork.bind(signal, clearRescanTimers);
}

/** Clears timers and retires pending/retained port work (tests). */
export function resetForwardsWork(): void {
  clearRescanTimers();
  forwardsWork.retire();
}

function labelOf(m: string): string {
  return useStore.getState().machines[m]?.label ?? m;
}

/** Why the listening ports could not be read. */
export function scanErrorText(e: unknown, machine: string): string {
  if (e instanceof BrowserError && e.code === 'offline') return t('browser.error.offline', { machine });
  return t('browser.portsFailed');
}

/** Why the program could not be ended. */
export function stopProcessErrorText(e: unknown, machine: string): string {
  if (e instanceof BrowserError) {
    const key = `browser.forwardsPanel.stopProcessError.${e.code}`;
    if (hasMessage(key)) return t(key as MessageKey, { machine });
    return apiErrorText(e);
  }
  return errorText(e, machine);
}

/** Reads a machine's listening ports; why not, when it fails (the ports
 * read before stay). Local machines are never actively probed. */
export async function scanListening(m: string, signal?: AbortSignal): Promise<string | undefined> {
  try {
    const ports = await browserApi.listening(m, signal, isRemote(m));
    if (!signal?.aborted) noteScan(m, ports, Date.now());
    return undefined;
  } catch (e) {
    if (signal?.aborted) return undefined;
    const text = scanErrorText(e, labelOf(m));
    noteScanError(m, text);
    return text;
  }
}

/** Retry of a kept forward that was not made again, or enabling a disabled
 * one: as the hub keeps it, so on the local port it had and no other. */
export async function runRestoreForward(row: PortRow): Promise<Forward | undefined> {
  const key = forwardWorkKey(row.m, row.port);
  const outcome = await forwardsWork.run(
    key,
    async () => {
      try {
        const f = await browserApi.set(row.m, row.port, {});
        requestForward(row.m, row.port);
        noteForward(f);
        return f;
      } catch (e) {
        await loadForwards();
        throw new ForwardWorkError(errorText(e, labelOf(row.m), row.port), e);
      }
    },
    { authority: captureWrite(), retain: row.disabled ? 'settled' : 'none' },
  );
  return outcome?.kind === 'done' ? (outcome.value ?? undefined) : undefined;
}

/** Forwards the row's port: as it was before it was stopped here, else kept
 * until stopped. A failure stays in the row (and toasts if panel is hidden). */
export async function runForwardPort(row: PortRow, mode?: 'auto'): Promise<Forward | undefined> {
  if (row.saved || row.disabled) return runRestoreForward(row);
  const key = forwardWorkKey(row.m, row.port);
  const outcome = await forwardsWork.run(
    key,
    async () => {
      const had = usePorts.getState().stopped[row.id];
      const first: ForwardChangeInput = {
        mode: mode ?? had?.mode ?? 'manual',
        ...(had?.label ? { label: had.label } : {}),
        ...(had && had.local !== row.port && had.local >= LOCAL_MIN ? { local: had.local } : {}),
      };
      noteFailure(row.id, undefined);
      try {
        let f: Forward;
        try {
          f = await browserApi.set(row.m, row.port, first);
        } catch (e) {
          // The port it had here was taken meanwhile: another one.
          if (first.local === undefined || !(e instanceof BrowserError) || e.code !== 'port_in_use') throw e;
          f = await browserApi.set(row.m, row.port, { mode: first.mode, ...(first.label ? { label: first.label } : {}) });
        }
        requestForward(row.m, row.port);
        noteForward(f);
        noteStopped(row.id, undefined);
        return f;
      } catch (e) {
        const text = errorText(e, labelOf(row.m), row.port);
        noteFailure(row.id, { code: e instanceof BrowserError ? e.code : 'failed', text });
        throw new ForwardWorkError(text, e);
      }
    },
    { authority: captureWrite(), retain: 'none' },
  );
  return outcome?.kind === 'done' ? (outcome.value ?? undefined) : undefined;
}

/** Forgets kept forwards that are not made. */
export async function runRemoveForwards(rows: readonly PortRow[]): Promise<void> {
  const targets = rows.filter((r) => !forwardsWork.isRunning(forwardWorkKey(r.m, r.port)));
  if (!targets.length) return;
  const authority = captureWrite();
  await Promise.all(
    targets.map((r) =>
      forwardsWork.run(
        forwardWorkKey(r.m, r.port),
        async () => {
          await browserApi.stop(r.m, r.port).catch(() => undefined);
        },
        { authority, retain: 'none' },
      ),
    ),
  );
  await loadForwards();
}

/** Stops forwards, asking nothing: what each had is kept for Forward, and
 * those whose rows go away come back with Undo. */
export async function runStopForwards(rows: readonly PortRow[], machineId: string | undefined): Promise<boolean> {
  const targets = rows.filter((r) => !!r.forward && !forwardsWork.isRunning(forwardWorkKey(r.m, r.port)));
  if (!targets.length) return false;
  const authority = captureWrite();
  const stoppedItems = targets.map((r) => ({ row: r, forward: r.forward! }));
  const disappears = stoppedItems.some(({ row }) => !row.listening || row.m !== machineId);
  await Promise.all(
    targets.map((r) =>
      forwardsWork.run(
        forwardWorkKey(r.m, r.port),
        async () => {
          const f = r.forward!;
          noteStopped(r.id, { local: f.local, label: f.label, mode: f.mode });
          transitionForward(f.m, f.port, 'stopped');
          try {
            await browserApi.stop(f.m, f.port);
          } catch {
            /* already gone */
          } finally {
            unloadForward(f.m, f.port);
          }
        },
        { authority, retain: 'none' },
      ),
    ),
  );
  await loadForwards();
  if (disappears) {
    const msg =
      stoppedItems.length === 1
        ? t('browser.forwardsPanel.stoppedOne', { port: stoppedItems[0]!.forward.port })
        : t('browser.forwardsPanel.stoppedN', { n: stoppedItems.length });
    undoToast(msg, async () => {
      await Promise.all(
        stoppedItems.map(async ({ row, forward: f }) => {
          const restored = await browserApi.set(f.m, f.port, {
            mode: f.mode,
            ...(f.label ? { label: f.label } : {}),
            ...(f.local !== f.port && f.local >= LOCAL_MIN ? { local: f.local } : {}),
          });
          requestForward(f.m, f.port);
          noteForward(restored);
          noteStopped(row.id, undefined);
        }),
      );
      await loadForwards();
    });
  }
  return true;
}

/** Disables kept forwards, asking nothing: each ends and stays listed,
 * disabled, until enabled. */
export async function runDisableForwards(rows: readonly PortRow[]): Promise<boolean> {
  const targets = rows.filter((r) => !forwardsWork.isRunning(forwardWorkKey(r.m, r.port)));
  if (!targets.length) return false;
  const authority = captureWrite();
  await Promise.all(
    targets.map((r) =>
      forwardsWork.run(
        forwardWorkKey(r.m, r.port),
        async () => {
          transitionForward(r.m, r.port, 'stopped');
          try {
            await browserApi.disable(r.m, r.port);
          } catch (e) {
            throw new ForwardWorkError(errorText(e, labelOf(r.m), r.port), e);
          } finally {
            unloadForward(r.m, r.port);
          }
        },
        { authority, retain: 'settled' },
      ),
    ),
  );
  await loadForwards();
  return true;
}

export async function runChangeForward(row: PortRow, input: ForwardChangeInput): Promise<void> {
  const key = forwardWorkKey(row.m, row.port);
  await forwardsWork.run(
    key,
    async () => {
      try {
        noteForward(await browserApi.set(row.m, row.port, input));
      } catch (e) {
        throw new ForwardWorkError(errorText(e, labelOf(row.m), row.port), e);
      }
    },
    { authority: captureWrite(), retain: 'settled' },
  );
}

/** Saves a renamed label; returns raw error for InlineRename when visible,
 * while unmounted failures surface via toastUnhandledErrors. */
export async function runRenameForward(row: PortRow, label: string): Promise<{ ok: boolean; error?: string }> {
  const key = forwardWorkKey(row.m, row.port);
  const outcome = await forwardsWork.run(
    key,
    async () => {
      try {
        noteForward(await browserApi.set(row.m, row.port, { label }));
      } catch (e) {
        throw new ForwardWorkError(errorText(e, labelOf(row.m), row.port), e);
      }
    },
    { authority: captureWrite(), retain: 'none' },
  );
  if (outcome?.kind === 'failed') return { ok: false, error: outcome.error };
  return { ok: outcome?.kind === 'done' };
}

/** Ends the program on the machine: asked first, bound to write authority
 * rather than panel mount state so hiding the panel never drops confirmation
 * or swallows errors. */
export async function runStopProcess(row: PortRow): Promise<void> {
  const p = row.listening;
  if (!p?.pid) return;
  const key = forwardWorkKey(row.m, row.port);
  const args = { process: p.process ?? String(p.pid), pid: p.pid, port: row.port, machine: labelOf(row.m) };
  await confirmWork(
    forwardsWork,
    key,
    (signal) =>
      confirmDialog(
        {
          title: t('browser.forwardsPanel.stopProcessTitle', args),
          message: t(row.forward ? 'browser.forwardsPanel.stopProcessMessageForward' : 'browser.forwardsPanel.stopProcessMessage', args),
          confirm: t('browser.forwardsPanel.stopProcess'),
          danger: true,
        },
        signal,
      ),
    async ({ signal }) => {
      try {
        await browserApi.stopProcess(row.m, row.port, p.pid!);
      } catch (e) {
        throw new ForwardWorkError(stopProcessErrorText(e, labelOf(row.m)), e);
      }
      await scanListening(row.m, signal);
      // A program takes a moment to end: look once more while authority holds.
      const followSignal = forwardsWork.authoritySignal(key);
      if (followSignal.aborted) return;
      const id = setTimeout(() => {
        rescanTimers.delete(id);
        if (!followSignal.aborted) void scanListening(row.m, followSignal);
      }, 1500);
      rescanTimers.add(id);
    },
    { authority: captureMachine(row.m), retain: 'settled' },
  );
}

/** Creates a new manual forward; returns the raw error for mounted InlineForm
 * field mapping while unmounted failures surface via toastUnhandledErrors. */
export async function runAddForward(
  m: string,
  port: number,
  opts: { local?: number; label?: string },
): Promise<{ status: 'done' | 'failed' | 'ignored'; rawError?: unknown }> {
  const key = forwardWorkKey(m, port);
  let rawError: unknown;
  const outcome = await forwardsWork.run(
    key,
    async () => {
      try {
        const f = await browserApi.set(m, port, {
          mode: 'manual',
          ...(opts.local !== undefined ? { local: opts.local } : {}),
          ...(opts.label ? { label: opts.label } : {}),
        });
        requestForward(m, port);
        noteForward(f);
        noteFailure(rowId(m, port), undefined);
        noteStopped(rowId(m, port), undefined);
        return f;
      } catch (e) {
        rawError = e;
        throw new ForwardWorkError(errorText(e, labelOf(m), opts.local ?? port), e);
      }
    },
    { authority: captureWrite(), retain: 'none' },
  );
  if (!outcome) return { status: 'ignored' };
  if (outcome.kind === 'failed') return { status: 'failed', rawError };
  return { status: outcome.kind === 'done' ? 'done' : 'ignored' };
}

/** Updates a forward's local port and/or label in place; returns the raw error
 * for mounted InlineForm field mapping while unmounted failures surface via toast. */
export async function runEditForward(
  row: PortRow,
  input: ForwardChangeInput,
  localPortForError: number,
): Promise<{ status: 'done' | 'failed' | 'ignored'; rawError?: unknown }> {
  const key = forwardWorkKey(row.m, row.port);
  let rawError: unknown;
  const outcome = await forwardsWork.run(
    key,
    async () => {
      try {
        noteForward(await browserApi.set(row.m, row.port, input));
        noteFailure(row.id, undefined);
        noteStopped(row.id, undefined);
      } catch (e) {
        rawError = e;
        throw new ForwardWorkError(errorText(e, labelOf(row.m), localPortForError), e);
      }
    },
    { authority: captureWrite(), retain: 'none' },
  );
  if (!outcome) return { status: 'ignored' };
  if (outcome.kind === 'failed') return { status: 'failed', rawError };
  return { status: outcome.kind === 'done' ? 'done' : 'ignored' };
}
