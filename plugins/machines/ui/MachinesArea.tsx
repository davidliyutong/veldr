// The pages about machines read as one area (docs/features/13): Settings ›
// Machines (what every machine uses), a machine's own page in its scope
// (its overview, and its own values on the other pages) and Machine
// Differences (every value some machine has of its own). Each starts with
// links to the others.

import { useShallow } from 'zustand/react/shallow';
import { openMenu } from '@workspace/ui/contextMenu';
import { t } from '@host/i18n';
import { machineScoped, useSettings } from '@host/settings';
import { useStore } from '@host/windowState';

import { MACHINE_DIFF_PAGE, MACHINES_PAGE } from './pages';
export { MACHINE_DIFF_PAGE, MACHINES_PAGE };

/** Where a link of the area goes from: the page it is on. */
export type MachinesPlace = 'all' | 'one' | 'diff';

/** The links of the machines' area, but to the page it is on. */
export function MachinesLinks({ here, machine }: { here: MachinesPlace; machine?: string }) {
  const machines = useStore(useShallow((s) => s.order.map((id) => s.machines[id]).filter(Boolean)));
  const defs = useSettings((s) => s.defs);
  // The machines that can have values of their own.
  const scoped = machines.filter((m) => defs.some((d) => machineScoped(d, m)));
  const open = useStore((s) => s.openSettings);
  return (
    <nav className="settings-crosslinks small" aria-label={t('settings.machines.area')} data-machines-links={here}>
      <span className="muted">{t('settings.machines.links')}</span>
      {here !== 'all' && (
        <button type="button" className="link" data-link="all" onClick={() => open({ page: MACHINES_PAGE })}>
          {t('settings.machines.all')}
        </button>
      )}
      {scoped.length > 0 && (here !== 'one' || scoped.length > 1) && (
        <button
          type="button"
          className="link"
          data-link="one"
          onClick={(e) =>
            openMenu(
              e,
              scoped.filter((m) => m.id !== machine).map((m) => ({ label: m.label, run: () => open({ machine: m.id }) })),
            )
          }
        >
          {t(here === 'one' ? 'settings.machines.other' : 'settings.machines.one')}
        </button>
      )}
      {here !== 'diff' && machines.length > 1 && (
        <button type="button" className="link" data-link="diff" onClick={() => open({ page: MACHINE_DIFF_PAGE })}>
          {t('settings.machines.diff.title')}
        </button>
      )}
    </nav>
  );
}
