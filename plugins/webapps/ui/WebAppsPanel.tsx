// The Web Apps panel, in the desktop app only (`hostCaps().webApps`): a
// section of the left sidebar under the machines, its one place
// (SidebarPanels.tsx), whose title folds it; docs/features/45.
//
// - Its header has "+" (a Web App's name and address, in place), Select and
//   "⋯" (usePanelHeader); its title's menu and the list's empty space's
//   offer the same.
// - The list is the kit's List: a click opens an App with its default
//   profile (or focuses a tab open on the same App and profile); ⌘/Ctrl- and
//   Shift-click (or the selection mode) select without opening, removed
//   together with one Undo; F2 or a double click on the name renames in
//   place; a row's menu offers Open, "Open with profile…", the system's
//   browser, Copy Address, Edit (Settings at that app) and Remove (at once,
//   with Undo: only the launcher goes).
// - A row says where the App is (host and port) and, with a dot, whether a
//   tab shows it now.

import { ColorDot, StatusDot } from '@workspace/ui/Badge';
import { useEffect, useRef, useState } from 'react';
import { Plus, Settings, Trash2 } from 'lucide-react';
import { List, useSelectionMode } from '@workspace/ui/Collection';
import type { MenuEntry } from '@workspace/ui/contextMenu';
import { InlineFormPopover } from '@workspace/ui/InlineForm';
import { InlineRename, renameClick } from '@workspace/ui/InlineRename';
import { usePanelHeader } from '@workspace/ui/PanelHeader';
import type { PopoverAnchor } from '@workspace/ui/Popover';
import { EmptyState } from '@workspace/ui/States';
import { Tooltip } from '@workspace/ui/Tooltip';
import { commandWindow } from '@workspace/ui/window';
import { hostCaps } from '@host/desktop';
import { t } from '@host/i18n';
import { useStore } from '@host/windowState';
import { useTerms } from '@host/terminals';
import * as L from '@host/layout';
import {
  loadWebApps,
  makeWebAppId,
  MAX_WEB_APPS,
  openWebApp,
  removeWebApps,
  renameWebApp,
  resolveProfile,
  saveWebApps,
  useWebApps,
  validateWebAppName,
  validateWebAppUrl,
  webAppRow,
  WEBAPPS_PAGE,
  WEBAPPS_PANEL,
  WEBAPPS_VERSION,
  withAppSaved,
  type WebApp,
} from './webApps';
import { errorText } from '@host/http';
import { AppIcon } from './appIcons';
import { appMenuEntries } from './appMenu';
import { BROWSER_PLUGIN, BROWSER_VIEW } from '@host/contracts';
import './webapps.css';

/** Where an App is, as its row says it: its host and port ("localhost:3000",
 * "grafana.lab"); its address as given when it cannot be read. */
export function appPlace(url: string): string {
  try {
    const u = new URL(url);
    return u.host || url;
  } catch {
    return url;
  }
}

type Layouts = ReturnType<typeof useTerms.getState>['layouts'];
let openAppsCache: { layouts?: Layouts; key: string } = { key: '' };

/** The Apps a tab shows now, on any machine (a row's dot). */
const openApps = (layouts: Layouts): string => {
  if (layouts !== openAppsCache.layouts) {
    const key = [
      ...new Set(
        Object.values(layouts).flatMap((layout) =>
          (layout?.workspaces ?? []).flatMap((ws) =>
            L.pluginViews(ws, BROWSER_PLUGIN, BROWSER_VIEW).flatMap((e) => (typeof e.view.app === 'string' ? [e.view.app] : [])),
          ),
        ),
      ),
    ]
      .sort()
      .join('\n');
    openAppsCache = { layouts, key };
  }
  return openAppsCache.key;
};

const failed = (e: unknown) => useStore.getState().toast(t('webapps.saveFailed', { error: errorText(e) }), undefined, undefined, 'error');

/** Where the form of a Web App to add opens: under what was pressed ("+",
 * or "⋯" its menu gave the keyboard back to), else under the list. */
function anchorAt(fallback: HTMLElement | null): PopoverAnchor {
  const active = commandWindow()?.document.activeElement;
  return { current: active && active !== commandWindow()?.document.body ? active : fallback };
}

