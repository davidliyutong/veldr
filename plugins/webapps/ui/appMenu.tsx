import { ColorDot } from '@workspace/ui/Badge';
import { commandWindow } from '@workspace/ui/window';
// The menu of a web app's row, the same in the sidebar's list and on the
// settings page: open it (with a profile of the user's choosing), outside
// the app, copy its address, edit it, remove it (with Undo).

import { Copy, ExternalLink, Pencil, Trash2 } from 'lucide-react';
import type { MenuEntry } from '@workspace/ui/contextMenu';
import { t } from '@host/i18n';
import { errorText } from '@host/http';
import { useStore } from '@host/windowState';
import { copyWithFeedback } from '@workspace/ui/toast';
import { openWebApp, removeWebApp, type WebApp, type WebProfile } from './webApps';

/** Removes an app (webApps.ts, with Undo), saying why it could not. */
export async function removeApp(app: WebApp) {
  try {
    await removeWebApp(app);
  } catch (e) {
    useStore.getState().toast(t('webapps.saveFailed', { error: errorText(e) }), undefined, undefined, 'error');
  }
}

/** The entries of app's menu; edit opens it for editing where the list is.
 * A stale snapshot cannot be edited. */
export function appMenuEntries(app: WebApp, profiles: readonly WebProfile[], o: { edit(): void; stale?: boolean }): MenuEntry[] {
  const profileItems: MenuEntry[] = [
    {
      label: t('identity.defaultProfile'),
      icon: <ColorDot />,
      run: () => void openWebApp(app, null),
    },
    ...profiles.map((p) => ({
      label: p.name,
      icon: <ColorDot color={p.color} />,
      run: () => void openWebApp(app, p.id),
    })),
  ];
  const out: MenuEntry[] = [
    { label: t('webapps.openApp'), run: () => void openWebApp(app) },
    { label: t('webapps.openWithProfile'), submenu: profileItems },
    {
      label: t('action.openOutside'),
      icon: <ExternalLink />,
      run: () => void commandWindow().open(app.url, '_blank', 'noopener,noreferrer'),
    },
    { label: t('action.copyAddress'), icon: <Copy />, run: () => void copyWithFeedback(app.url) },
  ];
  if (o.stale) return out;
  return [
    ...out,
    'sep',
    { label: t('webapps.edit'), icon: <Pencil />, run: o.edit },
    { label: t('webapps.remove'), icon: <Trash2 />, danger: true, run: () => void removeApp(app) },
  ];
}
