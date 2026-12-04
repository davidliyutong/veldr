// Small pieces the tabs of Settings › Remote Access share.
import type { ReactNode } from 'react';
import { AlertTriangle, Info } from 'lucide-react';
import { useSecondTick } from '../../lib/scheduler';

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
