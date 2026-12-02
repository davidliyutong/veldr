// The menu of text selected in a chat's transcript: Copy and the actions on
// a selection (selectionActions.ts: the AI assistant's Explain and
// Translate), their result placed by the selection. Without a selection in
// the transcript (or with one in a field of a card) the browser's menu
// shows as before.

import type { MouseEvent } from 'react';
import { Copy } from 'lucide-react';
import { openMenu } from '../contextMenu';
import { t } from '../i18n';
import { rangeAnchor, selectionMenuItems, selectionWithin } from '../selectionActions';

/** The transcript's onContextMenu (on its scroller, `.conv-scroll`). */
export function transcriptContextMenu(e: MouseEvent<HTMLElement>): void {
  if ((e.target as Element | null)?.closest?.('textarea, input')) return;
  const sel = selectionWithin(e.currentTarget);
  if (!sel) return;
  const { text, range } = sel;
  openMenu(e, [
    { label: t('surface.copy'), icon: <Copy />, run: () => void navigator.clipboard?.writeText(text).catch(() => {}) },
    'sep',
    ...selectionMenuItems(text, { surface: 'chat', anchor: rangeAnchor(range) }),
  ]);
}
