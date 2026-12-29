import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { createStore, useStore } from 'zustand';

export type ActionState = {
  /** When it last finished well (ms), retained through retries and failures. */
  doneAt?: number;
} & ({ busy: true; error?: never } | { busy: false; error?: string });

export interface AsyncActionOptions {
  /** Called with the formatted error message when an in-flight action rejects
   * after the component has unmounted (preventing silent error loss). */
  onUnhandledError?: (msg: string) => void;
}

/** Runs an asynchronous view-local ephemeral action with busy/error state.
 * Suitable for idempotent view refreshes and local UI actions; do NOT use for
 * confirmed or cross-view writes (use `@host/workOwner` instead so work and
 * results outlive view unmounts). */
export function useAsyncAction<A extends unknown[]>(
  action: (...args: A) => Promise<unknown>,
  errorText: (e: unknown) => string,
  opts?: AsyncActionOptions,
): [(...args: A) => Promise<void>, ActionState] {
  // The handler and its control read the same state, even for two calls
  // before React's next render. A retained handler expires on unmount.
  const [store] = useState(() => createStore<ActionState>(() => ({ busy: false })));
  const onUnhandledRef = useRef(opts?.onUnhandledError);
  onUnhandledRef.current = opts?.onUnhandledError;
  const latest = useRef<{ action: typeof action; errorText: typeof errorText } | null>({ action, errorText });
  useLayoutEffect(() => {
    latest.current = { action, errorText };
    return () => {
      latest.current = null;
    };
  });
  const run = useCallback(
    async (...args: A) => {
      const current = latest.current;
      const { busy, doneAt } = store.getState();
      if (!current || busy) return;
      store.setState({ busy: true, doneAt }, true);
      try {
        await current.action(...args);
        store.setState({ busy: false, doneAt: Date.now() }, true);
      } catch (e) {
        const msg = current.errorText(e);
        store.setState({ busy: false, doneAt, error: msg }, true);
        if (!latest.current) onUnhandledRef.current?.(msg);
      }
    },
    [store],
  );
  return [run, useStore(store)];
}
