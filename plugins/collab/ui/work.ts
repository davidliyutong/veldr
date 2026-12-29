// @state collaboration-work | Window collaboration mutations and queued config publication | plugin deactivation, hub change or window access change | repeat the action from the Collaboration panel | retire active and retained work entries | Collaboration panel and hub API
// @state-input collaboration-snapshot | Queued config publication reacts to collaboration snapshot working tree and publication state
// @state-input plugin-activation | Deactivating collaboration retires active work and stops queued publication
// @state-input write-context | Window access changes invalidate confirmations and pending writes
import { createWorkVisibility, toastUnhandledErrors, useWork, workOwner, type WorkRunContext } from '@host/workOwner';
import { collabErrorText, saveManagedConfig, useCollab } from './api';
import { repositoryKey } from './configPublication';

export const COLLAB_WORK_WORKSPACES = 'workspaces';
export const COLLAB_WORK_AGENTS = 'agents';
export const COLLAB_WORK_CONFIG = 'config';
export const collabMessageWorkKey = (scope: string | undefined, id: string) => JSON.stringify(['message', scope ?? '', id]);

export const collabWork = workOwner<string, void, string>({ formatError: collabErrorText });
export const collabVisibility = createWorkVisibility<string>();

const offToast = toastUnhandledErrors(collabWork, collabVisibility);
const offHubChange = useCollab.subscribe((next, prev) => {
  if (prev.hubId && next.hubId !== prev.hubId) {
    collabWork.retire();
    return;
  }
  if (prev.configRepository && repositoryKey(prev.hubId, prev.configRepository) !== repositoryKey(next.hubId, next.configRepository)) {
    collabWork.retire((key) => key === COLLAB_WORK_CONFIG);
  }
});

if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    offToast();
    offHubChange();
  });
}

export function bindCollabWork(signal: AbortSignal): () => void {
  collabWork.bind(signal);
  return () => collabWork.retire();
}

/** Runs queued automatic managed-config publications for the lifetime of the
 * collaboration plugin so hiding or unmounting the panel never stalls a queued
 * save or trailing resave. */
export function followConfigPublication(signal: AbortSignal): () => void {
  const pump = () => {
    if (signal.aborted) return;
    const { configWorking, configPublication } = useCollab.getState();
    if (configWorking === null || configPublication.kind !== 'queued') return;
    if (collabWork.isRunning(COLLAB_WORK_CONFIG)) return;
    void collabWork.run(COLLAB_WORK_CONFIG, async () => {
      await saveManagedConfig({ kind: 'automatic' });
    });
  };
  const offCollab = useCollab.subscribe((next, prev) => {
    if (next.configWorking !== prev.configWorking || next.configPublication !== prev.configPublication) pump();
  });
  const offWork = collabWork.onEvent((event) => {
    if (event.key === COLLAB_WORK_CONFIG && event.type === 'settled') pump();
  });
  pump();
  return () => {
    offCollab();
    offWork();
  };
}

export function useCollabWork(key: string) {
  const state = useWork(collabWork, key, { visibility: collabVisibility });
  return {
    busy: state?.kind === 'running',
    error: state?.kind === 'failed' ? state.error : undefined,
    run: (exec: (ctx: WorkRunContext) => Promise<unknown>) =>
      collabWork.run(key, async (ctx) => {
        await exec(ctx);
      }),
  };
}
