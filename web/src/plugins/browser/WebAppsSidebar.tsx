// Collapsible Web Apps launcher rendered at the bottom of Sidebar.tsx via
// `PluginDef.sidebar`. Shown ONLY in desktop mode (`hostCaps().webApps`).
//
// - Clicking an App opens it with its default profile (or focuses an existing
//   tab matching the same App + same profile).
// - Context menu offers Open, "Open with profile…", Open in the system
//   browser, Copy Address, Edit (Settings at that app) and Remove (at once,
//   with Undo: only the launcher goes).
// - Apps are selected together as in every list (⌘/Ctrl- and Shift-click,
//   which open none) and removed together with one Undo; F2 or a double
//   click on the name renames in place.

import { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, Settings, Trash2 } from 'lucide-react';
import { InlineRename, renameClick, SelectionBar, useSelection } from '../../ui';
import { storage } from '../../brand';
import { openMenu } from '../../contextMenu';
import { hostCaps } from '../../host';
import { t } from '../../i18n';
import { useStore } from '../../state/store';
import {
  loadWebApps,
  openWebApp,
  removeWebApps,
  renameWebApp,
  resolveProfile,
  useWebApps,
  validateWebAppName,
  webAppRow,
  WEBAPPS_PAGE,
  type WebApp,
} from './webApps';
import { errorText } from '../../lib/api';
import { AppIcon } from './appIcons';
import { appMenuEntries } from './appMenu';
import './browser.css';

const COLLAPSED_KEY = 'webAppsSidebarCollapsed';

function readCollapsed(): boolean {
  try {
    return storage.get(COLLAPSED_KEY) === '1';
  } catch {
    return false;
  }
}

export function WebAppsSidebar() {
  const available = hostCaps().webApps;
  const apps = useWebApps((s) => s.apps);
  const profiles = useWebApps((s) => s.profiles);
  const loaded = useWebApps((s) => s.loaded);
  const [collapsed, setCollapsed] = useState(readCollapsed);
  const viewOnly = useStore((s) => s.viewOnly);
  const [renaming, setRenaming] = useState<string>();
  const ids = useMemo(() => apps.map((a) => a.id), [apps]);
  const appsOf = (picked: readonly string[]) => apps.filter((a) => picked.includes(a.id));
  const removeMany = (list: WebApp[]) =>
    void removeWebApps(list).catch((e: unknown) =>
      useStore.getState().toast(t('browser.webApps.saveFailed', { error: errorText(e) }), undefined, undefined, 'error'),
    );
  const sel = useSelection({
    ids,
    enabled: !viewOnly,
    onDelete: viewOnly ? undefined : (picked) => removeMany(appsOf(picked)),
    onRename: viewOnly ? undefined : (id) => setRenaming(id),
  });
  // How the rename field closed: Enter and Escape give the row the keyboard back.
  const closedBy = useRef<'key' | 'blur'>('blur');

  useEffect(() => {
    if (available && !loaded) void loadWebApps();
  }, [available, loaded]);

  if (!available) return null;

  const toggleCollapsed = () => {
    setCollapsed((prev) => {
      const next = !prev;
      try {
        storage.set(COLLAPSED_KEY, next ? '1' : '0');
      } catch {
        /* ignore storage failure */
      }
      return next;
    });
  };

  const openManage = () => useStore.getState().openSettings({ page: WEBAPPS_PAGE });

  const openAppContextMenu = (ev: React.MouseEvent, app: WebApp) => {
    // On one of several selected: the menu of them all.
    const picked = sel.targets(app.id);
    if (picked.length > 1 && !viewOnly)
      return openMenu(ev, [
        {
          label: t('browser.webApps.removeN', { n: picked.length }),
          icon: <Trash2 />,
          danger: true,
          run: () => removeMany(appsOf(picked)),
        },
      ]);
    openMenu(
      ev,
      appMenuEntries(app, profiles, {
        viewOnly,
        edit: () => useStore.getState().openSettings({ page: WEBAPPS_PAGE, row: webAppRow('app', app.id) }),
      }),
    );
  };

  return (
    <section className="webapps-sidebar" data-testid="webapps-sidebar" aria-label={t('browser.webApps.title')}>
      <div className="webapps-sidebar-head">
        <button
          type="button"
          className="webapps-sidebar-toggle"
          aria-expanded={!collapsed}
          data-testid="webapps-sidebar-toggle"
          onClick={toggleCollapsed}
        >
          <span className="caret">{collapsed ? <ChevronRight /> : <ChevronDown />}</span>
          <span className="section-title">{t('browser.webApps.title')}</span>
        </button>
        <button
          type="button"
          className="icon sm"
          title={t('browser.webApps.manage')}
          aria-label={t('browser.webApps.manage')}
          onClick={openManage}
        >
          <Settings />
        </button>
      </div>
      {!collapsed && (
        <div className="webapps-sidebar-list" {...sel.listProps}>
          {sel.count > 1 && !viewOnly && (
            <SelectionBar count={sel.count} onClear={sel.clear}>
              <button type="button" className="sm danger" onClick={() => removeMany(appsOf(sel.selected))}>
                <Trash2 />
                <span>{t('browser.webApps.removeN', { n: sel.count })}</span>
              </button>
            </SelectionBar>
          )}
          {apps.length === 0 ? (
            <button type="button" className="webapps-empty muted" onClick={openManage}>
              {t('browser.webApps.empty')}
            </button>
          ) : (
            apps.map((app) => {
              const profile = resolveProfile(app.profile, profiles);
              if (renaming === app.id)
                return (
                  <InlineRename
                    key={app.id}
                    value={app.name}
                    className="webapps-item-rename"
                    label={t('browser.webApps.appName')}
                    empty="cancel"
                    unchanged="cancel"
                    validate={(v) => (validateWebAppName(v) ? undefined : t('browser.webApps.invalidName'))}
                    commit={(v) => renameWebApp(app, validateWebAppName(v)!).catch((e: unknown) => Promise.reject(new Error(errorText(e))))}
                    onClose={(by) => (closedBy.current = by)}
                    onDone={() => {
                      setRenaming(undefined);
                      if (closedBy.current === 'key')
                        requestAnimationFrame(() =>
                          sel.listProps.ref.current?.querySelector<HTMLElement>(`[data-sel-id="${CSS.escape(app.id)}"]`)?.focus(),
                        );
                    }}
                  />
                );
              const { onPick, picked, ...rowSel } = sel.rowProps(app.id);
              return (
                <button
                  key={app.id}
                  type="button"
                  className={picked ? 'webapps-item picked' : 'webapps-item'}
                  aria-selected={picked || undefined}
                  {...rowSel}
                  data-testid={`webapp-launch-${app.id}`}
                  title={profile ? `${app.name} (${profile.name})` : app.name}
                  // With ⌘/Ctrl or Shift it selects; else it opens.
                  onClick={(e) => {
                    if (onPick(e)) return;
                    void openWebApp(app);
                  }}
                  onDoubleClick={(e) => {
                    if (viewOnly || !(e.target as HTMLElement).closest('.ellipsis') || !renameClick(e)) return;
                    setRenaming(app.id);
                  }}
                  onContextMenu={(e) => openAppContextMenu(e, app)}
                >
                  <span className="webapps-item-mark">
                    <AppIcon app={app} className="webapps-item-icon" />
                    {profile && (
                      <span className="browser-profile-dot webapps-item-profile" style={{ backgroundColor: profile.color }} aria-hidden />
                    )}
                  </span>
                  <span className="ellipsis">{app.name}</span>
                </button>
              );
            })
          )}
        </div>
      )}
    </section>
  );
}
