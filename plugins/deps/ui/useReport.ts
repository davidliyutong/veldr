// @state dependency-report | Panel and identity | dependency event or access change | load the current report | abort when the view or identity changes | Hub dependency diagnostics
// @state-input window-access | Identity changes retire active report reads
// Strictly read-only report loading: reads abort on view unmount or identity
// change, while user-initiated dependency actions live in ./work.ts.
import { useCallback, useLayoutEffect, useState } from 'react';
import { readOwner } from '@host/listReader';
import { useAccess } from '@host/access';
import { onDepsChanged } from './api';

export function useReport<T>(read: (signal: AbortSignal) => Promise<T>, source = '') {
  const access = useAccess();
  const [value, setValue] = useState<T>();
  const [error, setError] = useState<unknown>();
  const [pending, setPending] = useState(true);
  const [reader] = useState(() =>
    readOwner<void, T>(
      (_, signal) => read(signal),
      (result) => {
        setValue(() => result);
        setError(undefined);
        setPending(false);
      },
      (reason) => {
        setError(() => reason);
        setPending(false);
      },
    ),
  );
  const refresh = useCallback(
    (mode: 'replace' | 'refresh' = 'replace') => {
      if (!reader.enabled()) return;
      setPending(true);
      void reader.load('', undefined, mode).catch(() => {
        /* reported by the owner */
      });
    },
    [reader],
  );

  useLayoutEffect(() => {
    const owner = new AbortController();
    reader.bind(owner.signal, () => {});
    setValue(undefined);
    setError(undefined);
    setPending(true);
    const stop = useAccess.subscribe((next) => {
      if (next !== access) owner.abort();
    });
    const off = onDepsChanged(() => refresh('refresh'));
    return () => {
      off();
      stop();
      owner.abort();
    };
  }, [reader, refresh, access]);
  useLayoutEffect(() => refresh(), [refresh, access, source]);
  return { value, error, pending, refresh, access };
}
