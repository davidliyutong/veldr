// Renders one settings section (its title, color theme swatches, plugin custom
// layout or plain grouped SettingRow list, Full Disk Access row, and GUI status).

import { Suspense, useState, type ReactNode } from 'react';
import { GuiEnableButton, GuiMachineStatus } from '../../gui/GuiMenus';
import { GuiGpuChoice, GuiOverridesPanel, GuiPendingNote } from '../../gui/GuiGpus';
import { t } from '../../i18n';
import type { MachineState } from '../../lib/machine';
import type { PluginDef, PluginSettingsDef } from '../../plugins/api';
import { usePersistentState } from '../../lib/persistentState';
import { PluginSettingsBoundary } from '../../plugins/registry';
import { builtinSettingOwners, useSettings, type SettingDef } from '../../settings';
import { ThemeColors } from './Colors';
import { FullDiskAccess } from './FullDiskAccess';
import { useStore } from '../../state/store';
import { groupLabel, sectionLabel, shownInRows, unmet } from './helpers';
import { RequirementNote, SettingRow } from './SettingRow';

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
  /** A search's result: its heading opens the page it is on. */
  onOpenPage?(): void;
  /** A search's result: the group of its rows, after the page in its
   * heading ("Page › Group"). */
  crumb?: string;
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
  onOpenPage,
  crumb,
}: SectionViewProps) {
  const values = useSettings((s) => s.values);
  const problems = useSettings((s) => s.problems);
  const [error, setError] = useState<string>();
  // The advanced fold of this page, as the user left it (open when one of
  // its settings is changed, until then).
  const [advancedOpen, setAdvancedOpen] = usePersistentState<boolean | null>(`settings.advanced.${id}`, null);
  const rows = defs.filter(shownInRows);
  const schemes = rows.filter((d) => d.key.startsWith('terminal.colorScheme.'));
  // Where most of the page's settings are saved: said once at its top; a
  // row saved elsewhere says so itself.
  const ownerOf = (d: SettingDef) => d.owner ?? builtinSettingOwners[d.key];
  const backend = rows.filter((d) => ownerOf(d) === 'backend').length;
  const pageOwner = rows.length ? (backend * 2 >= rows.length ? 'backend' : 'ui') : undefined;
  const rowOf = (d: SettingDef, requirementAbove = false) => (
    <SettingRow
      d={d}
      state={values[d.key]}
      problems={problems.filter((p) => p.key === d.key && (machine ? p.machine === machine.id : !p.machine))}
      machine={machine}
      viewOnly={viewOnly}
      onSaved={onSaved}
      pageOwner={pageOwner}
      requirementAbove={requirementAbove}
    />
  );
  const goTo = (key: string) => {
    const other = useSettings.getState().defs.find((x) => x.key === key);
    useStore.getState().openSettings({ page: other?.section, row: key, ...(machine ? { machine: machine.id } : {}) });
  };
  // The settings under their groups' headings; the advanced ones last,
  // folded. Rows in a row that wait on the same setting have their
  // requirement said once, above the first of them.
  const rowsOf = (list: SettingDef[]) => {
    const common = list.filter((d) => !d.advanced);
    const advanced = list.filter((d) => d.advanced);
    const needs = common.map((d) => unmet(d.requires, machine?.id));
    const sameNeed = (i: number, j: number) => !!needs[i] && needs[i]?.key === needs[j]?.key && common[i]?.group === common[j]?.group;
    return (
      <>
        {common.map((d, i) => {
          const inRun = sameNeed(i, i - 1) || sameNeed(i, i + 1);
          return (
            <div key={d.key}>
              {d.group && d.group !== common[i - 1]?.group && <h4 className="settings-group">{groupLabel(d.group)}</h4>}
              {inRun && !sameNeed(i, i - 1) && <RequirementNote requirement={needs[i]!} onGo={goTo} />}
              {rowOf(d, inRun)}
            </div>
          );
        })}
        {advanced.length > 0 && (
          <details
            className="settings-advanced"
            open={advancedOpen ?? advanced.some((d) => values[d.key]?.source === 'global')}
            onToggle={(e) => {
              const open = e.currentTarget.open;
              if (open !== (advancedOpen ?? advanced.some((d) => values[d.key]?.source === 'global'))) setAdvancedOpen(open);
            }}
          >
            <summary className="settings-group">{t('settings.advancedGroup')}</summary>
            {advanced.map((d) => (
              <div key={d.key}>{rowOf(d)}</div>
            ))}
          </details>
        )}
      </>
    );
  };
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
      {heading && (
        <h3>
          {onOpenPage ? (
            <button type="button" className="link" title={t('settings.search.showInPage')} onClick={onOpenPage}>
              {title ?? sectionLabel(id)}
            </button>
          ) : (
            (title ?? sectionLabel(id))
          )}
          {crumb && (
            <span className="settings-crumb" data-crumb="">
              <span aria-hidden> › </span>
              {crumb}
            </span>
          )}
        </h3>
      )}
      {!heading && <h2 className="settings-page-title">{title ?? sectionLabel(id)}</h2>}
      {machine && !heading && <p className="settings-note">{t('settings.scope.machineNote', { machine: machine.label })}</p>}
      {!machine && !heading && pageOwner && (
        <p className="settings-note" data-page-owner={pageOwner}>
          {t(`settings.pageOwner.${pageOwner}`)}
        </p>
      )}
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
          <GuiPendingNote m={machine.id} disabled={viewOnly} />
          <GuiOverridesPanel m={machine.id} disabled={viewOnly} />
        </div>
      )}
      {id === 'gui' && machine && machine.kind !== 'local' && <GuiGpuChoice m={machine.id} disabled={viewOnly} />}
    </section>
  );
}
