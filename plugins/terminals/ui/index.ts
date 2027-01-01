import { registerSectionExtension } from '@host/settingsPages';
import { HistorySettingsExtra } from './SettingsExtra';
import { startHistory } from './follow';
import type { ResidentInstaller } from '@host/resident';
import { registerTerminalRenderer } from '@host/terminalView';
import { TerminalView } from './TerminalView';
import './terminals.css';
import { installProgramMenu } from './programMenu';
import { installPrivacy } from './privacy';

export const install: ResidentInstaller = (plan) => {
  plan.subscribe(startHistory);
  registerSectionExtension(plan, 'history', { footer: HistorySettingsExtra, items: [{ label: 'history.settings.saved' }] });
  installPrivacy(plan);
  installProgramMenu(plan);
  registerTerminalRenderer(plan, TerminalView);
};
