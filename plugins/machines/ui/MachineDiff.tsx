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
import type { ResidentInstaller } from '@host/resident';
import { useMemo } from 'react';
import { CopyPlus, RotateCcw, Settings2, X } from 'lucide-react';
import { useShallow } from 'zustand/react/shallow';
import type { MenuEntry } from '@workspace/ui/contextMenu';
import { confirmDialog } from '@workspace/ui/dialogState';
import { t } from '@host/i18n';
import type { MachineState } from '@host/machine';
import { captureWrite } from '@host/writeContext';
import { editSetting, machineScoped, useSettings, type SettingDef, type SettingValue } from '@host/settings';
import { useStore } from '@host/windowState';
import { ActionBar } from '@workspace/ui/ActionBar';
import { Table, type TableColumn } from '@workspace/ui/Collection';
import { pickMany } from '@workspace/ui/Dropdown';
import { IconButton } from '@workspace/ui/IconButton';
import { Section } from '@workspace/ui/Section';
import { EmptyState } from '@workspace/ui/States';
import { undoToast } from '@workspace/ui/toast';
import { Tooltip } from '@workspace/ui/Tooltip';
import { Truncate } from '@workspace/ui/Truncate';
import { settingLabel, valueLabel } from '@host/settingLabels';
import { MACHINE_DIFF_PAGE, MachinesLinks } from './MachinesArea';
import { registerCorePage } from '@host/settingsPages';

export { MACHINE_DIFF_PAGE };

const openSetting = (d: SettingDef) => useStore.getState().openSettings({ page: d.section, row: d.key });

