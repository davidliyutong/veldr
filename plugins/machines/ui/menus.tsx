import { ArrowDown, ArrowUp, Copy, EyeOff, Pencil, Power, PowerOff, RotateCw, Settings, Square, Trash2, Wrench } from 'lucide-react';
import { captureMachine } from '@host/writeContext';
import { captureConnection, connectionOptions } from './connection';
import { actionMenuItem } from '@workspace/ui/ActionBar';
import { connectionActions, coreActions } from './connectionActions';
import { coreBusy } from './coreActivity';
import { machineActions } from './actions';
import { commandItem } from '@host/commands';
import { because, unless } from '@host/menu';
import { ownedMenu, type MenuEntry } from '@workspace/ui/contextMenu';
import { t, type MessageKey } from '@host/i18n';
import { conn } from '@host/connection';
import { pluginMenuEntries } from '@host/registry';
import { lastMachinePage, useStore } from '@host/windowState';
import { terms, unplacedProgramEntries } from '@host/terminals';
import { copyWithFeedback } from '@workspace/ui/toast';

/** A machine's menu in the sidebar, in the order of the other menus: what
 * it makes, its settings and name, its connection, terminal service and removal. */
export function machineMenu(m: string): MenuEntry[] {
  const s = useStore.getState();
  const st = s.machines[m];
  if (!st) return [];
  const target = captureMachine(m);
  const writable = captureConnection(st);
  const move = (by: -1 | 1) => () => {
    if (!writable()) return;
    const order = useStore.getState().order;
    const index = order.indexOf(m);
    if (index >= 0 && order[index + by]) void machineActions.moveMachine(m, by < 0 ? index - 1 : index + 2);
  };
  // A machine with a code (a target the hub refuses, the local machine
  // where no agent runs) is never connected: it can be renamed or removed
  // only.
  const usable = !st.code;
  const ready = usable && st.status === 'ready';
  const ssh = st.kind === 'ssh';
  const connection = connectionActions(st, { sshLogin: s.sshLogin, surface: 'menu' }).flatMap<MenuEntry>((item) => {
    if (item.id !== 'disable') return [actionMenuItem(item)];
    const core = coreActions(st, coreBusy(m));
    return [
      {
        label: t('machine.menu.troubleshooting'),
        icon: <Wrench />,
        submenu: [actionMenuItem(core.restart), actionMenuItem(core.start), 'sep', actionMenuItem(core.stop)],
      },
      actionMenuItem(item),
    ];
  });
  return ownedMenu(
    [
      commandItem('workspace.new', [{ kind: 'machine', m }]),
      'sep',
      // The machine's settings, on the page they showed last.
      { label: t('menu.machineSettings'), icon: <Settings />, run: () => s.openSettings({ machine: m, page: lastMachinePage(m) }) },
      { label: t('machine.menu.renameMachine'), icon: <Pencil />, run: () => machineActions.startRename(m) },
      ...(ssh
        ? [
            {
              label: t('machine.menu.copyTarget'),
              icon: <Copy />,
              ...unless(!st.target, because('machine.menu.disabled.noTarget')),
              run: () => void copyWithFeedback(st.target ?? ''),
            },
          ]
        : []),
      'sep',
      // Moving: among two machines or more.
      ...(s.order.length > 1
        ? [
            {
              label: t('menu.moveUp'),
              icon: <ArrowUp />,
              ...unless(s.order.indexOf(m) <= 0, because('menu.disabled.first')),
              run: move(-1),
            },
            {
              label: t('menu.moveDown'),
              icon: <ArrowDown />,
              ...unless(s.order.indexOf(m) >= s.order.length - 1, because('menu.disabled.last')),
              run: move(1),
            },
            'sep' as const,
          ]
        : []),
      ...connection,
      'sep',
      ...unplacedProgramEntries(m),
      ...pluginMenuEntries({ kind: 'machine', m }, { label: st.label ?? m, ready }),
      // A machine followed ("Show Terminals") and not the one shown can be
      // left again: its workspaces leave the sidebar, its terminals run on.
      ...(terms.isSubscribed(m) && s.machineId !== m
        ? [{ label: t('machine.menu.hideTerminals'), icon: <EyeOff />, run: () => machineActions.hideTerminals(m) }]
        : []),
      'sep',
      ...(ssh
        ? [{ label: t('machine.menu.removeMachine'), icon: <Trash2 />, danger: true, run: () => void machineActions.removeMachine(m) }]
        : []),
    ],
    target,
  );
}

/** The menu of several machines selected together: their connections
 * (enable, retry, disable; each item counting the machines it acts on)
 * and removing the SSH ones, asking once. */
export function machinesMenu(ids: string[]): MenuEntry[] {
  const s = useStore.getState();

  const list = ids.map((id) => s.machines[id]);
  if (!list.length || list.some((st) => !st)) return [];
  const checks = list.map(captureConnection);
  const options = list.map((st) => connectionOptions(st, s.sshLogin));
  const targets = (op: keyof (typeof options)[number]) => ids.filter((_, i) => options[i][op]);
  const off = targets('enable');
  const on = targets('disable');
  const active = targets('stop');
  const failed = targets('retry');
  const ssh = ids.filter((id) => s.machines[id].kind === 'ssh');
  const count = (n: number, one: MessageKey, many: MessageKey) => (n === 1 ? t(one) : t(many, { n }));
  return ownedMenu(
    [
      ...(active.length
        ? [
            {
              label: count(active.length, 'machine.sidebar.stop', 'machine.menu.stopMachines'),
              icon: <Square />,
              run: () => active.forEach((id) => conn.stop(id)),
            },
          ]
        : []),
      ...(failed.length
        ? [
            {
              label: count(failed.length, 'machine.sidebar.retry', 'machine.menu.retryMachines'),
              icon: <RotateCw />,
              run: () => failed.forEach((id) => conn.retry(id)),
            },
          ]
        : []),
      ...(off.length
        ? [
            {
              label: count(off.length, 'machine.menu.enableMachine', 'machine.menu.enableMachines'),
              icon: <Power />,
              run: () => void machineActions.setMachinesEnabled(off, true),
            },
          ]
        : []),
      ...(on.length
        ? [
            {
              label: count(on.length, 'machine.menu.disableMachine', 'machine.menu.disableMachines'),
              icon: <PowerOff />,
              run: () => void machineActions.setMachinesEnabled(on, false),
            },
          ]
        : []),
      'sep',
      ...(ssh.length
        ? [
            {
              label: count(ssh.length, 'machine.menu.removeMachine', 'machine.menu.removeMachines'),
              icon: <Trash2 />,
              danger: true,
              run: () => void machineActions.removeMachines(ssh),
            },
          ]
        : []),
    ],
    () => checks.every((current) => current()),
  );
}
