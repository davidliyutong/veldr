// The settings tab's Plugins page: every plugin of the app with what it
// does and its switch (its enable setting), under the part of the settings
// its page is in (AI and agents, tools…), with a filter for a list that
// grows with the plugins; parts of the app that are always on say so. A plugin with settings of its own has a button that
// opens their page, which the tab lists under the plugins; that page
// starts with the plugin and its switch (PluginHeader) and says when the
// plugin is off. A switch whose setting machines can have of their own
// (program windows) sets the value of every machine without one, and says
// so.
import { useState, type ReactNode } from 'react';
import { Search, Settings as SettingsIcon } from 'lucide-react';
import { useSettings } from '../../settings';
import { enableSetting, openPanesForPlugin, pluginSwitch, setPluginSwitch, usePluginList } from '../../plugins/registry';
import type { PluginDef } from '../../plugins/api';
import { useStore } from '../../state/store';
import { useTerms } from '../../state/terms';
import { confirmDialog } from '../../dialog';
import { t } from '../../i18n';
import { EmptyState, IconButton, Switch } from '../../ui';
import { matchesText } from './helpers';
import { anyString, useSettingsMemory } from './memory';
import { DOMAIN_LABEL_KEYS, pluginSettingsPage, sectionDomain, SETTINGS_DOMAINS } from './pages';
import { SettingItem } from './SettingItem';

/** A plugin's switch (its enable setting), or "Always on". */
export function PluginSwitch({ p, viewOnly, onError }: { p: PluginDef; viewOnly: boolean; onError(e: string | undefined): void }) {
  const values = useSettings((s) => s.values);
  if (!enableSetting(p)) return <span className="muted small">{t('plugins.page.always')}</span>;
  return (
    <Switch
      checked={pluginSwitch(p, values)}
      disabledReason={viewOnly ? 'viewOnly' : undefined}
      aria-label={t(p.title)}
      onChange={async (on) => {
        if (!on) {
          const openCount = openPanesForPlugin(p, useTerms.getState().machines);
          if (openCount > 0) {
            const liveViews = !!p.liveViews;
            const ok = await confirmDialog({
              title: t('plugins.page.disableTitle', { plugin: t(p.title) }),
              message: t(liveViews ? 'plugins.page.disableLiveBody' : 'plugins.page.disableBody', {
                plugin: t(p.title),
                n: openCount,
              }),
              confirm: t('plugins.page.disableConfirm'),
              danger: liveViews,
            });
            if (!ok) return;
          }
        }
        onError(undefined);
        onError(await setPluginSwitch(p.id, on));
      }}
    />
  );
}

/** What a plugin's row says besides its description: a switch of the
 * User value (per machine). */
function SwitchNotes({ p }: { p: PluginDef }) {
  const defs = useSettings((s) => s.defs);
  const key = enableSetting(p);
  const perMachine = !!key && defs.some((d) => d.key === key && d.scope !== 'app');
  return <>{perMachine && <div className="muted small plugin-per-machine">{t('plugins.page.perMachine')}</div>}</>;
}

/** A plugin as a row of the settings (SettingItem): its icon and name,
 * what it does, and its controls at the end. */
function PluginItem({ p, notes, control }: { p: PluginDef; notes?: ReactNode; control?: ReactNode }) {
  const Icon = p.icon;
  return (
    <SettingItem
      className="plugin-item"
      data-plugin={p.id}
      title={
        <>
          <Icon className="plugin-icon" aria-hidden />
          {t(p.title)}
        </>
      }
      description={
        (p.description || notes) && (
          <>
            {p.description && <div>{t(p.description)}</div>}
            {notes}
          </>
        )
      }
      control={control}
    />
  );
}

/** The plugin, its description and switch: the top of its settings page;
 * says when it is off. */
export function PluginHeader({ p, viewOnly, withSwitch = true }: { p: PluginDef; viewOnly: boolean; withSwitch?: boolean }) {
  const values = useSettings((s) => s.values);
  const [error, setError] = useState<string>();
  const on = pluginSwitch(p, values);
  return (
    <div className={`plugin-header ${on ? '' : 'off'}`} data-plugin={p.id}>
      <PluginItem
        p={p}
        notes={withSwitch && <SwitchNotes p={p} />}
        control={withSwitch && <PluginSwitch p={p} viewOnly={viewOnly} onError={setError} />}
      />
      {!on && (
        <p className="callout warning small" data-plugin-off="">
          {t('plugins.page.off', { plugin: t(p.title) })}
        </p>
      )}
      {error && <p className="error small">{error}</p>}
    </div>
  );
}

export function PluginsPage({ viewOnly, onOpen }: { viewOnly: boolean; onOpen?(page: string): void }) {
  const list = usePluginList((s) => s.list);
  const defs = useSettings((s) => s.defs);
  const sections = useSettings((s) => s.sections);
  const [error, setError] = useState<string>();
  // The filter typed is kept for the next visit (memory.ts); it shows in its field.
  const [query, setQuery] = useSettingsMemory<string>('plugins.filter', '', anyString);
  const open = onOpen ?? ((page: string) => useStore.getState().openSettings({ page }));
  const shown = list.filter((p) => matchesText([t(p.title), p.description ? t(p.description) : undefined, p.id], query));
  // Under the part of the settings each plugin's page is in.
  const groups = SETTINGS_DOMAINS.map((domain) => ({
    domain,
    plugins: shown.filter((p) => {
      const page = pluginSettingsPage(p, sections, defs);
      return (page ? sectionDomain(page, sections, p.id) : (p.domain ?? 'plugins')) === domain;
    }),
  })).filter((g) => g.plugins.length);
  return (
    <div className="settings-section" data-plugins-page="">
      <h2 className="settings-page-title">{t('settings.section.plugins')}</h2>
      <p className="settings-note">{t('plugins.page.intro')}</p>
      <label className="plugins-filter">
        <Search aria-hidden />
        <input
          className="settings-input"
          value={query}
          placeholder={t('plugins.page.filter')}
          aria-label={t('plugins.page.filter')}
          onChange={(e) => setQuery(e.target.value)}
        />
      </label>
      {error && <p className="error small">{error}</p>}
      {!groups.length && <EmptyState>{t('plugins.page.noMatch')}</EmptyState>}
      {groups.map((g) => (
        <div key={g.domain} data-domain={g.domain}>
          <h4 className="settings-group">{t(DOMAIN_LABEL_KEYS[g.domain])}</h4>
          {g.plugins.map((p) => {
            const page = pluginSettingsPage(p, sections, defs);
            const settings = t('plugins.page.settings', { plugin: t(p.title) });
            return (
              <PluginItem
                key={p.id}
                p={p}
                notes={<SwitchNotes p={p} />}
                control={
                  <>
                    {page && <IconButton icon={SettingsIcon} label={settings} data-plugin-settings="" onPress={() => open(page)} />}
                    <PluginSwitch p={p} viewOnly={viewOnly} onError={setError} />
                  </>
                }
              />
            );
          })}
        </div>
      ))}
    </div>
  );
}
