// @state ssh-settings-list | Settings row and connection | machine or session change | read the current list | abort reads and prompts when leaving | Hub SSH metadata
// @state-input write-context | Only the connection that opened a confirmation can act on it
import { useLayoutEffect, useState } from 'react';
import { confirmDialog } from '@workspace/ui/dialogState';
import { captureWrite } from '@host/writeContext';
import { useStore } from '@host/windowState';
import { errorText } from '@host/http';
import { observeConnection } from './connection';

type ListState<T> = { kind: 'loading' } | { kind: 'failed'; error: string } | { kind: 'ready' | 'removing'; data: T; signal: AbortSignal };

function isAbortError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'name' in error && (error as { name?: unknown }).name === 'AbortError';
}

// The list and any confirmation opened from it share one lifetime.
// Once a DELETE has been submitted, leaving Settings aborts only the
// follow-up read refresh — never the write's success or failure toast.
export function useSshList<T>(read: (signal: AbortSignal) => Promise<T>, machine?: string) {
  const [state, set] = useState<ListState<T>>({ kind: 'loading' });
  useLayoutEffect(() => {
    let active: AbortController | undefined;
    const load = () => {
      active?.abort();
      active = new AbortController();
      const { signal } = active;
      set({ kind: 'loading' });
      if (machine !== undefined && !captureWrite(machine, 'configured')()) return;
      void read(signal).then(
        (data) => !signal.aborted && set({ kind: 'ready', data, signal }),
        (e) => !signal.aborted && set({ kind: 'failed', error: errorText(e) }),
      );
    };
    const stop = observeConnection(machine, load);
    load();
    return () => {
      stop();
      active?.abort();
    };
  }, [machine, read]);

  async function remove(
    prompt: Parameters<typeof confirmDialog>[0],
    update: (data: T, signal: AbortSignal) => Promise<T>,
    notice?: string,
  ) {
    if (state.kind !== 'ready') return;
    const { signal, data } = state;
    const current = captureWrite(machine, 'configured');
    if (!current() || signal.aborted) return;
    const confirmed = await confirmDialog({ ...prompt, danger: true }, signal);
    if (!confirmed || signal.aborted || !current()) return;
    set({ kind: 'removing', data, signal });
    try {
      const next = await update(data, signal);
      if (!signal.aborted) set({ kind: 'ready', data: next, signal });
      if (notice && current()) useStore.getState().toast(notice);
    } catch (e) {
      if (!signal.aborted) set(state);
      // Only a post-write read refresh aborted on unmount is suppressed; a
      // submitted DELETE failure still surfaces as a global error toast.
      if (signal.aborted && isAbortError(e)) return;
      if (current()) useStore.getState().toast(errorText(e), undefined, undefined, 'error');
    }
  }
  return { state, remove };
}
