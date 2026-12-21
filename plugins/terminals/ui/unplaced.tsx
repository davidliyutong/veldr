import { SquareTerminal, X } from 'lucide-react';
import { closeCount, guardClose, lostText } from '@host/actionContext';
import { terminalTitle } from '@host/machine';
import { terms, useTerms } from '@host/terminals';
import { useStore } from '@host/windowState';
import { t } from '@host/i18n';
import * as L from '@host/layout';
import { isLive } from '@workspace/terminal/protocol';
import type { MenuEntry } from '@workspace/ui/contextMenu';
import { endTerminals } from './actions';

/** The terminals of a machine that are in no pane (started outside this
 * UI, or left by a window that could not end them) and are not about to
 * end with a closed pane: nothing else lists them. */
function otherTerminals(m: string): string[] {
  const layout = terms.layout(m);
  if (!layout) return [];
  return (
    Object.values(useTerms.getState().machines[m]?.terminals ?? {})
      // The product's own hidden terminals never reach this page: the hub's
      // terminal protocol leaves them out.
      .filter((r) => isLive(r) && L.unplaced(layout, r.address) && terms.closingAt(m, r.address) === undefined)
      .map((r) => r.address)
  );
}

/** A machine's terminals in no pane: each opens in a tab (where it can be
 * closed as any other), and all of them end together when held. */
export function otherTerminalsItem(m: string): MenuEntry[] {
  const list = otherTerminals(m);
  if (!list.length) return [];
  const reviewed = guardClose(m, list);
  const currentPrograms = list.map((a) => terms.guardProgram(m, a));
  return [
    {
      label: t('terms.menu.otherTerminals', { n: list.length }),
      icon: <SquareTerminal />,
      submenu: [
        ...list.map((a, i) => ({
          label: terminalTitle(terms.terminal(m, a), a),
          keywords: terms.directory(m, a),
          icon: <SquareTerminal />,
          run: () => {
            if (!currentPrograms[i]() || !otherTerminals(m).includes(a)) return;
            useStore.getState().selectMachine(m);
            terms.mutate(m, (l) => L.openTerminal(l, a));
          },
        })),
        'sep',
        {
          label: t('terms.menu.endOtherTerminals', { n: list.length }),
          icon: <X />,
          danger: true,
          hold: t('guard.ends', { what: lostText(closeCount(m, list)) }),
          run: () => {
            const current = new Set(otherTerminals(m));
            if (reviewed(list) && list.every((a, i) => current.has(a) && currentPrograms[i]())) void endTerminals(m, list);
          },
        },
      ] as MenuEntry[],
    },
  ];
}
