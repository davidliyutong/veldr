// Small pieces the tabs of Settings › Remote Access share.
import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { useSettings, type SettingValue } from '@host/settings';
import type { RemoteSetting } from './remoteApi';
import { captureWrite } from '@host/writeContext';
import { AlertTriangle, Info } from 'lucide-react';
import { useSecondTick } from '@workspace/ui/scheduler';

/** A note: info is plain, a warning or an error has a bar of its color. */
export function Callout({ kind, children }: { kind: 'info' | 'warning' | 'error'; children: ReactNode }) {
  return (
    <div className={kind === 'info' ? 'callout' : `callout ${kind}`} role={kind === 'error' ? 'alert' : undefined}>
      {kind === 'info' ? <Info aria-hidden /> : <AlertTriangle aria-hidden />}
      <div>{children}</div>
    </div>
  );
}

/** A clock that ticks every second while on (shared visibility-aware timer). */
export function useNow(on: boolean): number {
  return useSecondTick(on);
}

/** A setting read together with a live Hub observation. The local default
 * may predate that observation, particularly while settings are loading. */
export function useRemoteValue<T extends SettingValue>(key: RemoteSetting, fallback: T, preferStatus = false) {
  const state = useSettings((s) => s.values[key]);
  const v = preferStatus && state?.source === 'default' ? undefined : state?.value;
  return { key, value: v !== undefined && typeof v === typeof fallback ? (v as T) : fallback, locked: state?.locked === true };
}

export type RemoteTarget = { signal: AbortSignal; current(): boolean };

/** Retire open confirmations and late answers when the target changes,
 * even if a later render returns to the same values. */
export function useRemoteTarget(...values: unknown[]): () => RemoteTarget {
  const owner = useRef<AbortSignal | undefined>(undefined);
  useLayoutEffect(() => {
    const controller = new AbortController();
    owner.current = controller.signal;
    return () => controller.abort();
  }, values);
  return () => {
    const signal = owner.current!;
    const current = captureWrite();
    return { signal, current: () => !signal.aborted && current() };
  };
}
