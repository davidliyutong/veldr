// Runs an action the user started and remembers how it went, so its
// control can say so: busy while it runs (and not started twice), then
// done (when) or failed (why).
import { useCallback, useEffect, useRef, useState } from 'react';

export interface ActionState {
  busy: boolean;
  /** When it last finished well (ms). */
  doneAt?: number;
  /** Why it last failed. */
  error?: string;
}

export function useAsyncAction<A extends unknown[]>(
  action: (...args: A) => Promise<unknown>,
  errorText: (e: unknown) => string,
): [(...args: A) => Promise<void>, ActionState] {
  const [state, setState] = useState<ActionState>({ busy: false });
  const busy = useRef(false);
  const mounted = useRef(true);
  useEffect(
    () => () => {
      mounted.current = false;
    },
    [],
  );
  const latest = useRef(action);
  latest.current = action;
  const run = useCallback(
    async (...args: A) => {
      if (busy.current) return;
      busy.current = true;
      setState((s) => ({ ...s, busy: true, error: undefined }));
      try {
        await latest.current(...args);
        if (mounted.current) setState({ busy: false, doneAt: Date.now() });
      } catch (e) {
        if (mounted.current) setState((s) => ({ ...s, busy: false, error: errorText(e) }));
      } finally {
        busy.current = false;
      }
    },
    [errorText],
  );
  return [run, state];
}
