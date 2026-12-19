import { useWindow } from '@workspace/ui/window';
import { useEffect, useState } from 'react';

/** How long an action runs before its spinner shows: one that answers
 * sooner (a local hub) shows none, one that takes longer (a machine reached
 * over ssh) says that it runs. Its control is disabled from the start. */
export const SPINNER_DELAY_MS = 200;

/** on, once it has lasted ms. */
export function useDelayed(on: boolean, ms = SPINNER_DELAY_MS): boolean {
  const window = useWindow();

  const [shown, setShown] = useState(false);
  useEffect(() => {
    if (!on) return setShown(false);
    const id = window.setTimeout(() => setShown(true), ms);
    return () => window.clearTimeout(id);
  }, [on, ms]);
  return on && shown;
}
