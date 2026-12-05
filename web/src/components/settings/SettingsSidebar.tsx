// Settings scope bar (User vs. machine picker) and navigation sidebar
// (mobile dropdown picker + desktop domain-grouped navigation rail).

import { t } from '../../i18n';
import type { MachineState } from '../../lib/machine';
import type { PluginDef } from '../../plugins/api';
import { pluginSwitch } from '../../plugins/registry';
import { useSettings, type Client, type SettingDef, type SettingState } from '../../settings';
import { Picker, type PickerItem } from '../Picker';
import { resolveNavLabel, resolvePageLabel, type PageLabelContext } from './helpers';
import { KEYS_PAGE, MACHINE_PAGE, type DomainGroup, type Page } from './pages';

/** A machine as the scope's list shows it: its state, name and address. */
function machineItem(m: MachineState, own: number): PickerItem {
  const where = m.kind === 'local' ? (m.info?.hostname ?? t('settings.scope.thisComputer')) : (m.target ?? m.platform);
  return {
    value: m.id,
    label: m.label,
    // How many settings it has values of its own for.
    description: own ? `${where ?? ''} · ${t('settings.diff.count', { n: own })}` : where,
    icon: <span className={`mstatus ms-${m.status}`} aria-hidden />,
    keywords: [m.platform, m.target].filter(Boolean).join(' '),
  };
}

export interface SettingsScopeBarProps {
  scope: string;
  machine: MachineState | undefined;
  scopeMachines: readonly MachineState[];
  onChooseScope: (id: string) => void;
}

/** Scope switcher beside the search bar: User settings or a specific machine's overrides. */
export function SettingsScopeBar({ scope, machine, scopeMachines, onChooseScope }: SettingsScopeBarProps) {
  const values = useSettings((s) => s.values);
  const ownCounts: Record<string, number> = {};
  for (const v of Object.values(values)) for (const m of Object.keys(v.machines ?? {})) ownCounts[m] = (ownCounts[m] ?? 0) + 1;
  return (
    <div className="settings-scopes" role="group" aria-label={t('settings.scope')}>
      <button aria-pressed={!scope} className={!scope ? 'on' : ''} title={t('settings.scope.userHint')} onClick={() => onChooseScope('')}>
        {t('settings.scope.user')}
      </button>
      {scopeMachines.length > 0 && (
        <Picker
          className={`settings-scope-machine ${scope ? 'on' : ''}`}
          items={scopeMachines.map((m) => machineItem(m, ownCounts[m.id] ?? 0))}
          value={machine?.id}
          noneLabel={t('settings.scope.machine')}
          placeholder={t('settings.scope.findMachine')}
          label={t('settings.scope.machines')}
          aria-label={machine ? t('settings.scope.machineHint', { machine: machine.label }) : t('settings.scope.machines')}
          keepOrder
          onChange={onChooseScope}
        />
      )}
    </div>
  );
}

/** Whether a page lists its own settings, which may be modified. */
const ownRows = (p: Page) => p.id !== KEYS_PAGE && p.id !== MACHINE_PAGE && !p.core;

export interface SettingsSidebarProps {
  machine: MachineState | undefined;
  current: string | undefined;
  searching: boolean;
  navGroups: readonly DomainGroup[];
  defs: readonly SettingDef[];
  values: Record<string, SettingState>;
  client: Client;
  plugins: readonly PluginDef[];
  labelCtx: PageLabelContext;
  onSelectPage: (id: string) => void;
}

/** Responsive settings navigation: searchable picker on narrow viewports and
 * domain-grouped sidebar on desktop. */
export function SettingsSidebar({
  machine,
  current,
  searching,
  navGroups,
  defs,
  values,
  client,
  plugins,
  labelCtx,
  onSelectPage,
}: SettingsSidebarProps) {
  const modifiedIn = (section: string) =>
    defs.some(
      (d) => d.section === section && (machine ? values[d.key]?.machines?.[machine.id] !== undefined : values[d.key]?.source === 'global'),
    );

  const navLabel = (id: string) => resolveNavLabel(id, labelCtx);
  const pageLabel = (id: string) => resolvePageLabel(id, labelCtx);

  const navPickerItems: PickerItem[] = [
    ...(machine
      ? [
          {
            value: MACHINE_PAGE,
            label: navLabel(MACHINE_PAGE),
          },
        ]
      : []),
    ...navGroups.flatMap((g) =>
      g.pages.map((s) => ({
        value: s.id,
        label: navLabel(s.id),
        group: t(g.labelKey),
        description: ownRows(s) && modifiedIn(s.id) ? t('settings.modifiedHere') : undefined,
      })),
    ),
  ];

  const renderNavButton = (s: Page) => {
    const def = s.plugin === undefined ? undefined : plugins.find((x) => x.id === s.plugin);
    const off = !!def && !pluginSwitch(def, values, client);
    return (
      <button
        key={s.id}
        data-page={s.id}
        className={[!searching && current === s.id && 'on', off && 'off'].filter(Boolean).join(' ')}
        title={off ? t('plugins.page.off', { plugin: pageLabel(s.id) }) : undefined}
        onClick={() => onSelectPage(s.id)}
      >
        <span className="ellipsis">{navLabel(s.id)}</span>
        {ownRows(s) && modifiedIn(s.id) && <span className="nav-dot" title={t('settings.modifiedHere')} />}
      </button>
    );
  };

  return (
    <>
      {/* A phone's width has no room for the list of pages: a searchable list instead. */}
      <div className="settings-nav-pick">
        <Picker
          items={navPickerItems}
          value={current}
          keepOrder
          label={t('settings.sections')}
          aria-label={t('settings.sections')}
          onChange={(id) => onSelectPage(id)}
        />
      </div>
      <nav className="settings-nav" aria-label={t('settings.sections')}>
        {machine && renderNavButton({ id: MACHINE_PAGE, domain: 'general', order: 0 })}
        {navGroups.map((g) => (
          <div key={g.id} className="settings-nav-group" data-domain={g.id}>
            <div className="settings-nav-heading">{t(g.labelKey)}</div>
            {g.pages.map(renderNavButton)}
          </div>
        ))}
      </nav>
    </>
  );
}
