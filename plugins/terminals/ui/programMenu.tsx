import { CircleStop, RotateCcw, Skull } from 'lucide-react';
import { isLive } from '@workspace/terminal/protocol';
import { ownedMenu, type MenuEntry } from '@workspace/ui/contextMenu';
import { closeCount, guardClose, holdFor, lostText, report } from '@host/actionContext';
import { t } from '@host/i18n';
import type { ResidentInstaller } from '@host/resident';
import { terms, registerTerminalPrograms } from '@host/terminals';
import { TerminalTabAgentIcon } from './TerminalTabAgentIcon';
import { otherTerminalsItem } from './unplaced';
import { startPaneRename, endTerminals } from './actions';
import { restartTerminal } from './restart';

export const installProgramMenu: ResidentInstaller = (plan) =>
  registerTerminalPrograms(plan, {
    menu: programEntries,
    unplaced: otherTerminalsItem,
    rename: startPaneRename,
    tabIcon: TerminalTabAgentIcon,
  });

// A held item belongs to the program visible when the menu opened.
function programEntries(m: string, pane: string, current: () => boolean): MenuEntry[] {
  const record = terms.terminal(m, pane);
  if (!record || !isLive(record)) return [];
  const what = lostText(closeCount(m, [pane]));
  const held = holdFor(m, [pane]) !== undefined;
  const same = terms.guardProgram(m, pane);
  const reviewed = guardClose(m, [pane]);
  return ownedMenu(
    [
      {
        label: t('terms.menu.interrupt'),
        icon: <CircleStop />,
        run: () => void terms.call(m, 'terminal.interrupt', { terminal: pane }).catch(report),
      },
      {
        label: t('terms.menu.endProgram'),
        icon: <Skull />,
        danger: true,
        hold: t('guard.ends', { what }),
        run: () => void endTerminals(m, [pane]),
      },
      {
        label: t('terms.menu.restartProgram'),
        icon: <RotateCcw />,
        danger: true,
        ...(held ? { hold: t('terms.guard.restarts', { what }) } : {}),
        run: () => void restartTerminal(m, pane, { held, current }),
      },
    ],
    () => current() && same() && reviewed([pane]),
  );
}
