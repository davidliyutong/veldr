// A machine's overview settings page: rename in place, edit SSH target
// (atomically replaced with a fresh id; the hub host's ssh configuration's
// hosts are offered as one types, the kit's Combobox), connection state with
// its actions (an ActionBar: one line, what does not fit in its "⋯"), and
// terminal core troubleshooting. Every row is a SettingItem; a control the
// user cannot use says why (the machine not connected, the
// terminal service busy).

import { useSshList } from './useSshList';
import { useCallback, useEffect, useState } from 'react';
import { Copy as CopyIcon, Server } from 'lucide-react';
import { useCoreBusy } from './coreActivity';
import { machineActions } from './actions';
import { t } from '@host/i18n';
import { connectionActions, coreActions } from './connectionActions';
import { forgetSecret, secretStatus, type SecretKind } from './sshLogin';

import {
  backendText,
  coreVersion,
  failureText,
  isMachineRetrying,
  machineCodeText,
  machineStatusLabel,
  validTarget,
  type MachineState,
} from '@host/machine';
import { useStore } from '@host/windowState';
import { hostDetail, loadHosts, matchHosts, type SSHHost } from './sshHosts';
import { CoreInventory } from './CoreInventory';
import { DeployProgress } from './DeployProgress';
import { effectiveValue, stopEscape } from '@host/settingLabels';
import { ActionBar, Badge, Combobox, copyWithFeedback, IconButton, since, StatusBadge } from '@workspace/ui';
import { MachinesLinks } from './MachinesArea';
import { SettingItem } from '@host/settingItem';

export interface MachineSettingsOverviewProps {
  m: MachineState;

  onReplaced: (id: string) => void;
}

// A live update during editing must not change the name the user started from.
function MachineName({ machine }: { machine: MachineState }) {
  const [draft, setDraft] = useState<{ before: string; after: string }>();
  const commit = () => {
    if (!draft) return;
    setDraft(undefined);
    void machineActions.renameMachine(machine.id, draft.before, draft.after);
  };
  return (
    <input
      className="settings-input"
      value={draft?.after ?? machine.label}
      aria-label={t('settings.machines.machine.name')}
      spellCheck={false}
      onChange={(e) => setDraft({ before: draft?.before ?? machine.label, after: e.target.value })}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing) return;
        if (e.key === 'Enter') commit();
        if (e.key === 'Escape') {
          stopEscape(e);
          setDraft(undefined);
        }
      }}
      onBlur={commit}
    />
  );
}

type TargetEdit = { kind: 'closed' } | { kind: 'editing' | 'invalid'; draft: string } | { kind: 'saving'; draft: string; value: string };

function submitTarget(draft: string, before: string): TargetEdit {
  const next = draft.trim();
  if (next === before) return { kind: 'closed' };
  return validTarget(next) ? { kind: 'saving', draft, value: next } : { kind: 'invalid', draft };
}

