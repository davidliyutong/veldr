import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { useLocation, useNavigate, useSearchParams } from 'react-router';
import { KeyRound, Laptop, Monitor, RefreshCw, Server, ShieldCheck, ShieldOff, Smartphone, Terminal, UserCircle } from 'lucide-react';
import { api, type CloudDevice, type CloudHub, type SessionInfo, type TotpSetupResponse } from '../api/index.ts';
import { CopyField } from '../components/CopyField.tsx';
import { ConfirmDialog, Modal } from '../components/Dialog.tsx';
import { QrCode } from '../components/QrCode.tsx';
import { Badge, Banner, DetailRow, ErrorState, LoadingState, PasswordInput, Section } from '../components/Ui.tsx';
import { useI18n } from '../i18n/index.tsx';
import { digitsOnly, formatDate, formatRelative, shortenKey } from '../lib/format.ts';
import { useSession, useUser } from '../lib/session.tsx';
import { useToast } from '../lib/toast.tsx';

type SettingsTab = 'profile' | 'security' | 'sessions' | 'devices' | 'hubs';
const VALID_TABS: readonly SettingsTab[] = ['profile', 'security', 'sessions', 'devices', 'hubs'];

function parseTab(tabParam: string | null, hash: string): SettingsTab {
  const candidate = tabParam || hash.replace(/^#/, '');
  return (VALID_TABS as readonly string[]).includes(candidate) ? (candidate as SettingsTab) : 'profile';
}

export function SettingsPage() {
  const { t } = useI18n();
  const [params, setParams] = useSearchParams();
  const { hash } = useLocation();
  const activeTab = parseTab(params.get('tab'), hash);

  const selectTab = (tab: SettingsTab) => {
    setParams(tab === 'profile' ? {} : { tab }, { replace: true });
  };

  return (
    <div>
      <div className="page-header">
        <div>
          <h1>{t('account.title')}</h1>
          <p>{t('account.subtitle')}</p>
        </div>
      </div>

      <div className="tab-bar" role="tablist" aria-label={t('account.title')}>
        <button type="button" role="tab" className="tab-btn" aria-selected={activeTab === 'profile'} onClick={() => selectTab('profile')}>
          <UserCircle size={15} />
          <span>{t('account.tab.profile')}</span>
        </button>
        <button type="button" role="tab" className="tab-btn" aria-selected={activeTab === 'security'} onClick={() => selectTab('security')}>
          <ShieldCheck size={15} />
          <span>{t('account.tab.security')}</span>
        </button>
        <button type="button" role="tab" className="tab-btn" aria-selected={activeTab === 'sessions'} onClick={() => selectTab('sessions')}>
          <KeyRound size={15} />
          <span>{t('account.tab.sessions')}</span>
        </button>
        <button type="button" role="tab" className="tab-btn" aria-selected={activeTab === 'devices'} onClick={() => selectTab('devices')}>
          <Laptop size={15} />
          <span>{t('account.tab.devices')}</span>
        </button>
        <button type="button" role="tab" className="tab-btn" aria-selected={activeTab === 'hubs'} onClick={() => selectTab('hubs')}>
          <Server size={15} />
          <span>{t('account.tab.hubs')}</span>
        </button>
      </div>

      <div className="page-stack">
        {activeTab === 'profile' && <ProfileAndPasswordTab />}
        {activeTab === 'security' && <TotpTab />}
        {activeTab === 'sessions' && <SessionsTab />}
        {activeTab === 'devices' && <DevicesTab />}
        {activeTab === 'hubs' && <HubsTab />}
      </div>
    </div>
  );
}

function ProfileAndPasswordTab() {
  const { t, locale, errMsg } = useI18n();
  const user = useUser();
  const { refresh } = useSession();
  const toast = useToast();

  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [validation, setValidation] = useState<'short' | 'mismatch' | null>(null);
  const [busy, setBusy] = useState(false);

  const handlePasswordSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (newPassword.length < 8) {
      setValidation('short');
      return;
    }
    if (newPassword !== confirmPassword) {
      setValidation('mismatch');
      return;
    }
    setValidation(null);
    setBusy(true);
    try {
      await api.auth.changePassword(
        user.has_password ? { current_password: currentPassword, new_password: newPassword } : { new_password: newPassword },
      );
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
      await refresh().catch(() => undefined);
      toast.success(t('account.passwordUpdated'));
    } catch (err) {
      toast.error(errMsg(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <Section title={t('account.profile')}>
        <div className="detail-list">
          <DetailRow label={t('common.username')}>
            <span className="mono">{user.username}</span>
          </DetailRow>
          <DetailRow label={t('common.displayName')}>{user.display_name || '—'}</DetailRow>
          <DetailRow label={t('common.email')}>{user.email || '—'}</DetailRow>
          <DetailRow label={t('common.role')}>
            <span className="badge-row">
              <Badge variant={user.role === 'admin' ? 'warning' : 'neutral'}>{t(`role.${user.role}`)}</Badge>
              {user.oidc_linked && <Badge variant="accent">{t('account.ssoLinked')}</Badge>}
              {user.totp_enabled && <Badge variant="success">2FA</Badge>}
            </span>
          </DetailRow>
          <DetailRow label={t('account.memberSince')}>{formatDate(user.created_at, locale)}</DetailRow>
          <DetailRow label={t('account.lastLogin')}>{formatRelative(user.last_login_at, locale)}</DetailRow>
        </div>
      </Section>

      <Section
        title={user.has_password ? t('account.passwordChangeTitle') : t('account.passwordSetTitle')}
        description={t('account.passwordDesc')}
      >
        <form className="form-stack" style={{ maxWidth: 460 }} onSubmit={handlePasswordSubmit}>
          {user.has_password && (
            <div className="field">
              <label htmlFor="pw-current" className="field-label">
                {t('account.currentPassword')}
              </label>
              <PasswordInput
                id="pw-current"
                name="current_password"
                value={currentPassword}
                onChange={(e) => setCurrentPassword(e.target.value)}
                autoComplete="current-password"
                required
              />
            </div>
          )}

          <div className="field">
            <label htmlFor="pw-new" className="field-label">
              {t('account.newPassword')}
            </label>
            <PasswordInput
              id="pw-new"
              name="new_password"
              value={newPassword}
              onChange={(e) => {
                setNewPassword(e.target.value);
                if (validation === 'short') setValidation(null);
              }}
              autoComplete="new-password"
              invalid={validation === 'short'}
              required
            />
            {validation === 'short' ? (
              <span className="field-error">{t('setup.passwordShort')}</span>
            ) : (
              <span className="field-hint">{t('setup.passwordShort')}</span>
            )}
          </div>

          <div className="field">
            <label htmlFor="pw-confirm" className="field-label">
              {t('account.confirmNewPassword')}
            </label>
            <PasswordInput
              id="pw-confirm"
              name="confirm_password"
              value={confirmPassword}
              onChange={(e) => {
                setConfirmPassword(e.target.value);
                if (validation === 'mismatch') setValidation(null);
              }}
              autoComplete="new-password"
              invalid={validation === 'mismatch'}
              required
            />
            {validation === 'mismatch' && <span className="field-error">{t('setup.passwordMismatch')}</span>}
          </div>

          <div>
            <button type="submit" className="btn btn-primary" disabled={busy}>
              {busy && <span className="spinner spinner-sm" />}
              <span>{t('common.save')}</span>
            </button>
          </div>
        </form>
      </Section>
    </>
  );
}

function TotpTab() {
  const { t, errMsg } = useI18n();
  const user = useUser();
  const { refresh } = useSession();
  const toast = useToast();

  const [setup, setSetup] = useState<TotpSetupResponse | null>(null);
  const [starting, setStarting] = useState(false);
  const [disablingOpen, setDisablingOpen] = useState(false);
  const [code, setCode] = useState('');
  const [disablePassword, setDisablePassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [modalError, setModalError] = useState<unknown>(null);

  const startSetup = async () => {
    setStarting(true);
    setModalError(null);
    setCode('');
    try {
      const res = await api.auth.totpSetup();
      setSetup(res);
    } catch (err) {
      toast.error(errMsg(err));
    } finally {
      setStarting(false);
    }
  };

  const handleEnable = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setModalError(null);
    try {
      await api.auth.totpEnable(digitsOnly(code));
      setSetup(null);
      setCode('');
      await refresh();
      toast.success(t('totp.enabledToast'));
    } catch (err) {
      setModalError(err);
    } finally {
      setBusy(false);
    }
  };

  const handleDisable = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setModalError(null);
    try {
      await api.auth.totpDisable(
        user.has_password ? { code: digitsOnly(code), current_password: disablePassword } : { code: digitsOnly(code) },
      );
      setDisablingOpen(false);
      setCode('');
      setDisablePassword('');
      await refresh();
      toast.success(t('totp.disabledToast'));
    } catch (err) {
      setModalError(err);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <Section title={t('totp.title')}>
        <div className="toolbar">
          <div style={{ display: 'flex', alignItems: 'flex-start', gap: 12, maxWidth: 560 }}>
            {user.totp_enabled ? (
              <ShieldCheck size={24} style={{ color: 'var(--ds-status-done)', flexShrink: 0, marginTop: 2 }} />
            ) : (
              <ShieldOff size={24} style={{ color: 'var(--ds-color-muted)', flexShrink: 0, marginTop: 2 }} />
            )}
            <div>
              <div style={{ marginBottom: 4 }}>
                <Badge variant={user.totp_enabled ? 'success' : 'neutral'}>
                  {user.totp_enabled ? t('common.enabled') : t('common.disabled')}
                </Badge>
              </div>
              <p className="muted" style={{ margin: 0 }}>
                {user.totp_enabled ? t('totp.enabledDesc') : t('totp.disabledDesc')}
              </p>
            </div>
          </div>

          {user.totp_enabled ? (
            <button
              type="button"
              className="btn btn-danger-outline"
              onClick={() => {
                setCode('');
                setDisablePassword('');
                setModalError(null);
                setDisablingOpen(true);
              }}
            >
              {t('totp.disable')}
            </button>
          ) : (
            <button type="button" className="btn btn-primary" disabled={starting} onClick={startSetup}>
              {starting && <span className="spinner spinner-sm" />}
              <span>{t('totp.enable')}</span>
            </button>
          )}
        </div>
      </Section>

      <Modal open={setup != null} onClose={() => setSetup(null)} title={t('totp.setupTitle')} description={t('totp.scanPrompt')}>
        <form className="form-stack" onSubmit={handleEnable}>
          {modalError != null && <Banner variant="error" title={errMsg(modalError)} />}

          {setup && (
            <div className="qr-wrap">
              <QrCode text={setup.otpauth_url} label={t('totp.qrLabel')} />
              <div style={{ width: '100%' }}>
                <div className="field-label" style={{ marginBottom: 5 }}>
                  {t('totp.manualSecret')}
                </div>
                <CopyField value={setup.secret} label={t('totp.manualSecret')} />
              </div>
            </div>
          )}

          <div className="field">
            <label htmlFor="totp-enable-code" className="field-label">
              {t('login.mfaCode')}
            </label>
            <input
              id="totp-enable-code"
              name="code"
              className="input code-input"
              inputMode="numeric"
              autoComplete="one-time-code"
              placeholder="000000"
              value={code}
              onChange={(e) => setCode(e.target.value)}
              required
            />
          </div>

          <div className="dialog-footer">
            <button type="button" className="btn btn-secondary" onClick={() => setSetup(null)} disabled={busy}>
              {t('common.cancel')}
            </button>
            <button type="submit" className="btn btn-primary" disabled={busy}>
              {busy && <span className="spinner spinner-sm" />}
              <span>{t('login.verify')}</span>
            </button>
          </div>
        </form>
      </Modal>

      <Modal
        open={disablingOpen}
        onClose={() => setDisablingOpen(false)}
        title={t('totp.disableTitle')}
        description={user.has_password ? t('totp.disablePromptWithPassword') : t('totp.disablePrompt')}
      >
        <form className="form-stack" onSubmit={handleDisable}>
          {modalError != null && <Banner variant="error" title={errMsg(modalError)} />}
          {user.has_password && (
            <div className="field">
              <label htmlFor="totp-disable-password" className="field-label">
                {t('account.currentPassword')}
              </label>
              <PasswordInput
                id="totp-disable-password"
                name="current_password"
                value={disablePassword}
                onChange={(e) => setDisablePassword(e.target.value)}
                autoComplete="current-password"
                autoFocus
                required
              />
            </div>
          )}
          <div className="field">
            <label htmlFor="totp-disable-code" className="field-label">
              {t('login.mfaCode')}
            </label>
            <input
              id="totp-disable-code"
              name="code"
              className="input code-input"
              inputMode="numeric"
              autoComplete="one-time-code"
              placeholder="000000"
              value={code}
              onChange={(e) => setCode(e.target.value)}
              autoFocus={!user.has_password}
              required
            />
          </div>
          <div className="dialog-footer">
            <button type="button" className="btn btn-secondary" onClick={() => setDisablingOpen(false)} disabled={busy}>
              {t('common.cancel')}
            </button>
            <button type="submit" className="btn btn-danger" disabled={busy}>
              {busy && <span className="spinner spinner-sm" />}
              <span>{t('totp.disable')}</span>
            </button>
          </div>
        </form>
      </Modal>
    </>
  );
}

function SessionsTab() {
  const { t, locale, errMsg } = useI18n();
  const { setUser } = useSession();
  const navigate = useNavigate();
  const toast = useToast();

  const [sessions, setSessions] = useState<SessionInfo[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<unknown>(null);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [confirmAll, setConfirmAll] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.auth.sessions();
      setSessions(res.sessions);
    } catch (err) {
      setError(err);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const handleRevoke = async (session: SessionInfo) => {
    setRevokingId(session.id);
    try {
      await api.auth.revokeSession(session.id);
      toast.success(t('sessions.revokedToast'));
      if (session.current) {
        setUser(null, false);
        navigate('/login', { replace: true });
      } else {
        await load();
      }
    } catch (err) {
      toast.error(errMsg(err));
    } finally {
      setRevokingId(null);
    }
  };

  return (
    <>
      <Section
        title={t('sessions.title')}
        description={t('sessions.desc')}
        flush
        actions={
          <div className="row-actions">
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => void load()} disabled={loading}>
              <RefreshCw size={13} />
              <span>{t('common.refresh')}</span>
            </button>
            <button
              type="button"
              className="btn btn-danger-outline btn-sm"
              onClick={() => setConfirmAll(true)}
              disabled={!sessions || sessions.length === 0}
            >
              {t('sessions.revokeAll')}
            </button>
          </div>
        }
      >
        {error != null && (
          <div className="section-body">
            <ErrorState error={error} onRetry={() => void load()} />
          </div>
        )}
        {loading && !sessions ? (
          <LoadingState />
        ) : sessions && sessions.length === 0 ? (
          <div className="empty-state">{t('sessions.empty')}</div>
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>{t('common.name')}</th>
                  <th>{t('common.created')}</th>
                  <th>{t('sessions.lastUsed')}</th>
                  <th>{t('sessions.expires')}</th>
                  <th className="actions-cell">{t('common.actions')}</th>
                </tr>
              </thead>
              <tbody>
                {(sessions ?? []).map((s) => (
                  <tr key={s.id}>
                    <td>
                      <div className="badge-row">
                        <Badge variant={s.kind === 'cli' ? 'accent' : 'neutral'}>
                          {s.kind === 'cli' ? <Terminal size={11} /> : <Monitor size={11} />}
                          <span>{s.kind === 'cli' ? t('sessions.kind.cli') : t('sessions.kind.web')}</span>
                        </Badge>
                        <span>{s.name || '—'}</span>
                        {s.current && <Badge variant="success">{t('sessions.current')}</Badge>}
                      </div>
                    </td>
                    <td className="muted">{formatDate(s.created_at, locale)}</td>
                    <td className="muted">{formatRelative(s.last_used_at, locale)}</td>
                    <td className="muted">{s.expires_at ? formatDate(s.expires_at, locale) : t('common.never')}</td>
                    <td className="actions-cell">
                      {!s.current && (
                        <button
                          type="button"
                          className="btn btn-danger-outline btn-sm"
                          disabled={revokingId === s.id}
                          onClick={() => void handleRevoke(s)}
                        >
                          {t('sessions.revoke')}
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Section>

      <ConfirmDialog
        open={confirmAll}
        onClose={() => setConfirmAll(false)}
        title={t('sessions.revokeAllTitle')}
        description={t('sessions.revokeAllDesc')}
        confirmLabel={t('sessions.revokeAll')}
        onConfirm={async () => {
          const res = await api.auth.revokeAllSessions();
          toast.success(t('sessions.revokedAllToast', { count: res.revoked }));
          setUser(null, false);
          navigate('/login', { replace: true });
        }}
      />
    </>
  );
}

function DevicesTab() {
  const { t, locale } = useI18n();
  const toast = useToast();

  const [devices, setDevices] = useState<CloudDevice[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<unknown>(null);
  const [revoking, setRevoking] = useState<CloudDevice | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.devices.list();
      setDevices(res.devices);
    } catch (err) {
      setError(err);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <>
      <Section
        title={t('devices.title')}
        description={t('devices.desc')}
        flush
        actions={
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => void load()} disabled={loading}>
            <RefreshCw size={13} />
            <span>{t('common.refresh')}</span>
          </button>
        }
      >
        {error != null && (
          <div className="section-body">
            <ErrorState error={error} onRetry={() => void load()} />
          </div>
        )}
        {loading && !devices ? (
          <LoadingState />
        ) : devices && devices.length === 0 ? (
          <div className="empty-state">{t('devices.empty')}</div>
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>{t('common.name')}</th>
                  <th>{t('common.status')}</th>
                  <th>{t('devices.pubkey')}</th>
                  <th>{t('devices.lastSeen')}</th>
                  <th className="actions-cell">{t('common.actions')}</th>
                </tr>
              </thead>
              <tbody>
                {(devices ?? []).map((d) => {
                  const isRevoked = d.revokedAt != null;
                  const isMobile = d.deviceClass === 'mobile';
                  return (
                    <tr key={d.id}>
                      <td>
                        <div className="badge-row">
                          <strong>{d.name}</strong>
                          <Badge>
                            {isMobile ? <Smartphone size={11} /> : <Laptop size={11} />}
                            <span>{isMobile ? t('deviceClass.mobile') : t('deviceClass.desktop')}</span>
                          </Badge>
                        </div>
                      </td>
                      <td>
                        <Badge variant={isRevoked ? 'danger' : 'success'}>{isRevoked ? t('status.revoked') : t('status.active')}</Badge>
                      </td>
                      <td>
                        <span className="mono small muted" title={d.pubkey}>
                          {shortenKey(d.pubkey)}
                        </span>
                      </td>
                      <td className="muted">{formatRelative(d.lastSeenAt, locale)}</td>
                      <td className="actions-cell">
                        {!isRevoked && (
                          <button type="button" className="btn btn-danger-outline btn-sm" onClick={() => setRevoking(d)}>
                            {t('devices.revoke')}
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Section>

      <ConfirmDialog
        open={revoking != null}
        onClose={() => setRevoking(null)}
        title={t('devices.revokeTitle', { name: revoking?.name ?? '' })}
        description={t('devices.revokeDesc')}
        confirmLabel={t('devices.revoke')}
        onConfirm={async () => {
          if (!revoking) return;
          await api.devices.revoke(revoking.id);
          toast.success(t('devices.revokedToast'));
          await load();
        }}
      />
    </>
  );
}

function HubsTab() {
  const { t, locale, errMsg } = useI18n();
  const toast = useToast();

  const [hubs, setHubs] = useState<CloudHub[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<unknown>(null);
  const [busyHubId, setBusyHubId] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.hubs.list();
      setHubs(res.hubs);
    } catch (err) {
      setError(err);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const togglePublish = async (hub: CloudHub) => {
    setBusyHubId(hub.hubId);
    try {
      const nextPublished = !hub.published;
      const res = await api.hubs.setPublished(hub.hubId, nextPublished);
      setHubs((prev) => (prev ? prev.map((item) => (item.hubId === hub.hubId ? res.hub : item)) : prev));
      toast.success(t(nextPublished ? 'hubs.publishedToast' : 'hubs.unpublishedToast', { name: hub.name }));
    } catch (err) {
      toast.error(errMsg(err));
    } finally {
      setBusyHubId(null);
    }
  };

  return (
    <Section
      title={t('hubs.title')}
      description={t('hubs.desc')}
      flush
      actions={
        <button type="button" className="btn btn-secondary btn-sm" onClick={() => void load()} disabled={loading}>
          <RefreshCw size={13} />
          <span>{t('common.refresh')}</span>
        </button>
      }
    >
      {error != null && (
        <div className="section-body">
          <ErrorState error={error} onRetry={() => void load()} />
        </div>
      )}
      {loading && !hubs ? (
        <LoadingState />
      ) : hubs && hubs.length === 0 ? (
        <div className="empty-state">{t('hubs.empty')}</div>
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>{t('common.name')}</th>
                <th>{t('common.status')}</th>
                <th>{t('hubs.hubKey')}</th>
                <th>{t('hubs.version')}</th>
                <th>{t('hubs.lastSeen')}</th>
                <th className="actions-cell">{t('common.actions')}</th>
              </tr>
            </thead>
            <tbody>
              {(hubs ?? []).map((hub) => (
                <tr key={hub.hubId}>
                  <td>
                    <div style={{ fontWeight: 600 }}>{hub.name}</div>
                    <div className="mono small muted">{hub.hubId}</div>
                  </td>
                  <td>
                    <div className="badge-row">
                      <Badge variant={hub.online ? 'success' : 'neutral'}>
                        <span className={`status-dot${hub.online ? ' online' : ''}`} />
                        <span>{hub.online ? t('status.online') : t('status.offline')}</span>
                      </Badge>
                      <Badge variant={hub.published ? 'accent' : 'neutral'}>
                        {hub.published ? t('status.published') : t('status.private')}
                      </Badge>
                    </div>
                  </td>
                  <td>
                    <span className="mono small muted" title={hub.hubPubkey}>
                      {shortenKey(hub.hubPubkey)}
                    </span>
                  </td>
                  <td className="mono small muted">{hub.version || '—'}</td>
                  <td className="muted">{formatRelative(hub.lastSeenAt, locale)}</td>
                  <td className="actions-cell">
                    <button
                      type="button"
                      className={`btn btn-sm ${hub.published ? 'btn-secondary' : 'btn-primary'}`}
                      disabled={busyHubId === hub.hubId}
                      onClick={() => void togglePublish(hub)}
                    >
                      {hub.published ? t('hubs.unpublish') : t('hubs.publish')}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Section>
  );
}
