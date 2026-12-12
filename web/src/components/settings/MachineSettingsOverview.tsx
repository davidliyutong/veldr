// A machine's overview settings page: rename in place, edit SSH target
// (atomically replaced with a fresh id; the hub host's ssh configuration's
// hosts are offered as one types, the kit's Combobox), connection state with
// its actions (an ActionBar: one line, what does not fit in its "⋯"), and
// terminal core troubleshooting. Every row is a SettingItem; a control the
// user cannot use says why (view only, the machine not connected, the
// terminal service busy).

import { useEffect, useState } from 'react';
import { Copy as CopyIcon, Server } from 'lucide-react';
import { actions } from '../../actions';
import { t } from '../../i18n';
import { errorText } from '../../lib/api';
import { conn } from '../../lib/conn';
import { forgetSecret, secretStatus, type SecretKind, type SecretStatus } from '../../lib/sshLogin';

import { confirmDialog } from '../../dialog';
import {
  backendText,
  coreVersion,
  failureText,
  isMachineAttempting,
  isMachineStoppedOrFailed,
  machineCodeText,
  machineStatusLabel,
  validTarget,
  type MachineState,
} from '../../lib/machine';
import { useStore } from '../../state/store';
import { hostDetail, loadHosts, matchHosts, type SSHHost } from '../../lib/sshHosts';
import { DeployProgress } from '../DeployProgress';
import { effectiveValue, stopEscape } from './helpers';
import {
  ActionBar,
  Badge,
  Combobox,
  copyWithFeedback,
  IconButton,
  since,
  StatusBadge,
  type ActionBarItem,
  type DisabledReason,
} from '../../ui';
import { MachinesLinks } from './MachinesArea';
import { SettingItem } from './SettingItem';

/** The secrets a status lists: a hub of an earlier release tells one. */
const savedSecrets = (st: SecretStatus): Array<{ kind: SecretKind; updated: string }> => st.secrets ?? (st.saved ? [st.saved] : []);

export interface MachineSettingsOverviewProps {
  m: MachineState;
  viewOnly: boolean;
  onReplaced: (id: string) => void;
}

/** The actions on a machine's connection its state offers (enable, sign
 * in, retry, stop, disable), for the status row's ActionBar; in view only
 * they show, unavailable, saying why. */
export function connectionActions(m: MachineState, viewOnly: boolean, sshLogin: boolean): ActionBarItem[] {
  const reason: DisabledReason | undefined = viewOnly ? 'viewOnly' : undefined;
  const stoppedOrFailed = isMachineStoppedOrFailed(m);
  const items: ActionBarItem[] = [];
  const add = (id: string, label: string, onPress: () => void, show: boolean) =>
    show && items.push({ id, label, kind: 'text', priority: 10 - items.length, disabledReason: reason, onPress });
  add('enable', t('menu.enableMachine'), () => void actions.setMachineEnabled(m.id, true), !m.code && m.status === 'disabled');
  add(
    'authenticate',
    t('sidebar.authenticate'),
    () => useStore.getState().openAuth(m.id),
    !m.code && m.status === 'auth_required' && m.kind === 'ssh' && sshLogin,
  );
  add('retry', t('sidebar.retry'), () => conn.retry(m.id), stoppedOrFailed);
  add('stop', t('sidebar.stop'), () => conn.stop(m.id), isMachineAttempting(m));
  add(
    'disable',
    t('menu.disableMachine'),
    () => void actions.setMachineEnabled(m.id, false),
    stoppedOrFailed || (!m.code && m.kind === 'ssh' && m.status === 'ready'),
  );
  return items;
}

/** A machine's page: its name (renamed in place), address (SSH targets replaced
 * atomically with a fresh id), connection and troubleshooting. */