function MachineTarget({ m, onReplaced }: MachineSettingsOverviewProps) {
  const [target, setTarget] = useState<TargetEdit>({ kind: 'closed' });
  const editing = target.kind !== 'closed';
  const savingTarget = target.kind === 'saving';
  const [hosts, setHosts] = useState<SSHHost[]>([]);
  useEffect(() => {
    if (!editing) return;
    let live = true;
    void loadHosts().then((h) => live && setHosts(h));
    return () => {
      live = false;
    };
  }, [editing]);
  const changeTarget = (draft: string) => setTarget({ kind: 'editing', draft });
  const cancelEditTarget = () => setTarget({ kind: 'closed' });
  const saveTarget = async () => {
    if (!editing || savingTarget) return;
    const next = submitTarget(target.draft, m.target ?? '');
    setTarget(next);
    if (next.kind !== 'saving') return;
    const { settingsTab } = useStore.getState();
    const created = await machineActions.replaceMachineTarget(m.id, next.value);
    setTarget(created ? { kind: 'closed' } : { kind: 'editing', draft: next.draft });
    // The machine stream can remove this row before HTTP replies. Only
    // the settings visit that submitted the replacement may follow it.
    if (created && created.id !== m.id && settingsTab?.view.machine === m.id && useStore.getState().settingsTab === settingsTab)
      onReplaced(created.id);
  };
  const shownHosts = editing ? matchHosts(hosts, target.draft) : [];
  return (
    <SettingItem
      data-row="target"
      title={t(m.kind === 'local' ? 'settings.machines.machine.host' : 'settings.machines.machine.target')}
      description={!editing && m.platform ? m.platform : undefined}
      control={
        !editing && (
          <>
            <code className="ellipsis">{m.kind === 'local' ? (m.info?.hostname ?? m.label) : (m.target ?? m.label)}</code>
            {m.kind === 'ssh' && m.target && (
              <IconButton icon={CopyIcon} label={t('machine.menu.copyTarget')} onPress={() => void copyWithFeedback(m.target!)} />
            )}
            {m.kind === 'ssh' && (
              <button type="button" data-edit-target="" onClick={() => changeTarget(m.target ?? '')}>
                {t('settings.machines.machine.editTarget')}
              </button>
            )}
          </>
        )
      }
      wide={
        editing && (
          <div className="machine-target-edit">
            <Combobox<string>
              autoFocus
              className="machine-target-field"
              inputClassName="settings-input"
              spellCheck={false}
              autoCapitalize="off"
              autoCorrect="off"
              aria-label={t('settings.machines.machine.target')}
              value={target.draft}
              placeholder={t('addMachine.targetPlaceholder')}
              disabled={savingTarget}
              caption={t('addMachine.fromConfig')}
              label={t('addMachine.fromConfig')}
              items={shownHosts.map((h) => ({
                value: h.alias,
                label: h.alias,
                description: hostDetail(h) || undefined,
                icon: <Server />,
              }))}
              onChange={changeTarget}
              onPick={changeTarget}
              // Typed in, Tab completes the first host that matches.
              tabPick={() => (target.draft.trim() ? shownHosts[0]?.alias : undefined)}
              onEnter={() => void saveTarget()}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  stopEscape(e);
                  cancelEditTarget();
                }
              }}
            />
            <button
              type="button"
              className="primary"
              disabled={savingTarget || !target.draft.trim() || target.draft.trim() === (m.target ?? '')}
              onClick={() => void saveTarget()}
            >
              {t('settings.machines.machine.saveTarget')}
            </button>
            <button type="button" disabled={savingTarget} onClick={cancelEditTarget}>
              {t('dialog.cancel')}
            </button>
          </div>
        )
      }
    >
      {target.kind === 'invalid' && <div className="error small">{t('addMachine.badTarget')}</div>}
    </SettingItem>
  );
}

/** A machine's page: its name (renamed in place), address (SSH targets replaced
 * atomically with a fresh id), connection and troubleshooting. */
export function MachineSettingsOverview({ m, onReplaced }: MachineSettingsOverviewProps) {
  const busy = useCoreBusy(m.id);
  const sshLogin = useStore((s) => s.sshLogin);
  const connection = connectionActions(m, { sshLogin });
  return (
    <section key={m.id} className="settings-section">
      <h2 className="settings-page-title">{m.label}</h2>
      <MachinesLinks here="one" machine={m.id} />
      <SettingItem data-row="name" title={t('settings.machines.machine.name')} control={<MachineName machine={m} />} />
      <MachineTarget key={m.target} m={m} onReplaced={onReplaced} />
      <SettingItem
        data-row="status"
        title={t('settings.machines.machine.status')}
        description={
          <span className="machine-page-status">
            <span className={`mstatus ms-${m.status}`} />
            <span>{machineStatusLabel(m)}</span>
            {isMachineRetrying(m) && <span className="muted small">{t('machine.retrying')}</span>}
          </span>
        }
        control={connection.length > 0 && <ActionBar label={t('settings.machines.machine.status')} items={connection} />}
        wide={m.status === 'connecting' && m.deploy && <DeployProgress m={m.id} />}
      >
        {m.code && <div className="setting-desc">{machineCodeText(m.code)}</div>}
        {m.failure && <div className="setting-desc">{failureText(m.failure)}</div>}
        {m.error && <div className="setting-desc">{m.error}</div>}
      </SettingItem>
      {m.kind === 'ssh' && !m.code && sshLogin && <SecretRow m={m} />}
      {(m.status === 'ready' || m.hc) && !m.code && <CoreRow m={m} />}
      {!m.code && <CoreInventory machine={m} busy={busy} />}
      {!m.code && (
        <>
          <h4 className="settings-group">{t('machine.menu.troubleshooting')}</h4>
          <SettingItem
            data-row="troubleshooting"
            title={t('settings.machines.machine.core')}
            description={t('settings.machines.machine.troubleshootingDesc')}
            control={
              <ActionBar
                label={t('machine.menu.troubleshooting')}
                items={Object.values(coreActions(m, busy)).map(({ icon, ...item }) => item)}
              />
            }
          />
        </>
      )}
      {/* An ssh machine is removed here too, as from its menu (which asks first). */}
      {!m.code && m.kind === 'ssh' && (
        <SettingItem
          data-machine-remove=""
          title={t('settings.machines.machine.remove')}
          description={t('settings.machines.machine.removeDesc')}
          control={
            <button type="button" className="danger-text" onClick={() => void machineActions.removeMachine(m.id)}>
              {t('machine.menu.removeMachine')}
            </button>
          }
        />
      )}
    </section>
  );
}

