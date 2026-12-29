// @state dependency-work | Plugin resident lifetime and action key | plugin teardown or access change | retain latest action outcome until superseded or dismissed | retire active work and clear outcomes on teardown or access change | Hub dependency actions
// @state-input window-access | Identity changes retire active writes and pending confirmations
import { confirmDialog } from '@workspace/ui/dialogState';
import { ApiError, errorText } from '@host/http';
import { hasMessage, t, type MessageKey } from '@host/i18n';
import { shareResident, type ResidentInstaller } from '@host/resident';
import { bridgeTaskProgress, confirmWork, createWorkVisibility, toastUnhandledErrors, workOwner } from '@host/workOwner';
import {
  checkDepsUpdates,
  checkSdkUpdate,
  rollbackDepOverride,
  setDepOverride,
  updateSdk,
  type DepsCheckResponse,
  type DepsOverrideRequest,
  type ManagedDepDoctorItem,
  type ManagedDepId,
} from './api';

type DepsMessageKey = Extract<MessageKey, `deps.${string}`>;

function dt(key: DepsMessageKey, vars?: Record<string, string | number>): string {
  return t(key, vars);
}

export function depsErrorText(e: unknown): string {
  if (e instanceof ApiError) {
    const k = `deps.error.${e.code}` as DepsMessageKey;
    if (hasMessage(k)) return dt(k);
  }
  return errorText(e);
}

export type DepsWorkKey = 'check' | 'sdk-check' | 'sdk-update' | `override:${ManagedDepId}` | `rollback:${ManagedDepId}`;

export type DepsWorkValue =
  | { readonly kind: 'check'; readonly result: DepsCheckResponse }
  | { readonly kind: 'sdk-news'; readonly message: string }
  | { readonly kind: 'sdk-available'; readonly version: string }
  | { readonly kind: 'override'; readonly id: ManagedDepId }
  | { readonly kind: 'rollback'; readonly id: ManagedDepId };

export const overrideWorkKey = (id: ManagedDepId): DepsWorkKey => `override:${id}`;
export const rollbackWorkKey = (id: ManagedDepId): DepsWorkKey => `rollback:${id}`;

export const depsWork = workOwner<DepsWorkKey, DepsWorkValue, string>({
  formatError: depsErrorText,
});
export const depsVisibility = createWorkVisibility<DepsWorkKey>();

toastUnhandledErrors(depsWork, depsVisibility);
bridgeTaskProgress(depsWork, depsVisibility, (key) => {
  if (key === 'check')
    return {
      id: 'deps:check',
      title: dt('deps.channel.checking'),
      unit: 'items',
    };
  if (key === 'sdk-update') {
    return {
      id: 'deps:sdk-update',
      title: dt('deps.dep.claude-agent-sdk'),
      detail: dt('deps.sdk.updateNow'),
      unit: 'items',
    };
  }
  return undefined;
});

function bindLiveOwner(): AbortController {
  const ac = new AbortController();
  depsWork.bind(ac.signal);
  return ac;
}

bindLiveOwner();

export const installDepsWork: ResidentInstaller = shareResident((own) => {
  const ac = bindLiveOwner();
  own(() => ac.abort());
});

export function resetDepsWork(): void {
  depsWork.retire();
  bindLiveOwner();
}

if (import.meta.env?.MODE === 'test') globalThis.registerRendererReset?.('state', resetDepsWork);

export function dismissDepsErrors(): void {
  const state = depsWork.getState();
  for (const [key, entry] of Object.entries(state)) {
    if (entry?.kind === 'failed') depsWork.dismiss(key as DepsWorkKey);
  }
}

export function runCheckDepsUpdates() {
  dismissDepsErrors();
  return depsWork.run('check', async ({ signal }) => ({
    kind: 'check',
    result: await checkDepsUpdates(undefined, signal),
  }));
}

export async function runUpdateSdk(dep: ManagedDepDoctorItem, expectedRevision?: string) {
  if (depsWork.isRunning('sdk-check') || depsWork.isRunning('sdk-update')) return undefined;
  dismissDepsErrors();
  depsWork.dismiss('sdk-check');
  depsWork.dismiss('sdk-update');
  const checked = await depsWork.run('sdk-check', async ({ signal }) => {
    const version = await checkSdkUpdate(signal);
    if (version === null) {
      return {
        kind: 'sdk-news',
        message: dt('deps.sdk.upToDate', { version: dep.effectiveVersion }),
      };
    }
    return { kind: 'sdk-available', version };
  });
  if (!checked || checked.kind !== 'done' || checked.value.kind !== 'sdk-available') return checked;
  const { version } = checked.value;
  depsWork.dismiss('sdk-check');
  return confirmWork(
    depsWork,
    'sdk-update',
    (signal) =>
      confirmDialog(
        {
          title: dt('deps.sdk.updateTitle', { version }),
          message: dt('deps.sdk.updateConfirm', {
            version,
            tested: dep.compiledVersion,
          }),
          confirm: dt('deps.sdk.updateNow'),
        },
        signal,
      ),
    async ({ signal }): Promise<DepsWorkValue> => {
      await updateSdk(version, expectedRevision, signal);
      return { kind: 'sdk-news', message: dt('deps.sdk.updated', { version }) };
    },
  );
}

export function runSetDepOverride(dep: ManagedDepId, payload: DepsOverrideRequest) {
  return depsWork.run(overrideWorkKey(dep), async ({ signal }) => {
    await setDepOverride(payload, signal);
    return { kind: 'override', id: dep };
  });
}

export function runRollbackDepOverride(dep: ManagedDepDoctorItem, depName: string, expectedRevision?: string) {
  const pinned = dep.override;
  if (!pinned) return Promise.resolve(undefined);
  const key = rollbackWorkKey(dep.id);
  return confirmWork(
    depsWork,
    key,
    (signal) =>
      confirmDialog(
        {
          title: dt('deps.override.rollbackTitle', { dep: depName }),
          message: dt(pinned.update ? 'deps.sdk.rollbackConfirm' : 'deps.override.rollbackConfirm', {
            dep: depName,
            version: dep.effectiveVersion,
            by: pinned.pinnedBy,
            reason: pinned.reason ? ` (${pinned.reason})` : '',
          }),
          confirm: dt('deps.override.rollback'),
          danger: true,
        },
        signal,
      ),
    async ({ signal }): Promise<DepsWorkValue> => {
      await rollbackDepOverride(dep.id, { expectedRevision, signal });
      return { kind: 'rollback', id: dep.id };
    },
  );
}
