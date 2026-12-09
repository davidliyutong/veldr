// Machine-scoped GUI display status, enable-in-panes trigger, pending switch,
// temporary overrides, and per-machine GPU selection for Settings › <machine> › Program Windows.

import { t } from '../../i18n';
import { useStore } from '../../state/store';
import type { PluginSettingsProps } from '../api';
import { GuiGpuChoice, GuiOverridesPanel, GuiPendingNote } from './GuiGpus';
import { GuiEnableButton, GuiMachineStatus } from './GuiMenus';

export function GuiSettingsExtra({ viewOnly, machine }: PluginSettingsProps) {
  const m = useStore((s) => (machine ? s.machines[machine] : undefined));
  if (!m || m.kind === 'local') return null;
  return (
    <>
      <div className="setting">
        <div className="setting-head">
          <span className="setting-title">{t('gui.display')}</span>
        </div>
        <div className="setting-control row-gap">
          <GuiMachineStatus m={m.id} />
          <GuiEnableButton m={m.id} disabled={viewOnly} />
        </div>
        <GuiPendingNote m={m.id} disabled={viewOnly} />
        <GuiOverridesPanel m={m.id} disabled={viewOnly} />
      </div>
      <GuiGpuChoice m={m.id} disabled={viewOnly} />
    </>
  );
}
