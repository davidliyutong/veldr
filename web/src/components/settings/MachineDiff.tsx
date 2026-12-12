// Settings › Machine Differences: every setting some machine has a value of
// its own for, against the user's value, one column per such machine (with
// ten machines, finding them one scope at a time does not work), in the
// kit's Table. A value of a machine's own goes back to the user's from its
// cell or the row's menu; a row's value can be given to other machines at
// once (the icon button beside the value); a machine's column goes back to
// the user's values altogether (the bar above the table, and the empty
// space's menu, since a column's header holds only its name). A row opens
// its setting. Values left for machines the hub no longer has (removed
// ones) are listed apart, to clear.
import { useMemo } from 'react';
import { CopyPlus, RotateCcw, Settings2, X } from 'lucide-react';
import { useShallow } from 'zustand/react/shallow';
import type { MenuEntry } from '../../contextMenu';
import { confirmDialog } from '../../dialog';
import { t } from '../../i18n';
import type { MachineState } from '../../lib/machine';
import { resetSetting, setSetting, useSettings, type SettingDef, type SettingValue } from '../../settings';
import { useStore } from '../../state/store';
import {
  ActionBar,
  EmptyState,
  IconButton,
  pickMany,
  Section,
  Table,
  Tooltip,
  Truncate,
  undoToast,
  type DisabledReason,
  type TableColumn,
} from '../../ui';
import { machineScoped, settingLabel, valueLabel } from './helpers';
import { MACHINE_DIFF_PAGE, MachinesLinks } from './MachinesArea';
import { registerCorePage } from './pages';

export { MACHINE_DIFF_PAGE };

const openSetting = (d: SettingDef) => useStore.getState().openSettings({ page: d.section, row: d.key });