export function MachineDiffPage() {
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

  // Other cells can change as a batch commits. Compare just this override
  // and the parent it inherits now or will expose on reset.
  const unchanged = (key: string, id: string, reset = false) => {
    const seen = values[key];
    const current = useSettings.getState().values[key];
    const own = seen?.machines?.[id];
    if (!seen || !current || JSON.stringify(current.machines?.[id]) !== JSON.stringify(own)) return false;
    return (!reset && own !== undefined) || JSON.stringify(current.value) === JSON.stringify(seen.value);
  };
  const present = (id: string) => !!useStore.getState().machines[id];
  const resetMachine = async (id: string) => {
    const orphan = !known.has(id);
    const permitted = captureWrite(orphan ? undefined : id, 'configured');
    const keys = rows.filter((d) => values[d.key]?.machines?.[id] !== undefined);
    if (
      !(await confirmDialog({
        title: t('settings.machines.diff.resetTitle', { machine: label(id) }),
        message: t('settings.machines.diff.resetMessage', { n: keys.length }),
        confirm: t('settings.machines.diff.reset'),
        danger: true,
      }))
    )
      return;
    for (const d of keys) {
      const key = d.key;
      if (!permitted() || present(id) === orphan) return;
      if (!unchanged(key, id, !orphan)) return report(t('settings.error.conflict'));
      const result = await editSetting(
        key,
        useSettings.getState().values[key],
        orphan
          ? { kind: 'orphan', machine: id, expected: values[key]!.machines![id]! }
          : { kind: 'machine', machine: id, value: undefined },
        permitted,
      );
      if (result.kind === 'cancelled') return;
      if (result.kind === 'failed') return report(result.error);
    }
  };
  const applyToOthers = async (d: SettingDef, from: string, v: SettingValue, anchor: HTMLElement) => {
    const permitted = captureWrite(from, 'configured');
    const others = machines.filter((m) => m.id !== from && machineScoped(d, m));
    const targets = new Map(others.map((m) => [m.id, captureWrite(m.id, 'configured')]));
    const chosen = await pickMany(anchor, {
      items: others.map((m) => ({ value: m.id, label: m.label })),
      label: t('settings.machines.diff.applyTo', { value: valueLabel(d, v) }),
      placeholder: t('settings.scope.findMachine'),
    });
    for (const m of chosen ?? []) {
      const current = () => permitted() && !!targets.get(m)?.() && unchanged(d.key, from) && unchanged(d.key, m);
      if (!current()) return;
      const result = await editSetting(d.key, useSettings.getState().values[d.key], { kind: 'copy', value: v, machine: m, from }, current);
      if (result.kind === 'cancelled') return;
      if (result.kind === 'failed') return report(result.error);
    }
  };
  /** A machine's value back to the user's: at once, with Undo that sets it again. */
  const follow = async (d: SettingDef, m: MachineState, own: SettingValue) => {
    const permitted = captureWrite(m.id, 'configured');
    if (!permitted() || !present(m.id) || !unchanged(d.key, m.id, true)) return;
    const result = await editSetting(d.key, values[d.key], { kind: 'machine', machine: m.id, value: undefined }, permitted);
    if (result.kind === 'failed') return report(result.error);
    if (result.kind === 'saved')
      undoToast(t('settings.machines.diff.followed', { setting: settingLabel(d.key), machine: m.label }), async () => {
        if (!permitted() || !present(m.id) || useSettings.getState().values[d.key]?.machines?.[m.id] !== undefined)
          throw new Error(t('settings.error.scope'));
        const again = await editSetting(
          d.key,
          useSettings.getState().values[d.key],
          { kind: 'machine', machine: m.id, value: own },
          permitted,
        );
        if (again.kind === 'failed') throw new Error(again.error);
      });
  };

  // What acts on a machine's column: its page, and all of its values back to the user's.
  const openMachineMenu = (): MenuEntry[] =>
    columns.map((m) => ({ label: m.label, run: () => useStore.getState().openSettings({ machine: m.id }) }));
  const resetMachineMenu = (): MenuEntry[] =>
    columns.map((m) => ({
      label: t('settings.machines.diff.resetMachine', { machine: m.label }),
      run: () => void resetMachine(m.id),
    }));

  const tableColumns: TableColumn<SettingDef>[] = [
    {
      key: 'setting',
      header: t('settings.machines.diff.setting'),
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
              label={t('settings.machines.diff.applyTo', { value: shown })}
              hasPopup="listbox"
              data-apply-to-others=""
              onPress={(e) => void applyToOthers(d, m.id, own, e.currentTarget)}
            />
            {<IconButton icon={X} label={t('settings.followUser')} data-follow-user="" onPress={() => void follow(d, m, own)} />}
          </span>
        );
      },
    })),
  ];

  return (
    <div className="settings-section" data-machine-diff="">
      <h2 className="settings-page-title">{t('settings.machines.diff.title')}</h2>
      <MachinesLinks here="diff" />
      <p className="settings-note">{t('settings.machines.diff.intro')}</p>
      {rows.length === 0 ? (
        <EmptyState>{t('settings.machines.diff.none')}</EmptyState>
      ) : (
        <>
          <ActionBar
            className="machine-diff-bar"
            label={t('settings.machines.diff.title')}
            items={[
              {
                id: 'open',
                label: t('settings.machines.diff.openMachine'),
                icon: Settings2,
                kind: 'text',
                priority: 2,
                menu: openMachineMenu,
              },
              {
                id: 'reset',
                label: t('settings.machines.diff.resetMachines'),
                icon: RotateCcw,
                kind: 'text',
                priority: 1,
                menu: resetMachineMenu,
              },
            ]}
          />
          <div className="machine-diff-scroll">
            <Table<SettingDef>
              label={t('settings.machines.diff.title')}
              items={rows}
              getKey={(d) => d.key}
              textValue={(d) => settingLabel(d.key)}
              columns={tableColumns}
              onAction={(_, d) => openSetting(d)}
              rowMenu={({ items: [d] }) => {
                if (!d) return [];
                const owners = columns.filter((m) => values[d.key]?.machines?.[m.id] !== undefined);
                return [
                  { label: t('settings.machines.diff.showSetting'), run: () => openSetting(d) },
                  'sep',
                  {
                    label: t('settings.followUser'),
                    submenu: owners.map((m) => ({ label: m.label, run: () => void follow(d, m, values[d.key]!.machines![m.id]!) })),
                  },
                ];
              }}
              blankMenu={() => [
                { label: t('settings.machines.diff.openMachine'), submenu: openMachineMenu() },
                {
                  label: t('settings.machines.diff.resetMachines'),
                  submenu: resetMachineMenu(),
                },
              ]}
            />
          </div>
        </>
      )}
      {orphans.length > 0 && (
        <Section title={t('settings.machines.diff.orphansTitle')} description={t('settings.machines.diff.orphansDesc')}>
          {orphans.map((id) => (
            <div key={id} className="machine-diff-orphan" data-orphan={id}>
              <code>{id}</code>
              <span className="muted small">
                {t('settings.diff.count', { n: rows.filter((d) => values[d.key]?.machines?.[id] !== undefined).length })}
              </span>
              {
                <button type="button" className="sm danger" onClick={() => void resetMachine(id)}>
                  {t('settings.machines.diff.clear')}
                </button>
              }
            </div>
          ))}
        </Section>
      )}
    </div>
  );
}

export const installDiff: ResidentInstaller = (plan) => {
  registerCorePage(plan, {
    id: MACHINE_DIFF_PAGE,
    // Beside Settings › Machines (95).
    domain: 'system',
    order: 96,
    label: () => t('settings.machines.diff.title'),
    component: MachineDiffPage,
    // Only where machines can differ.
    visible: () => useStore.getState().order.length > 1,
  });
};