/** The ssh sign-in the user had the hub remember for the machine (kept
 * sealed in the Variable Vault, never shown): which kind and since when,
 * with Forget; and why the hub does not use it now when the vault is
 * locked or off. Read again whenever the machine's connection changes
 * (a sign-in saves one, a refused one is forgotten). */
function SecretRow({ m }: { m: MachineState }) {
  const read = useCallback((signal: AbortSignal) => secretStatus(m.id, signal), [m.id]);
  const { state, remove } = useSshList(read, m.id);
  if (!('data' in state)) return null;
  const { secrets: list, vault } = state.data;
  const machine = m.label;
  const forget = (kind: SecretKind) =>
    remove(
      {
        title: t('settings.machines.machine.secret.forgetTitle', { machine }),
        message: t('settings.machines.machine.secret.forgetMessage'),
        confirm: t('settings.machines.machine.secret.forget'),
      },
      async (data) => {
        await forgetSecret(m.id, kind);
        return {
          ...data,
          secrets: data.secrets.filter((x) => x.kind !== kind),
        };
      },
      t('settings.machines.machine.secret.forgotten', { machine }),
    );
  return (
    <SettingItem
      data-row="ssh-secret"
      data-saved={list.map((x) => x.kind).join(' ')}
      title={t('settings.machines.machine.secret')}
      description={!list.length ? t('settings.machines.machine.secret.none') : undefined}
      wide={
        list.length > 0 && (
          <>
            {list.map((x) => {
              const at = Date.parse(x.updated);
              return (
                <div key={x.kind} className="machine-secret" data-secret={x.kind}>
                  <Badge tone="neutral">{t(`settings.machines.machine.secret.${x.kind}`)}</Badge>
                  {Number.isFinite(at) && <span className="muted small">{since(at)}</span>}
                  <button type="button" className="danger-text" disabled={state.kind === 'removing'} onClick={() => void forget(x.kind)}>
                    {t('settings.machines.machine.secret.forget')}
                  </button>
                </div>
              );
            })}
            {vault === 'locked' && <div className="setting-desc">{t('settings.machines.machine.secret.locked')}</div>}
            {(vault === 'off' || vault === 'unavailable') && (
              <div className="setting-desc">{t('settings.machines.machine.secret.off')}</div>
            )}
          </>
        )
      }
    />
  );
}

/** Which terminal service the machine runs, its version and state, and
 * whether its setting asks for another (applied once it is stopped and
 * started again). */
/** The machines feature's setting of the core to start (terminals/settings.ts). */
const TERMINAL_CORE = 'machines.terminalCore';

function CoreRow({ m }: { m: MachineState }) {
  const hc = m.hc;
  const kind = hc?.kind;
  const wanted = effectiveValue(TERMINAL_CORE, m.id);
  const pending = !!kind && (wanted === 'internal' || wanted === 'herdr-core') && wanted !== kind;
  const state = hc?.state;
  const status = state === 'ready' ? 'running' : state === 'error' ? 'error' : state === 'starting' ? 'busy' : 'stopped';
  const errCode = hc?.error?.code || hc?.code || '';
  const errDetail = hc?.error?.detail || '';
  return (
    <SettingItem
      data-row="core"
      title={t('settings.machines.machine.core')}
      control={
        <>
          {kind && (
            <Badge tone="neutral" data-kind={kind}>
              {t(kind === 'internal' ? 'core.kind.internal' : 'core.kind.herdrCore')}
            </Badge>
          )}
          {hc?.version && <span className="muted small">{coreVersion(hc.version)}</span>}
          <StatusBadge status={status}>{t(state ? `core.state.${state}` : 'core.state.idle')}</StatusBadge>
        </>
      }
    >
      {state === 'error' && errCode && (
        <div className="setting-desc error" data-core-error={errCode}>
          {backendText(errCode)}
        </div>
      )}
      {state === 'error' && errDetail && (
        <details className="setting-desc small" data-core-detail="">
          <summary>{t('core.technicalDetails')}</summary>
          <pre className="small">{errDetail}</pre>
        </details>
      )}
      {pending && (
        <div className="setting-desc">
          {t('core.pending')} {/* The setting that asks for it, one click away. */}
          <button
            type="button"
            className="link"
            data-core-setting=""
            onClick={() => useStore.getState().openSettings({ page: 'machines', machine: m.id, row: TERMINAL_CORE })}
          >
            {t('core.pendingSetting')}
          </button>
        </div>
      )}
      {kind === 'herdr-core' && <div className="setting-desc">{t('core.fallbackNote')}</div>}
    </SettingItem>
  );
}
