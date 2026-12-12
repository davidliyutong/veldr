// The AI usage plugin's page in Settings (PluginSettingsDef.layout): the
// settings that are no provider's, in their groups, then the providers, a
// row each with its mark, its name and whether it is on (the bar of a
// changed setting when one of its settings is), drawn as every provider
// list of the settings is (web/src/ai/ProviderRows.tsx). A row opens the
// provider's own settings (its group: its switch, then its options,
// backend/features/usage providerGroup), a page of its own below a Back
// button and the provider's name; the plugin and its switch are on the
// first page only. DeepSeek's page also sets its API key on a machine
// (DeepseekKey.tsx), and the refresh interval is a setting of the first
// page: the panel only shows the numbers. Choosing AI Usage in the dialog's list again shows the
// first page too. Opened at a provider's setting (openSettings({row})),
// the page shows that provider; otherwise the provider open last. The
// search lists the rows it finds as on any page.
import { useEffect, useRef } from 'react';
import { anyString, useSettingsMemory } from '../../components/settings/memory';
import { setSetting, useSettings, type SettingDef } from '../../settings';
import { useStore } from '../../state/store';
import { t } from '../../i18n';
import type { PluginSettingsLayoutProps } from '../api';
import { ProviderPageHead, ProviderRows, type ProviderRow } from '../../ai/ProviderRows';
import { providerName } from './model';
import { DeepseekKey } from './DeepseekKey';

const SWITCH = 'usage.providers.';

/** The providers among the settings shown, in their order, each with the
 * settings of its group. */
export function providerPages(defs: SettingDef[]): { id: string; switch: SettingDef; defs: SettingDef[] }[] {
  return defs
    .filter((d) => d.key.startsWith(SWITCH) && d.group)
    .map((d) => ({ id: d.key.slice(SWITCH.length), switch: d, defs: defs.filter((x) => x.group === d.group) }));
}

export function UsageSettings({ defs, rows, lead, viewOnly, visit }: PluginSettingsLayoutProps) {
  const values = useSettings((s) => s.values);
  const asked = useStore((s) => s.settingsTab?.view.row);
  const providers = providerPages(defs);
  const providerOf = (key?: string) => providers.find((p) => p.defs.some((d) => d.key === key))?.id;
  // The provider open last is open again (settings/memory.ts), unless a row is asked for.
  const [remembered, remember] = useSettingsMemory<string>('usage.provider', '', anyString, providerOf(asked));
  const open = remembered || undefined;
  const setOpen = (id: string | undefined) => remember(id ?? '');
  // Opened at a row of this page: where that row is.
  useEffect(() => {
    if (defs.some((d) => d.key === asked)) setOpen(providerOf(asked));
  }, [asked]);
  // Chosen in the dialog's list again: the first page.
  const seen = useRef(visit);
  useEffect(() => {
    if (seen.current !== visit) setOpen(undefined);
    seen.current = visit;
  }, [visit]);

  const page = providers.find((p) => p.id === open);
  if (page)
    return (
      <div data-usage-provider-page={page.id}>
        <ProviderPageHead logo={page.id} name={providerName(page.id)} onBack={() => setOpen(undefined)} />
        {/* The heading names the group. */}
        {rows(page.defs.map((d) => ({ ...d, group: undefined })))}
        {/* DeepSeek's key is set here, not in the panel (DeepseekKey.tsx). */}
        {page.id === 'deepseek' && !viewOnly && <DeepseekKey />}
      </div>
    );

  const own = new Set(providers.flatMap((p) => p.defs));
  const list: ProviderRow[] = providers.map((p) => {
    const on = (values[p.switch.key]?.value ?? p.switch.default) !== false;
    return {
      id: p.id,
      logo: p.id,
      name: providerName(p.id),
      on,
      locked: viewOnly || !!values[p.switch.key]?.locked,
      modified: p.defs.some((d) => values[d.key]?.source === 'global'),
    };
  });
  return (
    <>
      {lead}
      {rows(defs.filter((d) => !own.has(d)))}
      {providers.length > 0 && <h4 className="settings-group">{t('settings.group.usageProviders')}</h4>}
      <ProviderRows
        rows={list}
        onOpen={setOpen}
        onToggle={(id, on) => {
          const p = providers.find((x) => x.id === id);
          if (p) void setSetting(p.switch.key, on);
        }}
        toggleLabel={(r) => r.name}
      />
    </>
  );
}
