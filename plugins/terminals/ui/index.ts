import type { ResidentInstaller } from '@host/resident';
import { registerTerminalRenderer } from '@host/terminalView';
import { TerminalView } from './TerminalView';
import './terminals.css';
import { installProgramMenu } from './programMenu';
import { installPrivacy } from './privacy';

export const install: ResidentInstaller = (plan) => {
  installPrivacy(plan);
  installProgramMenu(plan);
  registerTerminalRenderer(plan, TerminalView);
};
