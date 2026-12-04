// Renders one settings section (its title, color theme swatches, plugin custom
// layout or plain grouped SettingRow list, Full Disk Access row, and GUI status).

import { Suspense, useState, type ReactNode } from 'react';
import { GuiEnableButton, GuiMachineStatus } from '../../gui/GuiMenus';
import { t } from '../../i18n';
import type { MachineState } from '../../lib/machine';
import type { PluginDef, PluginSettingsDef } from '../../plugins/api';
import { PluginSettingsBoundary } from '../../plugins/registry';
import { useSettings, type SettingDef } from '../../settings';
import { ThemeColors } from './Colors';
import { FullDiskAccess } from './FullDiskAccess';
import { groupLabel, sectionLabel, shownInRows } from './helpers';
import { SettingRow } from './SettingRow';

export interface SectionViewProps {
  id: string;
  /** The page's title, when not the section's (a plugin's page). */
  title?: string;
  /** Before the settings (a plugin and its switch) and after them (a plugin's extra). */
  header?: ReactNode;
  footer?: ReactNode;
  /** A plugin's own layout of the rows (PluginSettingsDef.layout), which
   * draws the header where its first page starts, and how often the page
   * was chosen in the list. */
  layout?: PluginSettingsDef['layout'];
  /** The plugin owning this section's layout, wrapped in PluginSettingsBoundary. */
  plugin?: PluginDef;
  visit?: number;
  onSaved?: (key: string) => void;
  defs: SettingDef[];
  heading?: boolean;
  machine?: MachineState;
  viewOnly: boolean;
  /** With the Full Disk Access row, which shows itself only where it applies. */
  fullDiskAccess?: boolean;
}

export function SectionView({
  id,
  title,
  defs,
  heading,
  machine,
  viewOnly,
  fullDiskAccess,
  layout: Layout,
  plugin,
  visit = 0,
  onSaved,
  header,
  footer,
}: SectionViewProps) {
  const values = useSettings((s) => s.values);
  const problems = useSettings((s) => s.problems);
  const [error, setError] = useState<string>();
  const rows = defs.filter(shownInRows);
  const schemes = rows.filter((d) => d.key.startsWith('terminal.colorScheme.'));
  const rowsOf = (list: SettingDef[]) =>
    list.map((d, i) => (
      <div key={d.key}>
        {d.group && d.group !== list[i - 1]?.group && <h4 className="settings-group">{groupLabel(d.group)}</h4>}
        <SettingRow
          d={d}
          state={values[d.key]}
          problems={problems.filter((p) => p.key === d.key && (machine ? p.machine === machine.id : !p.machine))}
          machine={machine}
          viewOnly={viewOnly}
          onSaved={onSaved}
        />
      </div>
    ));
  const plain = rows.filter((d) => !schemes.includes(d));
  const layoutEl = Layout ? (
    <Layout
      viewOnly={viewOnly}
      defs={plain}
      rows={rowsOf}
      lead={header}
      footer={footer ? <Suspense fallback={null}>{footer}</Suspense> : undefined}
      machine={machine?.id}
      visit={visit}
    />
  ) : null;
  return (
    <section className="settings-section">
      {heading && <h3>{sectionLabel(id)}</h3>}
      {!heading && <h2 className="settings-page-title">{title ?? sectionLabel(id)}</h2>}
      {machine && !heading && <p className="settings-note">{t('settings.scope.machineNote', { machine: machine.label })}</p>}
      {!Layout && header}
      {error && <p className="error small">{error}</p>}
      {/* The colors page: a scheme and own colors per theme. */}
      {!machine &&
        schemes.map((d) => (
          <ThemeColors key={d.key} theme={d.key.endsWith('.dark') ? 'dark' : 'light'} scheme={d} viewOnly={viewOnly} onError={setError} />
        ))}
      {Layout ? (
        plugin ? (
          <PluginSettingsBoundary plugin={t(plugin.title)} pluginId={plugin.id} resetKey={`layout:${id}:${machine?.id ?? ''}:${visit}`}>
            {layoutEl}
          </PluginSettingsBoundary>
        ) : (
          <Suspense fallback={null}>{layoutEl}</Suspense>
        )
      ) : (
        <>
          {rowsOf(plain)}
          {footer && <Suspense fallback={null}>{footer}</Suspense>}
        </>
      )}
      {fullDiskAccess && <FullDiskAccess viewOnly={viewOnly} />}
      {id === 'gui' && machine && machine.kind !== 'local' && (
        <div className="setting">
          <div className="setting-head">
            <span className="setting-title">{t('gui.display')}</span>
          </div>
          <div className="setting-control row-gap">
            <GuiMachineStatus m={machine.id} />
            <GuiEnableButton m={machine.id} disabled={viewOnly} />
          </div>
        </div>
      )}
    </section>
  );
}
