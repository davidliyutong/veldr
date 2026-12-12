// Hints of gestures, which a phone has no hover to tell: a row held opens
// its actions; a finger on the terminal scrolls it, held selects text,
// two fingers zoom. Each shows until it is dismissed or its gesture is
// used, once on this phone (localStorage).

import { X } from 'lucide-react';
import type { ReactNode } from 'react';
import { create } from 'zustand';
import { IconButton } from '../../../web/src/ui/IconButton.tsx';
import { APP_SLUG } from '../brand.ts';
import { t } from '../i18n/index.ts';

export type HintId = 'rowHold' | 'terminal';

/** Where the hints seen are kept on this phone (localStorage). */
export const HINTS_KEY = `${APP_SLUG}.mobile.hintsSeen`;

function readSeen(): Partial<Record<HintId, true>> {
  try {
    const raw = typeof localStorage === 'undefined' ? null : localStorage.getItem(HINTS_KEY);
    const v: unknown = raw ? JSON.parse(raw) : {};
    return v && typeof v === 'object' ? (v as Partial<Record<HintId, true>>) : {};
  } catch {
    return {};
  }
}

const useSeen = create<Partial<Record<HintId, true>>>(() => readSeen());

/** The hint id is not shown again: its gesture was used, or it was
 * dismissed. */
export function hintSeen(id: HintId): void {
  if (useSeen.getState()[id]) return;
  useSeen.setState({ [id]: true });
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(HINTS_KEY, JSON.stringify(useSeen.getState()));
  } catch {
    // private window without storage: shown again next time
  }
}

/** Reads the hints seen again (tests). */
export function resetHints(): void {
  useSeen.setState(readSeen(), true);
}

export function GestureHint({
  id,
  className,
  children,
}: {
  readonly id: HintId;
  readonly className?: string;
  readonly children: ReactNode;
}) {
  const seen = useSeen((s) => !!s[id]);
  if (seen) return null;
  return (
    <div className={['m-hint', className].filter(Boolean).join(' ')} role="note" data-hint={id}>
      <span>{children}</span>
      <IconButton icon={<X aria-hidden />} label={t('hint.dismiss')} onPress={() => hintSeen(id)} />
    </div>
  );
}