export function MachineSettingsOverview({ m, viewOnly, onReplaced }: MachineSettingsOverviewProps) {
  const busy = useStore((s) => s.hcBusy[m.id] === true);
  const sshLogin = useStore((s) => s.sshLogin);
  const [name, setName] = useState(m.label);
  useEffect(() => setName(m.label), [m.label]);
  const [editingTarget, setEditingTarget] = useState(false);
  const [targetDraft, setTargetDraft] = useState(m.target ?? '');
  const [targetBad, setTargetBad] = useState(false);
  const [savingTarget, setSavingTarget] = useState(false);
  const [hosts, setHosts] = useState<SSHHost[]>([]);
  useEffect(() => {
    setEditingTarget(false);
    setTargetDraft(m.target ?? '');
    setTargetBad(false);
    setSavingTarget(false);
  }, [m.id, m.target]);
  useEffect(() => {
    if (!editingTarget) return;
    let live = true;
    void loadHosts().then((h) => live && setHosts(h));
    return () => {
      live = false;
    };
  }, [editingTarget]);
  const rename = () => {
    const v = name.trim();
    if (v && v !== m.label) void actions.renameMachine(m.id, v);
    else setName(m.label);
  };
  const startEditTarget = () => {
    setTargetDraft(m.target ?? '');
    setTargetBad(false);
    setSavingTarget(false);
    setEditingTarget(true);
  };
  const cancelEditTarget = () => {
    setEditingTarget(false);
    setTargetDraft(m.target ?? '');
    setTargetBad(false);
  };
  const saveTarget = async () => {
    if (savingTarget) return;
    const trimmed = targetDraft.trim();
    if (trimmed === (m.target ?? '')) {
      cancelEditTarget();
      return;
    }
    if (!validTarget(trimmed)) {
      setTargetBad(true);
      return;
    }
    setSavingTarget(true);
    const created = await actions.replaceMachineTarget(m.id, trimmed);
    setSavingTarget(false);
    if (created) {
      setEditingTarget(false);
      if (created.id !== m.id) onReplaced(created.id);
    }
  };
  const shownHosts = editingTarget ? matchHosts(hosts, targetDraft) : [];
  // Why the terminal service's actions cannot run now.
  const coreReason: DisabledReason | undefined = viewOnly ? 'viewOnly' : m.status !== 'ready' ? 'offline' : busy ? 'running' : undefined;
  const connection = connectionActions(m, viewOnly, sshLogin);
  const editing = m.kind === 'ssh' && !viewOnly && editingTarget;
  return (
    <section className="settings-section">
      <h2 className="settings-page-title">{m.label}</h2>
      <MachinesLinks here="one" machine={m.id} />
      <SettingItem
        data-row="name"
        title={t('settings.machine.name')}
        control={
          !viewOnly ? (
            <input
              className="settings-input"
              value={name}
              aria-label={t('settings.machine.name')}
              spellCheck={false}
              onChange={(e) => setName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') rename();
                if (e.key === 'Escape') {
                  stopEscape(e);
                  setName(m.label);
                }
              }}
              onBlur={rename}
            />
          ) : (
            <span>{m.label}</span>
          )
        }
      />
      <SettingItem
        data-row="target"
        title={t(m.kind === 'local' ? 'settings.machine.host' : 'settings.machine.target')}
        description={!editing && m.platform ? m.platform : undefined}
        control={
          !editing && (
            <>
              <code className="ellipsis">{m.kind === 'local' ? (m.info?.hostname ?? m.label) : (m.target ?? m.label)}</code>
              {m.kind === 'ssh' && m.target && (
                <IconButton icon={CopyIcon} label={t('menu.copyTarget')} onPress={() => void copyWithFeedback(m.target!)} />
              )}
              {m.kind === 'ssh' && !viewOnly && (
                <button type="button" data-edit-target="" onClick={startEditTarget}>
                  {t('settings.machine.editTarget')}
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
                aria-label={t('settings.machine.target')}
                value={targetDraft}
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
                onChange={(v) => {
                  setTargetDraft(v);
                  setTargetBad(false);
                }}
                onPick={(alias) => {
                  setTargetDraft(alias);
                  setTargetBad(false);
                }}
                // Typed in, Tab completes the first host that matches.
                tabPick={() => (targetDraft.trim() ? shownHosts[0]?.alias : undefined)}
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
                disabled={savingTarget || !targetDraft.trim() || targetDraft.trim() === (m.target ?? '')}
                onClick={() => void saveTarget()}
              >
                {t('settings.machine.saveTarget')}
              </button>
              <button type="button" disabled={savingTarget} onClick={cancelEditTarget}>
                {t('dialog.cancel')}
              </button>
            </div>
          )
        }
      >
        {editing && targetBad && <div className="error small">{t('addMachine.badTarget')}</div>}
      </SettingItem>
      <SettingItem
        data-row="status"
        title={t('settings.machine.status')}
        description={
          <span className="machine-page-status">
            <span className={`mstatus ms-${m.status}`} />
            <span>{machineStatusLabel(m)}</span>
            {m.status === 'error' && m.retrying && <span className="muted small">{t('machine.retrying')}</span>}
          </span>
        }
        control={connection.length > 0 && <ActionBar label={t('settings.machine.status')} items={connection} />}
        wide={m.status === 'connecting' && m.deploy && <DeployProgress m={m.id} />}
      >
        {m.code && <div className="setting-desc">{machineCodeText(m.code)}</div>}
        {m.failure && <div className="setting-desc">{failureText(m.failure)}</div>}
        {m.error && <div className="setting-desc">{m.error}</div>}
      </SettingItem>
      {m.kind === 'ssh' && !viewOnly && !m.code && sshLogin && <SecretRow m={m} />}
      {(m.status === 'ready' || m.hc) && !m.code && <CoreRow m={m} />}
      {!m.code && (
        <>
          <h4 className="settings-group">{t('menu.troubleshooting')}</h4>
          <SettingItem
            data-row="troubleshooting"
            title={t('settings.machine.core')}
            description={t('settings.machine.troubleshootingDesc')}
            control={
              <ActionBar
                label={t('menu.troubleshooting')}
                items={[
                  {
                    id: 'restart',
                    label: t('menu.restartCore'),
                    kind: 'text',
                    priority: 3,
                    disabledReason: coreReason,
                    onPress: () => void actions.terminalCore(m.id, 'restart'),
                  },
                  {
                    id: 'start',
                    label: t('menu.startCore'),
                    kind: 'text',
                    priority: 2,
                    disabledReason: coreReason,
                    onPress: () => void actions.terminalCore(m.id, 'start'),
                  },
                  {
                    id: 'stop',
                    label: t('menu.stopCore'),
                    kind: 'text',
                    priority: 1,
                    danger: true,
                    disabledReason: coreReason,
                    onPress: () => void actions.terminalCore(m.id, 'stop'),
                  },
                ]}
              />
            }
          />
        </>
      )}
      {/* An ssh machine is removed here too, as from its menu (which asks first). */}
      {!viewOnly && !m.code && m.kind === 'ssh' && (
        <SettingItem
          data-machine-remove=""
          title={t('settings.machine.remove')}
          description={t('settings.machine.removeDesc')}
          control={
            <button type="button" className="danger-text" onClick={() => void actions.removeMachine(m.id)}>
              {t('menu.removeMachine')}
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
  const [st, setSt] = useState<SecretStatus>();
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let live = true;
    void secretStatus(m.id).then(
      (s) => live && setSt(s),
      () => live && setSt(undefined),
    );
    return () => {
      live = false;
    };
  }, [m.id, m.status]);
  if (!st) return null;
  const list = savedSecrets(st);
  // One of several kept (hubs of this release keep one per kind), else all.
  const forget = async (kind?: SecretKind) => {
    const machine = m.label;
    const ok = await confirmDialog({
      title: t('settings.machine.secret.forgetTitle', { machine }),
      message: t('settings.machine.secret.forgetMessage'),
      confirm: t('settings.machine.secret.forget'),
      danger: true,
    });
    if (!ok) return;
    setBusy(true);
    try {
      await (kind ? forgetSecret(m.id, kind) : forgetSecret(m.id));
      setSt((cur) => {
        if (!cur) return cur;
        const secrets = kind ? savedSecrets(cur).filter((x) => x.kind !== kind) : [];
        return { ...cur, secrets, saved: secrets[0] ?? null };
      });
      useStore.getState().toast(t('settings.machine.secret.forgotten', { machine }));
    } catch (e) {
      useStore.getState().toast(errorText(e), undefined, undefined, 'error');
    } finally {
      setBusy(false);
    }
  };
  return (
    <SettingItem
      data-row="ssh-secret"
      data-saved={list.map((x) => x.kind).join(' ')}
      title={t('settings.machine.secret')}
      description={!list.length ? t('settings.machine.secret.none') : undefined}
      wide={
        list.length > 0 && (
          <>
            {list.map((x) => {
              const at = Date.parse(x.updated);
              return (
                <div key={x.kind} className="machine-secret" data-secret={x.kind}>
                  <Badge tone="neutral">{t(`settings.machine.secret.${x.kind}`)}</Badge>
                  {Number.isFinite(at) && <span className="muted small">{since(at)}</span>}
                  <button
                    type="button"
                    className="danger-text"
                    disabled={busy}
                    onClick={() => void forget(st.secrets ? x.kind : undefined)}
                  >
                    {t('settings.machine.secret.forget')}
                  </button>
                </div>
              );
            })}
            {st.vault === 'locked' && <div className="setting-desc">{t('settings.machine.secret.locked')}</div>}
            {(st.vault === 'off' || st.vault === 'unavailable') && <div className="setting-desc">{t('settings.machine.secret.off')}</div>}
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
      title={t('settings.machine.core')}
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
