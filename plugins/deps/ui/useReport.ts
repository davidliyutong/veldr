// @state dependency-report | Panel and identity | dependency event or access change | load the current report | abort when the view or identity changes | Hub dependency diagnostics
// @state-input window-access | Identity changes retire both reads and pending decisions
// Reads may be replaced by a refresh. A mutation only ends with its
// owning view or identity, even if the Hub broadcasts before replying.
import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { readOwner } from '@host/listReader';
import { useAccess } from '@host/access';
import { onDepsChanged } from './api';

export function useReport<T>(read: (signal: AbortSignal) => Promise<T>, source = '') {
  const access = useAccess();
  const lifetime = useRef<AbortSignal | undefined>(undefined);
  const activeRef = useRef<() => boolean>(() => false);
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
    lifetime.current = owner.signal;
    activeRef.current = reader.capture();
    setValue(undefined);
    setError(undefined);
    setPending(true);
    // Stop reads and mutations synchronously, before React commits the
    // new identity. An old confirmation cannot acquire the new signal.
    const stop = useAccess.subscribe((next) => {
      if (next !== access) owner.abort();
    });
    const off = onDepsChanged(() => refresh('refresh'));
    return () => {
      off();
      stop();
      lifetime.current = undefined;
      activeRef.current = () => false;
      owner.abort();
    };
  }, [reader, refresh, access]);
  useLayoutEffect(() => refresh(), [refresh, access, source]);
  const signal = () => (activeRef.current() && access === useAccess.getState() ? lifetime.current : undefined);
  return { value, error, pending, refresh, signal, access };
}
