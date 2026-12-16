// Machine-scoped GUI display status, enable-in-panes trigger, pending switch,
// temporary overrides, and per-machine GPU selection for Settings › <machine> › Program Windows,
// each a setting's row (SettingItem): the display's state and button at its end,
// what waits and what overrides it under it.

import { SettingItem } from '@host/settingItem';
import { t } from '@host/i18n';
import type { PluginSettingsProps } from '@host/contributions';
import { GuiGpuChoice, GuiOverridesPanel, GuiPendingNote } from './GuiGpus';
import { GuiEnableButton, GuiMachineStatus } from './GuiMenus';
import './gui.css';

export function GuiSettingsExtra({ machine }: PluginSettingsProps) {
  if (!machine) return null;
  return (
    <>
      <SettingItem
        className="gui-display-row"
        data-gui-display=""
        title={t('gui.display')}
        control={
          <>
            <GuiMachineStatus m={machine} />
            <GuiEnableButton m={machine} />
          </>
        }
      >
        <GuiPendingNote m={machine} />
        <GuiOverridesPanel m={machine} />
      </SettingItem>
      <GuiGpuChoice m={machine} />
    </>
  );
}
