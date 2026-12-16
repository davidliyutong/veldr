// Hints of gestures, which a phone has no hover to tell: a row held opens
// its actions; a finger on the terminal scrolls it, held selects text,
// two fingers zoom. Each shows until it is dismissed or its gesture is
// used, once on this phone (localStorage).

import { localPreferences } from '@workspace/client-core/preferences';
import { X } from 'lucide-react';
import type { ReactNode } from 'react';
import { create } from 'zustand';
import { IconButton } from '@workspace/ui/IconButton';
import { APP_SLUG } from '../brand.ts';
import { t } from '../i18n/index.ts';

export type HintId = 'rowHold' | 'terminal';

/** Where the hints seen are kept on this phone (localStorage). */
export const HINTS_KEY = `${APP_SLUG}.mobile.hintsSeen`;

function readSeen(): Partial<Record<HintId, true>> {
  const value = localPreferences.read(HINTS_KEY, {});
  if (!value || typeof value !== 'object') return {};
  return {
    ...('rowHold' in value && value.rowHold === true ? { rowHold: true } : {}),
    ...('terminal' in value && value.terminal === true ? { terminal: true } : {}),
  };
}

const useSeen = create<Partial<Record<HintId, true>>>(() => readSeen());

/** The hint id is not shown again: its gesture was used, or it was
 * dismissed. */
export function hintSeen(id: HintId): void {
  if (useSeen.getState()[id]) return;
  useSeen.setState({ [id]: true });
  localPreferences.write(HINTS_KEY, useSeen.getState());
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
