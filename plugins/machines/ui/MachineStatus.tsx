import { Copy, Square } from 'lucide-react';
import { connectionActions, coreActions } from './connectionActions';
import { t } from '@host/i18n';
import { backendText, failureText, isMachineRetrying, machineCodeText, machineStatusLabel, type MachineState } from '@host/machine';
import { useStore } from '@host/windowState';
import { useCoreBusy } from './coreActivity';
import { ActionBar } from '@workspace/ui/ActionBar';
import { HoverCard } from '@workspace/ui/HoverCard';
import { useTask } from '@workspace/ui/tasks';
import { copyWithFeedback } from '@workspace/ui/toast';
import { Tooltip } from '@workspace/ui/Tooltip';
import { IconButton, IconButtonSize } from '@workspace/ui/IconButton';
import { deployTaskId, DeployProgress } from './DeployProgress';

export function MachineStatus({ m, backendError }: { m: MachineState; backendError?: string }) {
  const sshLogin = useStore((s) => s.sshLogin);
  const deploying = !!useTask(deployTaskId(m.id));
  const busy = useCoreBusy(m.id);
  if (m.status === 'ready')
    return backendError ? (
      <Tooltip content={backendError}>
        <div className="machine-status">
          {backendText(backendError)}
          <ActionBar
            className="machine-status-actions"
            label={t('machine.sidebar.machineStatusActions')}
            items={[coreActions(m, busy).start]}
          />
        </div>
      </Tooltip>
    ) : null;
  const signIn = !m.code && m.status === 'auth_required' && m.kind === 'ssh';
  const available = connectionActions(m, { sshLogin, surface: 'sidebar' });
  const stop = available.find((a) => a.id === 'stop');
  const items = deploying ? available.filter((a) => a !== stop) : available;
  if (m.error && available.some((a) => a.id === 'retry'))
    items.push({
      id: 'copy',
      label: t('machine.sidebar.copyError'),
      kind: 'text',
      icon: Copy,
      priority: 0,
      onPress: () => void copyWithFeedback(m.error!),
    });
  return (
    <div className={`machine-status ms-${m.status}`}>
      {!deploying && <div className="ellipsis">{machineStatusLabel(m)}</div>}
      <DeployProgress
        m={m.id}
        action={
          deploying &&
          stop && (
            <IconButtonSize.Provider value="sm">
              <IconButton icon={Square} label={stop.label} data-deploy-stop="" onPress={stop.onPress!} />
            </IconButtonSize.Provider>
          )
        }
      />
      {isMachineRetrying(m) && <div className="small">{t('machine.retrying')}</div>}
      {m.code && <div className="small">{machineCodeText(m.code)}</div>}
      {m.failure && <div className="small">{failureText(m.failure)}</div>}
      {m.error && (
        <HoverCard
          label={t('machine.sidebar.errorCard')}
          title={t('machine.sidebar.errorCard')}
          placement="end top"
          content={<pre className="sidebar-error-full">{m.error}</pre>}
        >
          <button type="button" className="machine-error small ellipsis2" data-machine-error="">
            {m.error}
          </button>
        </HoverCard>
      )}
      {signIn && !sshLogin && <div className="small">{t('machine.sidebar.signInElsewhere')}</div>}
      {items.length > 0 && <ActionBar className="machine-status-actions" label={t('machine.sidebar.machineStatusActions')} items={items} />}
    </div>
  );
}
