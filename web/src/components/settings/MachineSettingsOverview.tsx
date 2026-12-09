// A machine's overview settings page: rename in place, edit SSH target
// (atomically replaced with a fresh id), connection state/actions, and
// terminal core troubleshooting.

import { useEffect, useState } from 'react';
import { Copy as CopyIcon, Server } from 'lucide-react';
import { actions } from '../../actions';
import { t } from '../../i18n';
import { errorText } from '../../lib/api';
import { conn } from '../../lib/conn';
import { forgetSecret, secretStatus, type SecretKind, type SecretStatus } from '../../lib/sshLogin';

import { confirmDialog } from '../../dialog';
import {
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
import { hostDetail, loadHosts, matchHosts, type SSHHost } from '../AddMachineDialog';
import { DeployProgress } from '../DeployProgress';
import { effectiveValue, stopEscape } from './helpers';
import { Badge, since, StatusBadge } from '../../ui';
import { MachinesLinks } from './MachinesArea';

/** The secrets a status lists: a hub of an earlier release tells one. */
const savedSecrets = (st: SecretStatus): Array<{ kind: SecretKind; updated: string }> => st.secrets ?? (st.saved ? [st.saved] : []);

export interface MachineSettingsOverviewProps {
  m: MachineState;
  viewOnly: boolean;
  onReplaced: (id: string) => void;
}

/** A machine's page: its name (renamed in place), address (SSH targets replaced
 * atomically with a fresh id), connection and troubleshooting. */
export function MachineSettingsOverview({ m, viewOnly, onReplaced }: MachineSettingsOverviewProps) {
  const busy = useStore((s) => s.hcBusy[m.id] === true);
  const sshLogin = useStore((s) => s.sshLogin);
  const usable = m.status === 'ready' && !viewOnly;
  const [name, setName] = useState(m.label);
  useEffect(() => setName(m.label), [m.label]);
  const [editingTarget, setEditingTarget] = useState(false);
  const [targetDraft, setTargetDraft] = useState(m.target ?? '');
  const [targetBad, setTargetBad] = useState(false);
  const [savingTarget, setSavingTarget] = useState(false);
  const [hosts, setHosts] = useState<SSHHost[]>([]);
  const [listed, setListed] = useState(false);
  const [sel, setSel] = useState(-1);
  const [focused, setFocused] = useState(false);
  useEffect(() => {
    setEditingTarget(false);
    setTargetDraft(m.target ?? '');
    setTargetBad(false);
    setSavingTarget(false);
    setListed(false);
    setSel(-1);
    setFocused(false);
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
    setListed(true);
    setSel(-1);
    setFocused(true);
  };
  const cancelEditTarget = () => {
    setEditingTarget(false);
    setTargetDraft(m.target ?? '');
    setTargetBad(false);
    setListed(false);
    setSel(-1);
  };
  const pickHost = (h: SSHHost) => {
    setTargetDraft(h.alias);
    setTargetBad(false);
    setListed(false);
    setSel(-1);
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
  const shownHosts = editingTarget && listed && focused ? matchHosts(hosts, targetDraft) : [];
  const attempting = isMachineAttempting(m);
  const stoppedOrFailed = isMachineStoppedOrFailed(m);
  return (
    <section className="settings-section">
      <h2 className="settings-page-title">{m.label}</h2>
      <MachinesLinks here="one" machine={m.id} />
      <div className="setting">
        <div className="setting-head">
          <span className="setting-title">{t('settings.machine.name')}</span>
        </div>
        <div className="setting-control row-gap">
          {!viewOnly ? (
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
          )}
        </div>
      </div>
      <div className="setting">
        <div className="setting-head">
          <span className="setting-title">{t(m.kind === 'local' ? 'settings.machine.host' : 'settings.machine.target')}</span>
        </div>
        {m.kind === 'ssh' && !viewOnly && editingTarget ? (
          <>
            <div className="setting-control row-gap">
              <input
                autoFocus
                className="settings-input"
                value={targetDraft}
                aria-label={t('settings.machine.target')}
                placeholder={t('addMachine.targetPlaceholder')}
                spellCheck={false}
                autoCapitalize="off"
                autoCorrect="off"
                role="combobox"
                aria-expanded={shownHosts.length > 0}
                aria-controls="settings-ssh-hosts"
                aria-autocomplete="list"
                disabled={savingTarget}
                onChange={(e) => {
                  setTargetDraft(e.target.value);
                  setTargetBad(false);
                  setListed(true);
                  setSel(-1);
                }}
                onFocus={() => setFocused(true)}
                onBlur={() => setFocused(false)}
                onKeyDown={(e) => {
                  if (e.key === 'ArrowDown' && shownHosts.length) {
                    e.preventDefault();
                    setSel((sel + 1) % shownHosts.length);
                  } else if (e.key === 'ArrowUp' && shownHosts.length) {
                    e.preventDefault();
                    setSel((sel - 1 + shownHosts.length) % shownHosts.length);
                  } else if (e.key === 'Tab' && !e.shiftKey && shownHosts.length && (sel >= 0 || targetDraft.trim())) {
                    e.preventDefault();
                    pickHost(shownHosts[Math.max(sel, 0)]);
                  } else if (e.key === 'Enter' && sel >= 0 && shownHosts[sel]) {
                    e.preventDefault();
                    pickHost(shownHosts[sel]);
                  } else if (e.key === 'Enter') {
                    e.preventDefault();
                    void saveTarget();
                  } else if (e.key === 'Escape') {
                    stopEscape(e);
                    cancelEditTarget();
                  }
                }}
              />
              <button
                className="primary"
                disabled={savingTarget || !targetDraft.trim() || targetDraft.trim() === (m.target ?? '')}
                onClick={() => void saveTarget()}
              >
                {t('settings.machine.saveTarget')}
              </button>
              <button disabled={savingTarget} onClick={cancelEditTarget}>
                {t('dialog.cancel')}
              </button>
            </div>
            {shownHosts.length > 0 && (
              <div
                className="dir-suggestions ssh-hosts settings-ssh-hosts"
                id="settings-ssh-hosts"
                role="listbox"
                aria-label={t('addMachine.fromConfig')}
              >
                <div className="ssh-hosts-caption muted small">{t('addMachine.fromConfig')}</div>
                {shownHosts.map((h, i) => (
                  <div
                    key={h.alias}
                    role="option"
                    aria-selected={i === sel}
                    className={`dir-suggestion ${i === sel ? 'sel' : ''}`}
                    onMouseDown={(e) => (e.preventDefault(), pickHost(h))}
                  >
                    <Server />
                    <span className="ellipsis">{h.alias}</span>
                    {hostDetail(h) && <span className="muted small ellipsis ssh-host-detail">{hostDetail(h)}</span>}
                  </div>
                ))}
              </div>
            )}
            {targetBad && <div className="error small">{t('addMachine.badTarget')}</div>}
          </>
        ) : (
          <div className="setting-control row-gap">
            <code>{m.kind === 'local' ? (m.info?.hostname ?? m.label) : (m.target ?? m.label)}</code>
            {m.kind === 'ssh' && m.target && (
              <button
                className="icon"
                title={t('menu.copyTarget')}
                aria-label={t('menu.copyTarget')}
                onClick={() => void navigator.clipboard?.writeText(m.target!).catch(() => {})}
              >
                <CopyIcon />
              </button>
            )}
            {m.kind === 'ssh' && !viewOnly && <button onClick={startEditTarget}>{t('settings.machine.editTarget')}</button>}
            {m.platform && <span className="muted small">{m.platform}</span>}
          </div>
        )}
      </div>
      <div className="setting">
        <div className="setting-head">
          <span className="setting-title">{t('settings.machine.status')}</span>
        </div>
        <div className="setting-control row-gap">
          <span className={`mstatus ms-${m.status}`} />
          <span>{machineStatusLabel(m)}</span>
          {m.status === 'error' && m.retrying && <span className="muted small">{t('machine.retrying')}</span>}
          {!viewOnly && !m.code && m.status === 'disabled' && (
            <button onClick={() => void actions.setMachineEnabled(m.id, true)}>{t('menu.enableMachine')}</button>
          )}
          {!viewOnly && attempting && <button onClick={() => conn.stop(m.id)}>{t('sidebar.stop')}</button>}
          {!viewOnly && !m.code && m.status === 'auth_required' && m.kind === 'ssh' && sshLogin && (
            <button onClick={() => useStore.getState().openAuth(m.id)}>{t('sidebar.authenticate')}</button>
          )}
          {!viewOnly && stoppedOrFailed && (
            <>
              <button onClick={() => conn.retry(m.id)}>{t('sidebar.retry')}</button>
              <button onClick={() => void actions.setMachineEnabled(m.id, false)}>{t('menu.disableMachine')}</button>
            </>
          )}
          {!viewOnly && !m.code && m.kind === 'ssh' && m.status === 'ready' && (
            <button onClick={() => void actions.setMachineEnabled(m.id, false)}>{t('menu.disableMachine')}</button>
          )}
        </div>
        {m.status === 'connecting' && m.deploy && <DeployProgress deploy={m.deploy} />}
        {m.code && <div className="setting-desc">{machineCodeText(m.code)}</div>}
        {m.failure && <div className="setting-desc">{failureText(m.failure)}</div>}
        {m.error && <div className="setting-desc">{m.error}</div>}
      </div>
      {m.kind === 'ssh' && !viewOnly && !m.code && sshLogin && <SecretRow m={m} />}
      {m.hc?.kind && <CoreRow m={m} />}
      {!m.code && (
        <>
          <h4 className="settings-group">{t('menu.troubleshooting')}</h4>
          <div className="setting">
            <div className="setting-desc">{t('settings.machine.troubleshootingDesc')}</div>
            <div className="setting-control row-gap">
              <button disabled={!usable || busy} onClick={() => void actions.terminalCore(m.id, 'restart')}>
                {t('menu.restartCore')}
              </button>
              <button disabled={!usable || busy} onClick={() => void actions.terminalCore(m.id, 'start')}>
                {t('menu.startCore')}
              </button>
              <button className="danger-text" disabled={!usable || busy} onClick={() => void actions.terminalCore(m.id, 'stop')}>
                {t('menu.stopCore')}
              </button>
            </div>
          </div>
        </>
      )}
      {/* An ssh machine is removed here too, as from its menu (which asks first). */}
      {!viewOnly && !m.code && m.kind === 'ssh' && (
        <div className="setting" data-machine-remove="">
          <div className="setting-desc">{t('settings.machine.removeDesc')}</div>
          <div className="setting-control row-gap">
            <button className="danger-text" onClick={() => void actions.removeMachine(m.id)}>
              {t('menu.removeMachine')}
            </button>
          </div>
        </div>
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
    <div className="setting" data-row="ssh-secret" data-saved={list.map((x) => x.kind).join(' ')}>
      <div className="setting-head">
        <span className="setting-title">{t('settings.machine.secret')}</span>
      </div>
      {list.length ? (
        <>
          {list.map((x) => {
            const at = Date.parse(x.updated);
            return (
              <div key={x.kind} className="setting-control row-gap" data-secret={x.kind}>
                <Badge tone="neutral">{t(`settings.machine.secret.${x.kind}`)}</Badge>
                {Number.isFinite(at) && <span className="muted small">{since(at)}</span>}
                <button className="danger-text" disabled={busy} onClick={() => void forget(st.secrets ? x.kind : undefined)}>
                  {t('settings.machine.secret.forget')}
                </button>
              </div>
            );
          })}
          {st.vault === 'locked' && <div className="setting-desc">{t('settings.machine.secret.locked')}</div>}
          {(st.vault === 'off' || st.vault === 'unavailable') && <div className="setting-desc">{t('settings.machine.secret.off')}</div>}
        </>
      ) : (
        <div className="setting-desc">{t('settings.machine.secret.none')}</div>
      )}
    </div>
  );
}

/** Which terminal service the machine runs, its version and state, and
 * whether its setting asks for another (applied once it is stopped and
 * started again). */
/** The machines feature's setting of the core to start (terminals/settings.ts). */
const TERMINAL_CORE = 'machines.terminalCore';

function CoreRow({ m }: { m: MachineState }) {
  const hc = m.hc!;
  const kind = hc.kind!;
  const wanted = effectiveValue(TERMINAL_CORE, m.id);
  const pending = (wanted === 'internal' || wanted === 'herdr-core') && wanted !== kind;
  const status = hc.state === 'ready' ? 'running' : hc.state === 'error' ? 'error' : 'busy';
  return (
    <div className="setting" data-row="core">
      <div className="setting-head">
        <span className="setting-title">{t('settings.machine.core')}</span>
      </div>
      <div className="setting-control row-gap">
        <Badge tone="neutral" data-kind={kind}>
          {t(kind === 'internal' ? 'core.kind.internal' : 'core.kind.herdrCore')}
        </Badge>
        {hc.version && <span className="muted small">{coreVersion(hc.version)}</span>}
        <StatusBadge status={status}>{t(`core.state.${hc.state}`)}</StatusBadge>
      </div>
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
    </div>
  );
}
