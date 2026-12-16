import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Search, Settings as SettingsIcon } from 'lucide-react';
import { useSettings, type Section, type SettingDef } from '../../core/settings';
import { enableSetting, enabledOn, pluginSwitch, usePluginList } from '../../plugin-host/registry';
import type { PluginDef } from '../../plugin-host/api';
import { useStore } from '../../state/store';
import { editSetting } from '../../plugin-host/switch';
import { t } from '../../i18n';
import { EmptyState, IconButton, Switch } from '@workspace/ui';
import { matchesText, useSettingAvailability } from './helpers';
import { anyString, useSettingsMemory } from './memory';
import { pluginSettingsPage } from '../../plugin-host/settingsCatalog';
import { SettingItem } from './SettingItem';

/** A plugin's switch (its enable setting), or "Always on". */
function PluginSwitch({ p, onError }: { p: PluginDef; onError(e: string | undefined): void }) {
  const values = useSettings((s) => s.values);
  const key = enableSetting(p);
  const def = useSettings((s) => s.defs.find((d) => d.key === key));
  const attempt = useRef(0);
  useEffect(
    () => () => {
      attempt.current++;
    },
    [p],
  );
  const state = key ? values[key] : undefined;
  const { controlReason } = useSettingAvailability(def, state);
  if (!key) return <span className="muted small">{t('plugins.page.always')}</span>;
  return (
    <Switch
      checked={pluginSwitch(p, values)}
      disabledReason={controlReason ?? (!def || !state ? { text: t('settings.error.scope') } : undefined)}
      aria-label={t(p.title)}
      onChange={async (on) => {
        if (!def) return;
        const id = ++attempt.current;
        const current = () => attempt.current === id;
        onError(undefined);
        const result = await editSetting(key, state, { kind: 'user', value: on }, current);
        if (current() && result.kind === 'failed') onError(result.error);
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
export function PluginHeader({ p, machine, withSwitch = true }: { p: PluginDef; machine?: string; withSwitch?: boolean }) {
  const values = useSettings((s) => s.values);
  const [error, setError] = useState<string>();
  const on = machine ? enabledOn(p, machine, values) : pluginSwitch(p, values);
  const key = enableSetting(p);
  const exceptions = !machine && key && Object.values(values[key]?.machines ?? {}).includes(true);
  return (
    <div className={`plugin-header ${on ? '' : 'off'}`} data-plugin={p.id}>
      <PluginItem p={p} notes={withSwitch && <SwitchNotes p={p} />} control={withSwitch && <PluginSwitch p={p} onError={setError} />} />
      {!on && (
        <p className="callout warning small" data-plugin-off="">
          {t(exceptions ? 'plugins.page.offDefault' : 'plugins.page.off', { plugin: t(p.title) })}
        </p>
      )}
      {error && <p className="error small">{error}</p>}
    </div>
  );
}

export function matchingPluginRows(plugins: readonly PluginDef[], query: string) {
  return plugins.filter((p) => matchesText([t(p.title), p.description ? t(p.description) : undefined, p.id], query));
}

export function PluginRows({
  plugins,
  sections,
  defs,
  open,
}: {
  plugins: readonly PluginDef[];
  sections: readonly Section[];
  defs: readonly SettingDef[];
  open(page: string): void;
}) {
  const [error, setError] = useState<string>();
  return (
    <>
      {error && <p className="error small">{error}</p>}
      {plugins.map((p) => {
        const page = pluginSettingsPage(p, sections, defs);
        return (
          <PluginItem
            key={p.id}
            p={p}
            notes={<SwitchNotes p={p} />}
            control={
              <>
                {page && (
                  <IconButton
                    icon={SettingsIcon}
                    label={t('plugins.page.settings', { plugin: t(p.title) })}
                    data-plugin-settings=""
                    onPress={() => open(page)}
                  />
                )}
                <PluginSwitch p={p} onError={setError} />
              </>
            }
          />
        );
      })}
    </>
  );
}

export function PluginsPage({ onOpen }: { onOpen?(page: string): void }) {
  const list = usePluginList((s) => s.list);
  const defs = useSettings((s) => s.defs);
  const sections = useSettings((s) => s.sections);
  // The filter typed is kept for the next visit (memory.ts); it shows in its field.
  const [query, setQuery] = useSettingsMemory<string>('plugins.filter', '', anyString);
  const open = onOpen ?? ((page: string) => useStore.getState().openSettings({ page }));
  const shown = matchingPluginRows(list, query);
  return (
    <div className="settings-section" data-plugins-page="">
      <h2 className="settings-page-title">{t('settings.section.plugins')}</h2>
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
      {!shown.length && <EmptyState>{t('plugins.page.noMatch')}</EmptyState>}
      <PluginRows plugins={shown} sections={sections} defs={defs} open={open} />
    </div>
  );
}
