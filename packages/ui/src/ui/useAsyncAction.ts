import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { createStore, useStore } from 'zustand';

export type ActionState = {
  /** When it last finished well (ms), retained through retries and failures. */
  doneAt?: number;
} & ({ busy: true; error?: never } | { busy: false; error?: string });

export function useAsyncAction<A extends unknown[]>(
  action: (...args: A) => Promise<unknown>,
  errorText: (e: unknown) => string,
): [(...args: A) => Promise<void>, ActionState] {
  // The handler and its control read the same state, even for two calls
  // before React's next render. A retained handler expires on unmount.
  const [store] = useState(() => createStore<ActionState>(() => ({ busy: false })));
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
        store.setState({ busy: false, doneAt, error: current.errorText(e) }, true);
      }
    },
    [store],
  );
  return [run, useStore(store)];
}
