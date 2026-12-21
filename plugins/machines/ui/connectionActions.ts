import { KeyRound, Play, Power, PowerOff, RotateCw, Square } from 'lucide-react';
import type { ActionBarItem, DisabledReason } from '@workspace/ui';
import { conn } from '@host/connection';
import { t } from '@host/i18n';
import type { MachineState } from '@host/machine';
import { useStore } from '@host/windowState';
import { openLogin } from './dialogState';
import { machineActions } from './actions';
import { captureConnection, connectionOptions } from './connection';

export function connectionActions(
  m: MachineState,
  { sshLogin, surface = 'settings' }: { sshLogin: boolean; surface?: 'menu' | 'sidebar' | 'settings' },
): ActionBarItem[] {
  const menu = surface === 'menu';
  const options = connectionOptions(m, sshLogin);
  const current = captureConnection(m);
  const items: ActionBarItem[] = [];
  const add = (id: keyof typeof options, label: string, icon: ActionBarItem['icon'], run: () => void) => {
    if (!options[id]) return;
    items.push({
      id,
      label,
      kind: 'text',
      icon: surface === 'settings' ? undefined : icon,
      priority: 10 - items.length,
      onPress: () => {
        if (current() && (id !== 'authenticate' || useStore.getState().sshLogin)) run();
      },
    });
  };
  add('enable', t('machine.menu.enableMachine'), Power, () => void machineActions.setMachineEnabled(m.id, true));
  add('authenticate', t('machine.sidebar.authenticate'), KeyRound, () => openLogin(m.id));
  const stop = () => add('stop', t('machine.sidebar.stop'), Square, () => conn.stop(m.id));
  if (menu) stop();
  add('retry', t('machine.sidebar.retry'), RotateCw, () => conn.retry(m.id));
  if (!menu) stop();
  if (menu || options.retry || (m.kind === 'ssh' && m.status === 'ready'))
    add(
      'disable',
      t(surface === 'sidebar' ? 'machine.sidebar.disable' : 'machine.menu.disableMachine'),
      PowerOff,
      () => void machineActions.setMachineEnabled(m.id, false),
    );
  return items;
}

// The menu, recovery button and settings page share one order and one
// availability decision. Settings shows the labels without icons.
export function coreActions(m: MachineState, busy: boolean) {
  const disabledReason: DisabledReason | undefined =
    m.status !== 'ready' || m.code ? 'offline' : busy ? { text: t('machine.menu.disabled.coreBusy') } : undefined;
  const current = captureConnection(m);
  const action = (id: 'restart' | 'start' | 'stop', label: string, icon: typeof Play, priority: number) => ({
    id,
    label,
    icon,
    priority,
    kind: 'text' as const,
    danger: id === 'stop',
    disabledReason,
    onPress: () => {
      if (!disabledReason && current()) void machineActions.terminalCore(m.id, id);
    },
  });
  return {
    restart: action('restart', t('menu.restartCore'), RotateCw, 3),
    start: action('start', t('machine.menu.startCore'), Play, 2),
    stop: action('stop', t('machine.menu.stopCore'), Square, 1),
  };
}