export function MachineDiffPage({ viewOnly }: { viewOnly: boolean }) {
  const defs = useSettings((s) => s.defs);
  const values = useSettings((s) => s.values);
  const machines = useStore(useShallow((s) => s.order.map((id) => s.machines[id]).filter(Boolean)));
  const known = new Set(machines.map((m) => m.id));
  // The settings with a machine's own value somewhere, and those machines.
  const rows = useMemo(
    () => defs.filter((d) => d.scope !== 'app' && Object.keys(values[d.key]?.machines ?? {}).length > 0),
    [defs, values],
  );
  const columns = machines.filter((m) => rows.some((d) => values[d.key]?.machines?.[m.id] !== undefined));
  const orphans = [...new Set(rows.flatMap((d) => Object.keys(values[d.key]?.machines ?? {})).filter((id) => !known.has(id)))];
  const label = (id: string) => machines.find((m) => m.id === id)?.label ?? id;
  const report = (err: string | undefined) => err && useStore.getState().toast(err, undefined, undefined, 'error');
  const reason: DisabledReason | undefined = viewOnly ? 'viewOnly' : undefined;

  const resetMachine = async (id: string) => {
    const keys = rows.filter((d) => values[d.key]?.machines?.[id] !== undefined).map((d) => d.key);
    if (
      !(await confirmDialog({
        title: t('settings.diff.resetTitle', { machine: label(id) }),
        message: t('settings.diff.resetMessage', { n: keys.length }),
        confirm: t('settings.diff.reset'),
        danger: true,
      }))
    )
      return;
    for (const k of keys) report(await resetSetting(k, id));
  };
  const applyToOthers = async (d: SettingDef, from: string, v: SettingValue, anchor: HTMLElement) => {
    const others = machines.filter((m) => m.id !== from && machineScoped(d, m));
    const chosen = await pickMany(anchor, {
      items: others.map((m) => ({ value: m.id, label: m.label })),
      label: t('settings.diff.applyTo', { value: valueLabel(d, v) }),
      placeholder: t('settings.scope.findMachine'),
    });
    for (const m of chosen ?? []) report(await setSetting(d.key, v, m));
  };
  /** A machine's value back to the user's: at once, with Undo that sets it again. */
  const follow = async (d: SettingDef, m: MachineState, own: SettingValue) => {
    const err = await resetSetting(d.key, m.id);
    report(err);
    if (!err)
      undoToast(t('settings.diff.followed', { setting: settingLabel(d.key), machine: m.label }), async () => {
        const again = await setSetting(d.key, own, m.id);
        if (again) throw new Error(again);
      });
  };

  // What acts on a machine's column: its page, and all of its values back to the user's.
  const openMachineMenu = (): MenuEntry[] =>
    columns.map((m) => ({ label: m.label, run: () => useStore.getState().openSettings({ machine: m.id }) }));
  const resetMachineMenu = (): MenuEntry[] =>
    columns.map((m) => ({
      label: t('settings.diff.resetMachine', { machine: m.label }),
      disabledReason: reason,
      disabled: viewOnly,
      run: () => void resetMachine(m.id),
    }));

  const tableColumns: TableColumn<SettingDef>[] = [
    {
      key: 'setting',
      header: t('settings.diff.setting'),
      width: 'minmax(10rem, 2fr)',
      compare: (a, b) => settingLabel(a.key).localeCompare(settingLabel(b.key)),
      cell: (d) => <span className="ellipsis">{settingLabel(d.key)}</span>,
    },
    {
      key: 'user',
      header: t('settings.scope.user'),
      width: 'minmax(6rem, 1fr)',
      cell: (d) => <span className="muted ellipsis">{valueLabel(d, values[d.key]?.value ?? d.default)}</span>,
    },
    ...columns.map((m): TableColumn<SettingDef> => ({
      key: `m:${m.id}`,
      header: m.label,
      width: 'minmax(7rem, 1fr)',
      cell: (d) => {
        const own = values[d.key]?.machines?.[m.id];
        if (own === undefined)
          return (
            <Tooltip content={t('settings.inheritedFromUser')}>
              <span className="muted" data-machine={m.id} data-inherited="">
                —
              </span>
            </Tooltip>
          );
        const shown = valueLabel(d, own, m.id);
        return (
          <span className="machine-diff-own" data-machine={m.id}>
            <Truncate text={shown} />
            <IconButton
              icon={CopyPlus}
              label={t('settings.diff.applyTo', { value: shown })}
              hasPopup="listbox"
              data-apply-to-others=""
              disabledReason={reason}
              onPress={(e) => void applyToOthers(d, m.id, own, e.currentTarget)}
            />
            {!viewOnly && (
              <IconButton icon={X} label={t('settings.followUser')} data-follow-user="" onPress={() => void follow(d, m, own)} />
            )}
          </span>
        );
      },
    })),
  ];

  return (
    <div className="settings-section" data-machine-diff="">
      <h2 className="settings-page-title">{t('settings.diff.title')}</h2>
      <MachinesLinks here="diff" />
      <p className="settings-note">{t('settings.diff.intro')}</p>
      {rows.length === 0 ? (
        <EmptyState>{t('settings.diff.none')}</EmptyState>
      ) : (
        <>
          <ActionBar
            className="machine-diff-bar"
            label={t('settings.diff.title')}
            items={[
              { id: 'open', label: t('settings.diff.openMachine'), icon: Settings2, kind: 'text', priority: 2, menu: openMachineMenu },
              {
                id: 'reset',
                label: t('settings.diff.resetMachines'),
                icon: RotateCcw,
                kind: 'text',
                priority: 1,
                disabledReason: reason,
                menu: resetMachineMenu,
              },
            ]}
          />
          <div className="machine-diff-scroll">
            <Table<SettingDef>
              label={t('settings.diff.title')}
              items={rows}
              getKey={(d) => d.key}
              textValue={(d) => settingLabel(d.key)}
              columns={tableColumns}
              onAction={(_, d) => openSetting(d)}
              rowMenu={({ items: [d] }) => {
                if (!d) return [];
                const owners = columns.filter((m) => values[d.key]?.machines?.[m.id] !== undefined);
                return [
                  { label: t('settings.diff.showSetting'), run: () => openSetting(d) },
                  'sep',
                  {
                    label: t('settings.followUser'),
                    disabled: viewOnly,
                    disabledReason: reason,
                    submenu: viewOnly
                      ? undefined
                      : owners.map((m) => ({ label: m.label, run: () => void follow(d, m, values[d.key]!.machines![m.id]!) })),
                  },
                ];
              }}
              blankMenu={() => [
                { label: t('settings.diff.openMachine'), submenu: openMachineMenu() },
                {
                  label: t('settings.diff.resetMachines'),
                  disabled: viewOnly,
                  disabledReason: reason,
                  submenu: viewOnly ? undefined : resetMachineMenu(),
                },
              ]}
            />
          </div>
        </>
      )}
      {orphans.length > 0 && (
        <Section title={t('settings.diff.orphansTitle')} description={t('settings.diff.orphansDesc')}>
          {orphans.map((id) => (
            <div key={id} className="machine-diff-orphan" data-orphan={id}>
              <code>{id}</code>
              <span className="muted small">
                {t('settings.diff.count', { n: rows.filter((d) => values[d.key]?.machines?.[id] !== undefined).length })}
              </span>
              {!viewOnly && (
                <button type="button" className="sm danger" onClick={() => void resetMachine(id)}>
                  {t('settings.diff.clear')}
                </button>
              )}
            </div>
          ))}
        </Section>
      )}
    </div>
  );
}

/** How many settings machine m has values of its own for. */
export function ownValues(m: string): number {
  const values = useSettings.getState().values;
  return Object.values(values).filter((v) => v.machines?.[m] !== undefined).length;
}

registerCorePage({
  id: MACHINE_DIFF_PAGE,
  // Beside Settings › Machines (95).
  domain: 'system',
  order: 96,
  label: () => t('settings.diff.title'),
  component: MachineDiffPage,
  // Only where machines can differ.
  visible: () => useStore.getState().order.length > 1,
});
