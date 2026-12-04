// The browser plugin's page in Settings (PluginSettingsDef.layout):
// consolidates general Browser settings and desktop Web Apps & Profiles into
// one page with segmented tabs when `hostCaps().webApps` is available.
// Deep links `openSettings({ page: 'webApps' | 'webapps' })` or
// `openSettings({ page: 'browser', row: 'webApps' })` open directly on the
// Web Apps & Profiles tab.

import { useEffect, useRef, useState } from 'react';
import { hostCaps } from '../../host';
import { t } from '../../i18n';
import { useStore, type SettingsView } from '../../state/store';
import type { PluginSettingsLayoutProps } from '../api';
import { WEBAPPS_PAGE } from './webApps';
import { WebAppsSettings } from './WebAppsSettings';
import './browser.css';

type BrowserTab = 'general' | 'webApps';

function wantsWebApps(view: SettingsView | undefined): boolean {
  return view?.page === WEBAPPS_PAGE || view?.page === 'webapps' || view?.row === WEBAPPS_PAGE || view?.row === 'webapps';
}

export function BrowserSettingsPage({ defs, rows, lead, footer, machine, visit, viewOnly }: PluginSettingsLayoutProps) {
  const view = useStore((s) => s.settingsTab?.view);
  const webAppsAvailable = !machine && hostCaps().webApps;
  const openWebApps = webAppsAvailable && wantsWebApps(view);
  const [tab, setTab] = useState<BrowserTab>(() => (openWebApps ? 'webApps' : 'general'));
  const seen = useRef(visit);

  useEffect(() => {
    if (openWebApps) setTab('webApps');
  }, [openWebApps]);

  useEffect(() => {
    if (seen.current !== visit) {
      setTab(openWebApps ? 'webApps' : 'general');
    }
    seen.current = visit;
  }, [visit, openWebApps]);

  if (!webAppsAvailable) {
    return (
      <>
        {lead}
        {rows(defs)}
        {footer}
      </>
    );
  }

  return (
    <div className="browser-settings" data-testid="browser-settings">
      {lead}
      <div className="segmented browser-settings-tabs" role="tablist" aria-label={t('browser.settings.tabs')}>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'general'}
          className={tab === 'general' ? 'on' : ''}
          data-tab="general"
          onClick={() => {
            setTab('general');
            if (wantsWebApps(useStore.getState().settingsTab?.view)) {
              useStore.getState().setSettingsView({ page: 'browser', row: undefined });
            }
          }}
        >
          {t('browser.settings.tab.general')}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'webApps'}
          className={tab === 'webApps' ? 'on' : ''}
          data-tab="webApps"
          onClick={() => setTab('webApps')}
        >
          {t('browser.settings.tab.webApps')}
        </button>
      </div>
      {tab === 'webApps' ? (
        <WebAppsSettings viewOnly={viewOnly} visit={visit} section={() => null} />
      ) : (
        <>
          {rows(defs)}
          {footer}
        </>
      )}
    </div>
  );
}
