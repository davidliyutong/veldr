// Opt-in composable UI adapters for workOwner:
//   - toastUnhandledErrors: surfaces failures settled while no view is effectively visible
//   - bridgeTaskProgress: mirrors running work into @workspace/ui/tasks and moves it to background when hidden
//   - confirmWork: binds confirmation dialogs to write/owner authority (never component unmount)
import { moveTaskToBackground, registerTask, type TaskCancel, type TaskHandle, type TaskInit } from '@workspace/ui/tasks';
import { showToast } from '@workspace/ui/toast';
import {
  captureWorkAuthority,
  subscribeWorkAccess,
  subscribeWorkMachines,
  type WorkOwner,
  type WorkRunContext,
  type WorkRunOptions,
  type WorkSettledState,
  type WorkState,
} from './workOwner';
import type { WorkVisibility } from './workView';

export interface ToastUnhandledErrorsOptions<K extends string, E> {
  /** Formats a failed state's error into toast copy (defaults to String(error)). */
  readonly format?: (error: E, key: K, rawError?: unknown) => string;
  /** Optional predicate to suppress specific failures from toasting. */
  readonly filter?: (error: E, key: K, code?: string) => boolean;
  /** Optional toast sink override (defaults to @workspace/ui/toast showToast(msg, 'error')). */
  readonly notify?: (msg: string) => void;
}

/** Shows an error toast whenever a work item fails while no view for its key is effectively visible. */
export function toastUnhandledErrors<K extends string, T, E>(
  owner: WorkOwner<K, T, E>,
  visibility: WorkVisibility<K>,
  opts: ToastUnhandledErrorsOptions<K, E> = {},
): () => void {
  return owner.onEvent((event) => {
    if (event.type !== 'settled' || event.state.kind !== 'failed') return;
    if (visibility.isVisible(event.key)) return;
    if (opts.filter && !opts.filter(event.state.error, event.key, event.state.code)) return;
    const msg = opts.format ? opts.format(event.state.error, event.key, event.rawError) : String(event.state.error);
    if (!msg) return;
    if (opts.notify) opts.notify(msg);
    else showToast(msg, 'error');
  });
}

export type WorkTaskDescription = Omit<TaskInit, 'cancel'> & {
  /** Custom cancel descriptor. When omitted and the run is cancellable, forwards cancel to owner.cancel(key). Pass false to hide cancel. */
  readonly cancel?: Omit<TaskCancel, 'run'> | TaskCancel | false;
};

export type WorkTaskPatch = Partial<Pick<TaskInit, 'title' | 'detail' | 'done' | 'total' | 'speed'>>;

export interface WorkTaskBridge<K extends string> {
  /** Updates progress metadata of the currently running bridged task for key. */
  progress(key: K, patch: WorkTaskPatch): void;
  /** Detaches listeners and removes any bridged tasks owned by this adapter. */
  dispose(): void;
}

/** Bridges running WorkOwner entries into the window task bar (@workspace/ui/tasks).
 * Automatically moves running tasks to the background whenever effective visibility drops to 0. */
export function bridgeTaskProgress<K extends string, T, E>(
  owner: WorkOwner<K, T, E>,
  visibility: WorkVisibility<K>,
  describe: (key: K, state: Extract<WorkState<T, E>, { kind: 'running' }>) => WorkTaskDescription | undefined,
): WorkTaskBridge<K> {
  const handles = new Map<K, { readonly id: number; readonly handle: TaskHandle }>();

  const offEvent = owner.onEvent((event) => {
    if (event.type === 'started') {
      const prior = handles.get(event.key);
      if (prior) {
        handles.delete(event.key);
        prior.handle.remove();
      }
      const desc = describe(event.key, event.state);
      if (!desc) return;
      let cancel: TaskCancel | undefined;
      if (desc.cancel === false) {
        cancel = undefined;
      } else if (desc.cancel && 'run' in desc.cancel) {
        cancel = desc.cancel;
      } else if (event.state.cancellable) {
        cancel = { ...desc.cancel, run: () => void owner.cancel(event.key) };
      }
      const handle = registerTask({ ...desc, ...(cancel ? { cancel } : { cancel: undefined }) });
      handles.set(event.key, { id: event.state.id, handle });
      if (!visibility.isVisible(event.key)) moveTaskToBackground(handle.id);
      return;
    }

    if (event.type === 'settled') {
      const entry = handles.get(event.key);
      if (!entry || entry.id !== event.state.id) return;
      handles.delete(event.key);
      if (event.state.kind === 'done') entry.handle.done();
      else entry.handle.remove();
      return;
    }

    if (event.type === 'removed') {
      const entry = handles.get(event.key);
      if (!entry || entry.id !== event.id) return;
      handles.delete(event.key);
      entry.handle.remove();
    }
  });

  const offVisibility = visibility.onChange((key, visibleCount) => {
    if (visibleCount > 0) return;
    const entry = handles.get(key);
    if (entry) moveTaskToBackground(entry.handle.id);
  });

  return {
    progress(key, patch) {
      handles.get(key)?.handle.update(patch);
    },
    dispose() {
      offEvent();
      offVisibility();
      for (const { handle } of handles.values()) handle.remove();
      handles.clear();
    },
  };
}

/** Captures write authority, shows a confirmation dialog bound to owner/authority
 * lifetime (never component unmount), re-checks authority after confirmation,
 * and launches work under owner. */
export async function confirmWork<K extends string, T, E>(
  owner: WorkOwner<K, T, E>,
  key: K,
  ask: (signal: AbortSignal) => Promise<boolean>,
  exec: (ctx: WorkRunContext) => Promise<T>,
  opts: WorkRunOptions = {},
): Promise<WorkSettledState<T, E> | undefined> {
  if (!owner.enabled()) return undefined;
  const mode = opts.mode ?? 'dedupe';
  if (mode === 'dedupe' && owner.isRunning(key)) return undefined;

  const machine = owner.machineOf(key);
  const authority = opts.authority ?? captureWorkAuthority(machine);
  if (!authority()) return undefined;

  const ownerSignal = owner.authoritySignal(key);
  if (ownerSignal.aborted) return undefined;

  // Bind the confirmation prompt to authority/owner lifetime, never to the
  // triggering component's mount state, and clean up temporary watchers on exit.
  const controller = new AbortController();
  const abort = () => controller.abort();
  ownerSignal.addEventListener('abort', abort, { once: true });
  const offAccess = subscribeWorkAccess(abort);
  const offMachines =
    machine !== undefined
      ? subscribeWorkMachines((lost) => {
          if (lost(machine)) abort();
        })
      : undefined;

  let confirmed = false;
  try {
    confirmed = await ask(controller.signal);
  } catch (error) {
    if (controller.signal.aborted) return undefined;
    throw error;
  } finally {
    ownerSignal.removeEventListener('abort', abort);
    offAccess();
    offMachines?.();
  }

  if (!confirmed || controller.signal.aborted || !owner.enabled() || !authority()) return undefined;
  return owner.run(key, exec, { ...opts, authority });
}
