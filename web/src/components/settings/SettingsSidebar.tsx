// The settings' scope selector (the user's settings for every machine, or
// one machine's own) and their navigation (a searchable list at a phone's
// width, the pages grouped by domain otherwise, a dot on those with
// settings changed in the scope).

import { Globe } from 'lucide-react';
import { t } from '../../i18n';
import type { MachineState } from '../../lib/machine';
import type { PluginDef } from '../../plugins/api';
import { pluginSwitch } from '../../plugins/registry';
import { useSettings, type SettingDef, type SettingState } from '../../settings';
import { Dropdown, Tooltip, type DropdownItem } from '../../ui';
import { resolveNavLabel, resolvePageLabel, type PageLabelContext } from './helpers';
import { KEYS_PAGE, MACHINE_PAGE, type DomainGroup, type Page } from './pages';

/** The scope of the user's settings, which every machine follows. */
export const USER_SCOPE = ':user';

const statusIcon = (m: MachineState) => <span className={`mstatus ms-${m.status}`} aria-hidden />;

/** A machine as the scope's list shows it: its state, name and address. */
function machineItem(m: MachineState, own: number): DropdownItem {
  const where = m.kind === 'local' ? (m.info?.hostname ?? t('settings.scope.thisComputer')) : (m.target ?? m.platform);
  return {
    value: m.id,
    label: m.label,
    group: t('settings.scope.machines'),
    // How many settings it has values of its own for.
    description: own ? `${where ?? ''} · ${t('settings.diff.count', { n: own })}` : where,
    icon: statusIcon(m),
    keywords: [m.platform, m.target].filter(Boolean).join(' '),
  };
}

export interface SettingsScopeBarProps {
  scope: string;
  machine: MachineState | undefined;
  scopeMachines: readonly MachineState[];
  onChooseScope: (id: string) => void;
}

/** Whose settings the page shows (the scope selector of
 * docs/features/13-settings-and-appearance.md#the-settings-tab): "Me (All
 * Machines)", the user's, which every machine follows, or one machine's
 * own ("Machine: …"), from a searchable list (VS Code's folder settings):
 * any number of machines fits, and the wheel steps through them. */
export function SettingsScopeBar({ scope, machine, scopeMachines, onChooseScope }: SettingsScopeBarProps) {
  const values = useSettings((s) => s.values);
  const ownCounts: Record<string, number> = {};
  for (const v of Object.values(values)) for (const m of Object.keys(v.machines ?? {})) ownCounts[m] = (ownCounts[m] ?? 0) + 1;
  const items: DropdownItem[] = [
    { value: USER_SCOPE, label: t('settings.scope.me'), description: t('settings.scope.userHint'), icon: <Globe /> },
    ...scopeMachines.map((m) => machineItem(m, ownCounts[m.id] ?? 0)),
  ];
  return (
    <Dropdown
      className="ui-scope settings-scope"
      items={items}
      keepOrder
      value={scope || USER_SCOPE}
      placeholder={t('settings.scope.findMachine')}
      label={t('settings.scope')}
      aria-label={t('settings.scope')}
      display={machine ? { label: t('settings.scope.machineItem', { machine: machine.label }), icon: statusIcon(machine) } : undefined}
      onChange={(v) => onChooseScope(v === USER_SCOPE ? '' : v)}
    />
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

  const navPickerItems: DropdownItem[] = [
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
    const off = !!def && !pluginSwitch(def, values);
    const changed = ownRows(s) && modifiedIn(s.id);
    return (
      <Tooltip key={s.id} content={off ? t('plugins.page.off', { plugin: pageLabel(s.id) }) : undefined}>
        <button
          type="button"
          data-page={s.id}
          className={[!searching && current === s.id && 'on', off && 'off'].filter(Boolean).join(' ')}
          aria-current={!searching && current === s.id ? 'page' : undefined}
          onClick={() => onSelectPage(s.id)}
        >
          <span className="ellipsis">{navLabel(s.id)}</span>
          {/* Settings changed in this scope: a dot, named for a reader. */}
          {changed && <span className="nav-dot" role="img" aria-label={t('settings.modifiedHere')} data-modified="" />}
        </button>
      </Tooltip>
    );
  };

  return (
    <>
      {/* A phone's width has no room for the list of pages: a searchable list instead. */}
      <div className="settings-nav-pick">
        <Dropdown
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
