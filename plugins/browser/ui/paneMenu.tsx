import { commandWindow } from '@workspace/ui/window';
// The browser pane's own items at the head of its header's "⋯" and its
// tab's menu (PaneViewDef.menu): reload, the address (copy it, open it in
// the system's browser), Developer Tools, the profile's site data, and for
// a Web App its settings. The header's "⋯" is the pane's one menu of the
// page (BrowserPane.tsx draws no "more" of its own). The page's own
// right-click menu is the desktop shell's (desktop/src/contextMenu.ts).
import { Copy, ExternalLink, Pencil, RotateCw, Terminal, Trash2, UsersRound } from 'lucide-react';
import type { MenuEntry } from '@workspace/ui/contextMenu';
import { host, hostCaps } from '@host/desktop';
import { t } from '@host/i18n';
import type { PluginView } from '@host/layout';
import { copyWithFeedback } from '@workspace/ui/toast';
import { frameKey, openDevTools, reloadPage, useFrames } from './frames';
import { WebAppsService } from '@host/contracts';
import { serviceRegistry } from '@host/services';

export function browserPaneMenu(m: string, view: PluginView): MenuEntry[] {
  const k = frameKey(m, view.id);
  const { pages, nav } = useFrames.getState();
  const page = pages[k];
  const catalog = serviceRegistry.get(WebAppsService);
  const app = typeof view.app === 'string' ? catalog?.app(view.app) : undefined;
  // The address as the user means it (http://localhost:3000/docs), and the
  // one loaded (through a forward), which the system's browser can reach.
  const shown = nav[k]?.url || page?.url || (typeof view.url === 'string' ? view.url : '') || app?.url || '';
  const loaded = page?.src ?? '';

  const profiles = hostCaps().webApps && catalog;
  const profileId = catalog?.profileId(view);
  const profileName = catalog?.profile(profileId)?.name ?? t('identity.defaultProfile');
  return [
    ...(page ? [{ label: t('browser.reload'), icon: <RotateCw />, run: () => reloadPage(k) }] : []),
    ...(shown ? [{ label: t('action.copyAddress'), icon: <Copy />, run: () => void copyWithFeedback(shown) }] : []),
    ...(loaded
      ? [
          {
            label: t('action.openOutside'),
            icon: <ExternalLink />,
            run: () => void commandWindow().open(loaded, '_blank', 'noopener,noreferrer'),
          },
        ]
      : []),
    ...(page ? [{ label: t('browser.devtools'), icon: <Terminal />, run: () => void openDevTools(k) }] : []),
    ...(profiles && page && host().profiles.canClearData
      ? [
          {
            label: t('identity.clearSiteData'),
            icon: <Trash2 />,
            run: () =>
              void profiles.clear(profileId ?? '', profileName).then((cleared) => {
                if (cleared) reloadPage(k);
              }),
          },
        ]
      : []),
    ...(profiles || app ? ['sep' as const] : []),
    ...(profiles
      ? [
          {
            label: t('browser.manageProfiles'),
            icon: <UsersRound />,
            run: () => profiles.manage(),
          },
        ]
      : []),
    ...(app
      ? [
          {
            label: t('browser.editApp'),
            icon: <Pencil />,
            run: () => catalog?.manage(app.id),
          },
        ]
      : []),
  ];
}
