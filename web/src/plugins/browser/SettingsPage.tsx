// The browser plugin's page in Settings (PluginSettingsDef.layout):
// consolidates general Browser settings and desktop Web Apps & Profiles into
// one page with tabs (the kit's Tabs) when `hostCaps().webApps` is available.
// Deep links `openSettings({ page: 'webApps' | 'webapps' })` or
// `openSettings({ page: 'browser', row: 'webApps' })` open directly on the
// Web Apps & Profiles tab; otherwise the tab shown last.

import { useEffect, useRef } from 'react';
import { oneOf, useSettingsMemory } from '../../components/settings/memory';
import { hostCaps } from '../../host';
import { t } from '../../i18n';
import { useStore, type SettingsView } from '../../state/store';
import { TabPanel, Tabs } from '../../ui';
import type { PluginSettingsLayoutProps } from '../api';
import { WEBAPPS_PAGE } from './webApps';
import { WebAppsSettings } from './WebAppsSettings';
import './browser.css';

type BrowserTab = 'general' | 'webApps';
const BROWSER_TABS: readonly BrowserTab[] = ['general', 'webApps'];

function wantsWebApps(view: SettingsView | undefined): boolean {
  return view?.page === WEBAPPS_PAGE || view?.page === 'webapps' || view?.row === WEBAPPS_PAGE || view?.row === 'webapps';
}

export function BrowserSettingsPage({ defs, rows, lead, footer, machine, visit, viewOnly }: PluginSettingsLayoutProps) {
  const view = useStore((s) => s.settingsTab?.view);
  const webAppsAvailable = !machine && hostCaps().webApps;
  const openWebApps = webAppsAvailable && wantsWebApps(view);
  // The tab shown last is shown again (settings/memory.ts), unless asked for Web Apps.
  const [tab, setTab] = useSettingsMemory<BrowserTab>('browser.tab', 'general', oneOf(BROWSER_TABS), openWebApps ? 'webApps' : undefined);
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
      <Tabs<BrowserTab>
        idBase="browser-settings"
        aria-label={t('browser.settings.tabs')}
        value={tab}
        tabs={[
          { value: 'general', label: t('browser.settings.tab.general') },
          { value: 'webApps', label: t('browser.settings.tab.webApps') },
        ]}
        onChange={(next) => {
          setTab(next);
          if (next === 'general' && wantsWebApps(useStore.getState().settingsTab?.view)) {
            useStore.getState().setSettingsView({ page: 'browser', row: undefined });
          }
        }}
      />
      <TabPanel idBase="browser-settings" value={tab}>
        {tab === 'webApps' ? (
          <WebAppsSettings viewOnly={viewOnly} visit={visit} section={() => null} />
        ) : (
          <>
            {rows(defs)}
            {footer}
          </>
        )}
      </TabPanel>
    </div>
  );
}
