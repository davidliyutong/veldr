import { useCallback, useEffect, useRef, useState } from 'react';

export interface Resource<T> {
  /** The last value read; null before the first read ends. */
  data: T | null;
  loading: boolean;
  /** Why the last read failed; null when it did not. */
  error: unknown;
  /** Reads again. */
  reload(): Promise<void>;
  /** Replaces the value read (an answer that carries the new one). */
  set(next: T | ((prev: T | null) => T | null)): void;
}

/** What `read` gives, read when the page shows and again on reload; a read
 * that ends after a later one began is dropped. */
export function useResource<T>(read: () => Promise<T>): Resource<T> {
  const [data, setData] = useState<T | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<unknown>(null);
  const seq = useRef(0);
  const reload = useCallback(async () => {
    const mine = ++seq.current;
    setLoading(true);
    setError(null);
    try {
      const value = await read();
      if (mine === seq.current) setData(value);
    } catch (err) {
      if (mine === seq.current) setError(err);
    } finally {
      if (mine === seq.current) setLoading(false);
    }
  }, [read]);
  useEffect(() => {
    void reload();
  }, [reload]);
  return { data, loading, error, reload, set: setData as Resource<T>['set'] };
}
