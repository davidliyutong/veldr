// Machine-scoped GUI display status, enable-in-panes trigger, pending switch,
// temporary overrides, and per-machine GPU selection for Settings › <machine> › Program Windows,
// each a setting's row (SettingItem): the display's state and button at its end,
// what waits and what overrides it under it.

import { SettingItem } from '../../components/settings/SettingItem';
import { t } from '../../i18n';
import { useStore } from '../../state/store';
import type { PluginSettingsProps } from '../api';
import { GuiGpuChoice, GuiOverridesPanel, GuiPendingNote } from './GuiGpus';
import { GuiEnableButton, GuiMachineStatus } from './GuiMenus';
import './gui.css';

export function GuiSettingsExtra({ viewOnly, machine }: PluginSettingsProps) {
  const m = useStore((s) => (machine ? s.machines[machine] : undefined));
  if (!m || m.kind === 'local') return null;
  return (
    <>
      <SettingItem
        className="gui-display-row"
        data-gui-display=""
        title={t('gui.display')}
        control={
          <>
            <GuiMachineStatus m={m.id} />
            <GuiEnableButton m={m.id} disabled={viewOnly} />
          </>
        }
      >
        <GuiPendingNote m={m.id} disabled={viewOnly} />
        <GuiOverridesPanel m={m.id} disabled={viewOnly} />
      </SettingItem>
      <GuiGpuChoice m={m.id} disabled={viewOnly} />
    </>
  );
}
