// Small pieces the tabs of Settings › Remote Access share.
import { useEffect, useState, type ReactNode } from 'react';
import { AlertTriangle, Info } from 'lucide-react';

/** A note: info is plain, a warning or an error has a bar of its color. */
export function Callout({ kind, children }: { kind: 'info' | 'warning' | 'error'; children: ReactNode }) {
  return (
    <div className={kind === 'info' ? 'callout' : `callout ${kind}`} role={kind === 'error' ? 'alert' : undefined}>
      {kind === 'info' ? <Info aria-hidden /> : <AlertTriangle aria-hidden />}
      <div>{children}</div>
    </div>
  );
}

/** A clock that ticks every second while on. */
export function useNow(on: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!on) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [on]);
  return now;
}