export function WebAppsPanel() {
  const available = hostCaps().webApps;
  const apps = useWebApps((s) => s.apps);
  const profiles = useWebApps((s) => s.profiles);
  const loaded = useWebApps((s) => s.loaded);

  const [renaming, setRenaming] = useState<string>();
  // The form of a Web App to add, where it opens.
  const [adding, setAdding] = useState<PopoverAnchor>();
  const open = new Set(useTerms((s) => openApps(s.layouts)).split('\n'));
  const mode = useSelectionMode();
  const list = useRef<HTMLDivElement>(null);
  // How the rename field closed: Enter and Escape give the row the keyboard back.
  const closedBy = useRef<'key' | 'blur'>('blur');
  const removeMany = (picked: readonly WebApp[]) => void removeWebApps(picked).catch(failed);

  useEffect(() => {
    if (available && !loaded) void loadWebApps();
  }, [available, loaded]);

  const openManage = () => useStore.getState().openSettings({ page: WEBAPPS_PAGE });
  const full = apps.length >= MAX_WEB_APPS;
  const limit = full ? { text: t('webapps.limitReached', { max: MAX_WEB_APPS }) } : undefined;
  // Adding shows the list the App goes into: a folded section unfolds.
  const startAdd = () => {
    useStore.getState().setPanel(WEBAPPS_PANEL);
    setAdding(anchorAt(list.current));
  };

  /** The panel's menu (its "⋯", its title's, the list's empty space's). */
  function sectionMenu(): MenuEntry[] {
    return [
      ...[
        {
          label: t('webapps.addApp'),
          icon: <Plus />,
          ...(limit ? { disabled: true, disabledReason: limit } : {}),
          run: startAdd,
        },
      ],
      { label: t('webapps.manage'), icon: <Settings />, run: openManage },
    ];
  }

  /** Adds an App from its name and address (its profile, icon and the
   * rest are Settings'). */
  const addApp = async (v: Record<string, string>) => {
    const now = useWebApps.getState();
    const name = validateWebAppName(v.name ?? '')!;
    const url = validateWebAppUrl(v.url ?? '')!;
    const id = makeWebAppId(
      'app',
      name,
      now.apps.map((a) => a.id),
    );
    await saveWebApps({ version: WEBAPPS_VERSION, apps: withAppSaved(now.apps, { id, name, url }), profiles: now.profiles });
    setAdding(undefined);
  };

  usePanelHeader({
    onNew: available ? () => (adding ? setAdding(undefined) : startAdd()) : undefined,
    newLabel: t('webapps.addApp'),
    newDisabledReason: limit,
    selection: available && apps.length > 1 ? mode : undefined,
    menu: available ? sectionMenu : undefined,
  });

  // A layout's pane may name the panel in a window without Web Apps (a browser's).
  if (!available) return <EmptyState>{t('webapps.desktopOnly')}</EmptyState>;

  return (
    <div className="webapps-panel" data-testid="webapps-panel">
      <InlineFormPopover
        open={!!adding}
        anchor={adding ?? list}
        placement="end top"
        label={t('webapps.addApp')}
        submitLabel={t('webapps.addApp')}
        fields={[
          {
            name: 'name',
            label: t('webapps.appName'),
            placeholder: t('webapps.appNamePlaceholder'),
            required: true,
            validate: (v) => (validateWebAppName(v) ? undefined : t('webapps.invalidName')),
          },
          {
            name: 'url',
            label: t('webapps.appUrl'),
            placeholder: t('webapps.appUrlPlaceholder'),
            required: true,
            validate: (v) => (validateWebAppUrl(v) ? undefined : t('webapps.invalidUrl')),
          },
        ]}
        errorText={(e) => t('webapps.saveFailed', { error: errorText(e) })}
        onSubmit={addApp}
        onCancel={() => setAdding(undefined)}
      />
      <div ref={list} className="webapps-panel-list">
        <List<WebApp>
          label={t('webapps.title')}
          items={apps}
          getKey={(a) => a.id}
          textValue={(a) => a.name}
          refOf={(a) => ({ kind: 'webApp', m: '', id: a.id })}
          multiple
          selectionMode={mode}
          onAction={(_, app) => void openWebApp(app)}
          onRename={(id) => setRenaming(id)}
          onDelete={(targets) => removeMany(targets.items)}
          rowMenu={(targets) =>
            targets.items.length > 1
              ? [
                  {
                    label: t('webapps.removeN', { n: targets.items.length }),
                    icon: <Trash2 />,
                    danger: true,
                    run: () => removeMany(targets.items),
                  },
                ]
              : appMenuEntries(targets.items[0], profiles, {
                  edit: () => useStore.getState().openSettings({ page: WEBAPPS_PAGE, row: webAppRow('app', targets.items[0].id) }),
                })
          }
          blankMenu={sectionMenu}
          batchActions={(targets) => (
            <button type="button" className="sm danger" onClick={() => removeMany(targets.items)}>
              <Trash2 aria-hidden />
              <span>{t('webapps.removeN', { n: targets.items.length })}</span>
            </button>
          )}
          empty={<EmptyState action={{ label: t('webapps.addApp'), onPress: startAdd }}>{t('webapps.empty')}</EmptyState>}
          renderRow={(app) => {
            const profile = resolveProfile(app.profile, profiles);
            if (renaming === app.id)
              return (
                <InlineRename
                  value={app.name}
                  className="webapps-item-rename"
                  label={t('webapps.appName')}
                  empty="cancel"
                  unchanged="cancel"
                  validate={(v) => (validateWebAppName(v) ? undefined : t('webapps.invalidName'))}
                  commit={(v) => renameWebApp(app, validateWebAppName(v)!).catch((e: unknown) => Promise.reject(new Error(errorText(e))))}
                  onClose={(by) => (closedBy.current = by)}
                  onDone={() => {
                    setRenaming(undefined);
                    if (closedBy.current === 'key')
                      requestAnimationFrame(() =>
                        list.current?.querySelector<HTMLElement>(`[data-sel-id="${CSS.escape(app.id)}"]`)?.focus(),
                      );
                  }}
                />
              );
            const place = appPlace(app.url);
            const shown = open.has(app.id);
            return (
              <Tooltip content={profile ? `${app.name} (${profile.name}) · ${app.url}` : `${app.name} · ${app.url}`} placement="right">
                <span
                  className="webapps-item"
                  data-testid={`webapp-launch-${app.id}`}
                  onDoubleClick={(e) => {
                    if (!(e.target as HTMLElement).closest('.webapps-item-name') || !renameClick(e)) return;
                    setRenaming(app.id);
                  }}
                >
                  <span className="webapps-item-mark">
                    <AppIcon app={app} className="webapps-item-icon" />
                    {profile && <ColorDot className="webapps-item-profile" color={profile.color} />}
                  </span>
                  <span className="webapps-item-name ellipsis">{app.name}</span>
                  <span className="webapps-item-place muted ellipsis">{place}</span>
                  {shown ? <StatusDot status="running" title={t('webapps.isOpen')} /> : <span className="webapps-item-dot" aria-hidden />}
                </span>
              </Tooltip>
            );
          }}
        />
      </div>
    </div>
  );
}
