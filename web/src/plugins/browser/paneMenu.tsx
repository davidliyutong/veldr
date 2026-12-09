// The browser pane's own items at the head of its header's and its tab's
// menus (PaneViewDef.menu): reload, the address (copy it, open it in the
// system's browser), Developer Tools, and for a Web App its settings. The
// page's own right-click menu is the desktop shell's (desktop/src/contextMenu.ts).
import { Copy, ExternalLink, Pencil, RotateCw, Terminal } from 'lucide-react';
import type { MenuEntry } from '../../contextMenu';
import { t } from '../../i18n';
import { useStore } from '../../state/store';
import type { PluginView } from '../../term/layout';
import { copyWithFeedback } from '../../ui/toast';
import { frameKey, openDevTools, reloadPage, useFrames } from './frames';
import { isAppView, resolveApp, webAppRow, WEBAPPS_PAGE } from './webApps';

export function browserPaneMenu(m: string, view: PluginView): MenuEntry[] {
  const k = frameKey(m, view.id);
  const { pages, nav } = useFrames.getState();
  const page = pages[k];
  const app = isAppView(view) && typeof view.app === 'string' ? resolveApp(view.app) : undefined;
  // The address as the user means it (http://localhost:3000/docs), and the
  // one loaded (through a forward), which the system's browser can reach.
  const shown = nav[k]?.url || page?.url || (typeof view.url === 'string' ? view.url : '') || app?.url || '';
  const loaded = page?.src ?? '';
  return [
    ...(page ? [{ label: t('browser.reload'), icon: <RotateCw />, run: () => reloadPage(k) }] : []),
    ...(shown ? [{ label: t('browser.copyAddress'), icon: <Copy />, run: () => void copyWithFeedback(shown) }] : []),
    ...(loaded
      ? [{ label: t('browser.openOutside'), icon: <ExternalLink />, run: () => void window.open(loaded, '_blank', 'noopener,noreferrer') }]
      : []),
    ...(page ? [{ label: t('browser.devtools'), icon: <Terminal />, run: () => void openDevTools(k) }] : []),
    ...(app
      ? [
          'sep' as const,
          {
            label: t('browser.webApps.editApp'),
            icon: <Pencil />,
            run: () => useStore.getState().openSettings({ page: WEBAPPS_PAGE, row: webAppRow('app', app.id) }),
          },
        ]
      : []),
  ];
}
