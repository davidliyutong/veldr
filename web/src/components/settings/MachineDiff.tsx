// Settings › Machine Differences: every setting some machine has a value of
// its own for, against the user's value, one column per such machine (with
// ten machines, finding them one scope at a time does not work). A value of
// a machine's own goes back to the user's from its cell; a row's value can
// be given to other machines at once; a machine's column goes back to the
// user's values altogether. Values left for machines the hub no longer has
// (removed ones) are listed apart, to clear.
import { useMemo } from 'react';
import { RotateCcw, X } from 'lucide-react';
import { useShallow } from 'zustand/react/shallow';
import { confirmDialog } from '../../dialog';
import { t } from '../../i18n';
import { resetSetting, setSetting, useSettings, type SettingDef, type SettingValue } from '../../settings';
import { useStore } from '../../state/store';
import { EmptyState, Section, undoToast } from '../../ui';
import { pickMany } from '../Picker';
import { machineScoped, settingLabel, valueLabel } from './helpers';
import { MACHINE_DIFF_PAGE, MachinesLinks } from './MachinesArea';
import { registerCorePage } from './pages';

export { MACHINE_DIFF_PAGE };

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

  return (
    <div className="settings-section" data-machine-diff="">
      <h2 className="settings-page-title">{t('settings.diff.title')}</h2>
      <MachinesLinks here="diff" />
      <p className="settings-note">{t('settings.diff.intro')}</p>
      {rows.length === 0 ? (
        <EmptyState>{t('settings.diff.none')}</EmptyState>
      ) : (
        <div className="machine-diff-scroll">
          <table className="machine-diff-table">
            <thead>
              <tr>
                <th scope="col">{t('settings.diff.setting')}</th>
                <th scope="col">{t('settings.scope.user')}</th>
                {columns.map((m) => (
                  <th key={m.id} scope="col" data-machine={m.id}>
                    <span className="machine-diff-head">
                      <button type="button" className="link" onClick={() => useStore.getState().openSettings({ machine: m.id })}>
                        {m.label}
                      </button>
                      {!viewOnly && (
                        <button
                          type="button"
                          className="icon sm danger"
                          title={t('settings.diff.resetMachine', { machine: m.label })}
                          aria-label={t('settings.diff.resetMachine', { machine: m.label })}
                          onClick={() => void resetMachine(m.id)}
                        >
                          <RotateCcw />
                        </button>
                      )}
                    </span>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((d) => (
                <tr key={d.key} data-key={d.key}>
                  <th scope="row">
                    <button
                      type="button"
                      className="link"
                      onClick={() => useStore.getState().openSettings({ page: d.section, row: d.key })}
                    >
                      {settingLabel(d.key)}
                    </button>
                  </th>
                  <td className="muted">{valueLabel(d, values[d.key]?.value ?? d.default)}</td>
                  {columns.map((m) => {
                    const own = values[d.key]?.machines?.[m.id];
                    if (own === undefined)
                      return (
                        <td key={m.id} className="muted" title={t('settings.inheritedFromUser')}>
                          —
                        </td>
                      );
                    return (
                      <td key={m.id} className="machine-diff-own" data-machine={m.id}>
                        <button
                          type="button"
                          className="link"
                          title={t('settings.diff.applyTo', { value: valueLabel(d, own, m.id) })}
                          disabled={viewOnly}
                          onClick={(e) => void applyToOthers(d, m.id, own, e.currentTarget)}
                        >
                          {valueLabel(d, own, m.id)}
                        </button>
                        {!viewOnly && (
                          <button
                            type="button"
                            className="icon sm"
                            title={t('settings.followUser')}
                            aria-label={t('settings.followUser')}
                            onClick={async () => {
                              // At once, with Undo that sets the machine's value again.
                              const err = await resetSetting(d.key, m.id);
                              report(err);
                              if (!err)
                                undoToast(t('settings.diff.followed', { setting: settingLabel(d.key), machine: m.label }), async () => {
                                  const again = await setSetting(d.key, own, m.id);
                                  if (again) throw new Error(again);
                                });
                            }}
                          >
                            <X />
                          </button>
                        )}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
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
