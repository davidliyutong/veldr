// Settings › Remote Access › Publishing (docs/features/46): where devices
// reach the hub. Its identity (what they pin), SSH (`<slug> dial` through
// client.sock, and the authorized_keys line that restricts a collaborator's
// key to it) and the WSS direct endpoint, each with its settings
// (remote.*, written like any setting) and what the hub reports of it
// (GET /api/remote).
import { confirmDialog } from '../../dialog';
import { IconButton, List, ListRow, Segmented, Switch } from '../../ui';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ExternalLink, Lock, X } from 'lucide-react';
import { APP_SLUG } from '../../brand';
import { t, type MessageKey } from '../../i18n';
import { codeText } from '../../lib/api';
import { safeWebUrl } from '../../lib/webUrl';
import { setSetting, useSettings, type SettingValue } from '../../settings';
import { SettingItem } from '../settings/SettingItem';
import { CopyButton, CopyValue } from './CopyButton';
import { formatCountdown, formatTime } from './labels';
import { Callout, useNow } from './ui';
import {
  cancelCloudLogin,
  DEFAULT_WSS_LISTEN,
  logoutCloud,
  RemoteSetting,
  SSH_SETTINGS,
  startCloudLogin,
  type CloudLoginPending,
  type RemoteStatus,
  type SshSetting,
} from './remoteApi';

/** The key types an authorized_keys line takes without options of their own. */
const KEY_TYPES: ReadonlySet<string> = new Set([
  'ssh-ed25519',
  'ssh-rsa',
  'ecdsa-sha2-nistp256',
  'ecdsa-sha2-nistp384',
  'ecdsa-sha2-nistp521',
  'sk-ssh-ed25519@openssh.com',
  'sk-ecdsa-sha2-nistp256@openssh.com',
]);

/** Why a pasted public key was refused (texts: remote.ssh.keyError.<code>). */
export const KeyError = { Format: 'format', Options: 'options', Multiple: 'multiple', Type: 'type' } as const;
export type KeyError = (typeof KeyError)[keyof typeof KeyError];

/** The type a key's blob names first (an SSH string), '' when it has none. */
function blobType(blob: string): string {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(blob)) return '';
  let raw: string;
  try {
    raw = atob(blob);
  } catch {
    return '';
  }
  if (raw.length < 4) return '';
  const n = ((raw.charCodeAt(0) << 24) | (raw.charCodeAt(1) << 16) | (raw.charCodeAt(2) << 8) | raw.charCodeAt(3)) >>> 0;
  return n > 0 && n <= 64 && raw.length >= 4 + n ? raw.slice(4, 4 + n) : '';
}

/** The authorized_keys line of a pasted OpenSSH public key (`type base64
 * [comment]`): the hub's options (prefix), then the key as given, its
 * comment's control characters dropped. */
export function authorizedKeyLine(prefix: string, input: string): { line: string } | { error: KeyError; type?: string } {
  const lines = input
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return { error: KeyError.Format };
  if (lines.length > 1) return { error: KeyError.Multiple };
  const words = lines[0].split(/\s+/);
  const at = words.findIndex((w) => KEY_TYPES.has(w));
  if (at > 0) return { error: KeyError.Options };
  if (at < 0) {
    const type = blobType(words[1] ?? '');
    return type && type === words[0] ? { error: KeyError.Type, type } : { error: KeyError.Format };
  }
  const [type, blob, ...rest] = words;
  if (!blob || blobType(blob) !== type) return { error: KeyError.Format };
  // eslint-disable-next-line no-control-regex
  const comment = rest.join(' ').replace(/[\u0000-\u001f\u007f]/g, '');
  return { line: `${prefix} ${type} ${blob}${comment ? ` ${comment}` : ''}` };
}

/** A `host:port` listen address (`[::]:8443` for IPv6), as the hub takes it. */
export const validListen = (v: string): boolean =>
  /^(\[[0-9A-Fa-f:.]+\]|[^\s:[\]/]+):\d{1,5}$/.test(v) && Number(v.split(':').pop()) <= 65535;

/** A Cloud server base URL (`remote.cloud.url`), matching backend cloudUrlRefusal:
 * empty disables Cloud; otherwise https:// (or loopback http:// for local dev),
 * without credentials, query or fragment. */
export function validCloudUrl(raw: string): boolean {
  if (raw === '') return true;
  if (raw !== raw.trim() || raw.length > 512) return false;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.username || u.password || u.search || raw.includes('?') || u.hash || raw.includes('#') || !u.hostname) return false;
  if (u.protocol === 'https:') return true;
  if (u.protocol === 'http:') {
    const h = u.hostname.toLowerCase();
    return h === '127.0.0.1' || h === 'localhost' || h === '[::1]' || h === '::1';
  }
  return false;
}

/** A remote.* setting's value: the hub's settings', else what its status says. */
function useRemoteValue<T extends SettingValue>(key: RemoteSetting, fallback: T): { value: T; locked: boolean } {
  const state = useSettings((s) => s.values[key]);
  const v = state?.value;
  return { value: v !== undefined && typeof v === typeof fallback ? (v as T) : fallback, locked: state?.locked === true };
}

export function PublishingTab({ status, error, onChanged }: { status: RemoteStatus | undefined; error?: string; onChanged(): void }) {
  if (!status)
    return error ? (
      <p className="error small" role="alert">
        {error}
      </p>
    ) : (
      <p className="muted small">{t('remote.loading')}</p>
    );
  return (
    <div className="remote-tab">
      <IdentityCard status={status} onChanged={onChanged} />
      <SshCard status={status} onChanged={onChanged} />
      <WssCard status={status} onChanged={onChanged} />
      {status.cloud && <CloudCard status={status} onChanged={onChanged} />}
    </div>
  );
}

/** A card of the tab: its title, a state badge, a description and its rows. */
function Card({
  title,
  badges,
  desc,
  children,
  testId,
}: {
  title: string;
  badges?: ReactNode;
  desc?: string;
  children: ReactNode;
  testId?: string;
}) {
  return (
    <section className="remote-card" data-testid={testId}>
      <div className="remote-card-head">
        <h3>{title}</h3>
        {badges && <span className="remote-card-tags">{badges}</span>}
      </div>
      {desc && <p className="setting-desc">{desc}</p>}
      {children}
    </section>
  );
}

/** Saves a setting and asks the hub's status again; the error's text, if any. */
function useSave(onChanged: () => void): [string | undefined, (key: RemoteSetting, value: SettingValue) => Promise<void>] {
  const [err, setErr] = useState<string>();
  const save = async (key: RemoteSetting, value: SettingValue) => {
    const e = await setSetting(key, value);
    setErr(e);
    if (!e) onChanged();
  };
  return [err, save];
}

/** The longest name a Hub has (the backend's MAX_OFFER_NAME). */
const MAX_HUB_NAME = 64;

function IdentityCard({ status, onChanged }: { status: RemoteStatus; onChanged(): void }) {
  const [err, save] = useSave(onChanged);
  const name = useRemoteValue<string>(RemoteSetting.Name, '');
  return (
    <Card title={t('remote.identity.title')} desc={t('remote.identity.desc')} testId="remote-identity">
      <div className="remote-fields">
        <label className="remote-label" htmlFor="remote-name">
          {t('remote.identity.name')}
        </label>
        <div className="remote-field">
          <DraftInput
            id="remote-name"
            value={name.value}
            label={t('remote.identity.name')}
            placeholder={status.defaultName ?? ''}
            disabled={name.locked}
            validate={(v) => (v.length > MAX_HUB_NAME ? t('remote.identity.nameTooLong', { max: MAX_HUB_NAME }) : undefined)}
            onSave={(v) => void save(RemoteSetting.Name, v)}
          />
          <span className="setting-desc">{t('remote.identity.nameDesc')}</span>
          {err && (
            <span className="error small" role="alert">
              {err}
            </span>
          )}
        </div>
        <span className="remote-label">{t('remote.identity.hubId')}</span>
        <CopyValue value={status.hubId} />
        <span className="remote-label">{t('remote.identity.fingerprint')}</span>
        <CopyValue value={status.fingerprint} />
        <span className="remote-label">{t('remote.identity.runsAs')}</span>
        <span className="remote-mono">
          {status.user}@{status.host} <span className="muted">({status.platform})</span>
        </span>
      </div>
    </Card>
  );
}

function SshCard({ status, onChanged }: { status: RemoteStatus; onChanged(): void }) {
  const { ssh } = status;
  const setting = useRemoteValue<string>(RemoteSetting.Ssh, ssh.setting);
  const [err, save] = useSave(onChanged);
  const badge = !ssh.supported ? (
    <span className="tag">{t('remote.unavailable')}</span>
  ) : ssh.listening ? (
    <span className="tag remote-on">{t('remote.listening')}</span>
  ) : (
    <span className="tag">{t('remote.off')}</span>
  );
  return (
    <Card title={t('remote.ssh.title')} badges={badge} desc={t('remote.ssh.desc', { app: APP_SLUG })} testId="remote-ssh">
      {!ssh.supported ? (
        <Callout kind="info">{t('remote.ssh.unsupported')}</Callout>
      ) : (
        <>
          <SettingItem
            title={t('remote.ssh.setting')}
            description={t(status.headless ? 'remote.ssh.autoHeadless' : 'remote.ssh.autoDesktop')}
            control={
              <Segmented<SshSetting>
                size="sm"
                options={SSH_SETTINGS.map((o: SshSetting) => ({ value: o, label: t(`settings.remote.ssh.${o}` as MessageKey) }))}
                value={setting.value as SshSetting}
                disabledReason={setting.locked ? { text: t('remote.lockedDesc') } : undefined}
                aria-label={t('remote.ssh.setting')}
                onChange={async (o) => {
                  if (setting.value === o) return;
                  const turnsOff = o === 'off' || (o === 'auto' && !status.headless);
                  const active = ssh.activeSessions ?? 0;
                  if (turnsOff && active > 0) {
                    const ok = await confirmDialog({
                      title: t('remote.ssh.disableTitle'),
                      message: t('remote.ssh.disableConfirm', { n: active }),
                      confirm: t('remote.ssh.disableYes'),
                      danger: true,
                    });
                    if (!ok) return;
                  }
                  void save(RemoteSetting.Ssh, o);
                }}
              />
            }
          >
            {setting.locked && <Locked />}
          </SettingItem>
          <div className="remote-fields">
            <span className="remote-label">{t('remote.ssh.socket')}</span>
            <CopyValue value={ssh.socket} />
            <span className="remote-label">{t('remote.ssh.dial')}</span>
            <CopyValue value={ssh.dialCommand} testId="remote-dial" />
            <span className="remote-label">{t('remote.ssh.pair')}</span>
            <CopyValue value={ssh.pairExample} />
          </div>
          {!ssh.binaryStable && <Callout kind="warning">{t('remote.ssh.unstable', { path: ssh.binary })}</Callout>}
          <AuthorizedKey prefix={ssh.authorizedKeysPrefix} account={`${status.user}@${status.host}`} />
        </>
      )}
      {ssh.error && <Callout kind="error">{codeText(ssh.error)}</Callout>}
      {err && <p className="error small">{err}</p>}
    </Card>
  );
}

/** A collaborator's public key, as the line that restricts it to the hub. */
function AuthorizedKey({ prefix, account }: { prefix: string; account: string }) {
  const [key, setKey] = useState('');
  const result = key.trim() ? authorizedKeyLine(prefix, key) : undefined;
  return (
    <div className="remote-subcard" data-testid="remote-authorized-key">
      <div className="setting-title">{t('remote.ssh.keyTitle')}</div>
      <p className="setting-desc">{t('remote.ssh.keyDesc', { account })}</p>
      <textarea
        className="input remote-key-input"
        rows={2}
        spellCheck={false}
        value={key}
        placeholder={t('remote.ssh.keyPlaceholder')}
        aria-label={t('remote.ssh.keyTitle')}
        onChange={(e) => setKey(e.target.value)}
      />
      {result &&
        ('line' in result ? (
          <>
            <span className="remote-label">{t('remote.ssh.keyLine')}</span>
            <CopyValue value={result.line} testId="remote-authorized-line" />
          </>
        ) : (
          <p className="error small" role="alert">
            {t(`remote.ssh.keyError.${result.error}` as MessageKey, { type: result.type ?? '' })}
          </p>
        ))}
    </div>
  );
}

function Locked() {
  return (
    <div className="settings-locked small">
      <Lock aria-hidden /> {t('remote.lockedDesc')}
    </div>
  );
}

/** A text field that saves on Enter or blur; Escape restores it. */
function DraftInput({
  value,
  onSave,
  label,
  placeholder,
  disabled,
  validate,
  id,
}: {
  value: string;
  onSave(v: string): void;
  label: string;
  placeholder?: string;
  disabled?: boolean;
  /** The error's text of a value it refuses. */
  validate?(v: string): string | undefined;
  id?: string;
}) {
  const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value]);
  const problem = draft.trim() && validate ? validate(draft.trim()) : undefined;
  const save = () => {
    const v = draft.trim();
    if (v !== value && !problem) onSave(v);
  };
  return (
    <>
      <input
        id={id}
        className="settings-input"
        value={draft}
        disabled={disabled}
        spellCheck={false}
        aria-label={label}
        aria-invalid={problem ? true : undefined}
        placeholder={placeholder}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') save();
          if (e.key === 'Escape') {
            e.stopPropagation();
            setDraft(value);
          }
        }}
        onBlur={save}
      />
      {problem && <span className="error small">{problem}</span>}
    </>
  );
}

function WssCard({ status, onChanged }: { status: RemoteStatus; onChanged(): void }) {
  const { wss } = status;
  const listen = useRemoteValue<string>(RemoteSetting.WssListen, wss.listen);
  const cert = useRemoteValue<string>(RemoteSetting.WssCert, '');
  const key = useRemoteValue<string>(RemoteSetting.WssKey, '');
  const advertise = useRemoteValue<string[]>(RemoteSetting.WssAdvertise, []);
  const [err, save] = useSave(onChanged);
  const locked = wss.locked || listen.locked;
  const on = listen.value !== '';
  // While WSS is off, the address it turns on with: the default, or the one
  // it listened on last; the user may choose another (a loopback or a VPN's
  // address) before anything listens.
  const [address, setAddress] = useState(listen.value || DEFAULT_WSS_LISTEN);
  useEffect(() => {
    if (listen.value) setAddress(listen.value);
  }, [listen.value]);
  const next = address.trim() || DEFAULT_WSS_LISTEN;
  const badges = (
    <>
      {wss.listening ? <span className="tag remote-on">{t('remote.listening')}</span> : <span className="tag">{t('remote.off')}</span>}
      {locked && (
        <span className="tag" data-testid="remote-wss-locked">
          <Lock aria-hidden /> {t('remote.locked')}
        </span>
      )}
    </>
  );
  const listenProblem = (v: string) => (validListen(v) ? undefined : t('remote.wss.listenInvalid'));
  const nextProblem = on ? undefined : listenProblem(next);
  return (
    <Card title={t('remote.wss.title')} badges={badges} desc={t('remote.wss.desc')} testId="remote-wss">
      <SettingItem
        title={t('remote.wss.enable')}
        control={
          <Switch
            checked={on}
            aria-label={t('remote.wss.enable')}
            disabledReason={locked ? { text: t('remote.lockedDesc') } : nextProblem ? { text: nextProblem } : undefined}
            onChange={async () => {
              const active = wss.activeSessions ?? 0;
              if (on && active > 0) {
                const ok = await confirmDialog({
                  title: t('remote.wss.disableTitle'),
                  message: t('remote.wss.disableConfirm', { n: active }),
                  confirm: t('remote.wss.disableYes'),
                  danger: true,
                });
                if (!ok) return;
              }
              void save(RemoteSetting.WssListen, on ? '' : next);
            }}
          />
        }
      >
        {locked && <Locked />}
      </SettingItem>
      <div className="remote-fields">
        <label className="remote-label" htmlFor="remote-wss-listen">
          {t('remote.wss.listen')}
        </label>
        <div className="remote-field">
          {on || locked ? (
            <DraftInput
              id="remote-wss-listen"
              value={listen.value}
              label={t('remote.wss.listen')}
              placeholder={DEFAULT_WSS_LISTEN}
              disabled={locked}
              validate={listenProblem}
              onSave={(v) => void save(RemoteSetting.WssListen, v)}
            />
          ) : (
            <>
              <input
                id="remote-wss-listen"
                className="settings-input"
                value={address}
                spellCheck={false}
                aria-label={t('remote.wss.listen')}
                aria-invalid={nextProblem ? true : undefined}
                placeholder={DEFAULT_WSS_LISTEN}
                onChange={(e) => setAddress(e.target.value)}
              />
              {nextProblem && <span className="error small">{nextProblem}</span>}
            </>
          )}
          <span className="setting-desc">{t('remote.wss.listenDesc')}</span>
        </div>
        <label className="remote-label" htmlFor="remote-wss-cert">
          {t('remote.wss.cert')}
        </label>
        <div className="remote-field">
          <DraftInput
            id="remote-wss-cert"
            value={cert.value}
            label={t('remote.wss.cert')}
            placeholder={t('remote.wss.pathPlaceholder')}
            disabled={locked || cert.locked}
            onSave={(v) => void save(RemoteSetting.WssCert, v)}
          />
        </div>
        <label className="remote-label" htmlFor="remote-wss-key">
          {t('remote.wss.key')}
        </label>
        <div className="remote-field">
          <DraftInput
            id="remote-wss-key"
            value={key.value}
            label={t('remote.wss.key')}
            placeholder={t('remote.wss.pathPlaceholder')}
            disabled={locked || key.locked}
            onSave={(v) => void save(RemoteSetting.WssKey, v)}
          />
          <span className="setting-desc">{t('remote.wss.certPair')}</span>
        </div>
        <span className="remote-label">{t('remote.wss.advertise')}</span>
        <Advertise
          value={advertise.value}
          disabled={locked || advertise.locked}
          onChange={(list) => void save(RemoteSetting.WssAdvertise, list)}
        />
      </div>
      {wss.listening && <WssStatus wss={wss} />}
      {wss.error && <Callout kind="error">{codeText(wss.error)}</Callout>}
      <Callout kind="info">{t('remote.wss.phones')}</Callout>
      {err && <p className="error small">{err}</p>}
    </Card>
  );
}

function WssStatus({ wss }: { wss: RemoteStatus['wss'] }) {
  return (
    <div className="remote-fields" data-testid="remote-wss-status">
      {wss.urls.length > 0 && (
        <>
          <span className="remote-label">{t('remote.wss.urls')}</span>
          <div className="remote-list">
            {wss.urls.map((u) => (
              <CopyValue key={u} value={u} />
            ))}
          </div>
        </>
      )}
      {wss.spkiPin && (
        <>
          <span className="remote-label">{t('remote.wss.pin')}</span>
          <CopyValue value={wss.spkiPin} />
        </>
      )}
      {wss.cert && (
        <>
          <span className="remote-label">{t('remote.wss.certificate')}</span>
          <div className="remote-cert">
            <span>
              {wss.cert.subject} {wss.selfSigned && <span className="tag">{t('remote.wss.selfSigned')}</span>}
            </span>
            {wss.cert.dnsNames.length > 0 && <span className="muted small remote-mono">{wss.cert.dnsNames.join(', ')}</span>}
            <span className="muted small">{t('remote.wss.expires', { date: formatTime(wss.cert.notAfter) })}</span>
          </div>
        </>
      )}
    </div>
  );
}

/** The advertised wss:// URLs: each removable, a field to add one. */
function Advertise({ value, disabled, onChange }: { value: readonly string[]; disabled: boolean; onChange(list: string[]): void }) {
  const [draft, setDraft] = useState('');
  const add = () => {
    const v = draft.trim();
    if (!v) return;
    if (!value.includes(v)) onChange([...value, v]);
    setDraft('');
  };
  return (
    <div className="remote-field">
      <span className="setting-desc">{t('remote.wss.advertiseDesc')}</span>
      {value.length > 0 && (
        <List label={t('remote.wss.advertise')} flush className="remote-advertised">
          {value.map((u) => (
            <ListRow
              key={u}
              data-advertised={u}
              title={<span className="remote-mono">{u}</span>}
              actions={
                <IconButton
                  icon={X}
                  label={t('remote.wss.remove', { url: u })}
                  disabledReason={disabled ? { text: t('remote.lockedDesc') } : undefined}
                  onPress={() => onChange(value.filter((x) => x !== u))}
                />
              }
            />
          ))}
        </List>
      )}
      <div className="remote-inline">
        <input
          className="settings-input"
          value={draft}
          disabled={disabled}
          spellCheck={false}
          aria-label={t('remote.wss.advertise')}
          placeholder={t('remote.wss.advertisePlaceholder')}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && add()}
        />
        <button type="button" className="sm" disabled={disabled || !draft.trim()} onClick={add}>
          {t('remote.wss.add')}
        </button>
      </div>
    </div>
  );
}

/** Opens an external Cloud verification URL safely in the system browser
 * (Electron's setWindowOpenHandler intercepts window.open for external URLs). */
function openVerificationUrl(url: string): void {
  const safe = safeWebUrl(url);
  if (safe) window.open(safe, '_blank', 'noopener,noreferrer');
}

function CloudCard({ status, onChanged }: { status: RemoteStatus; onChanged(): void }) {
  const { cloud } = status;
  const urlState = useSettings((s) => s.values[RemoteSetting.CloudUrl]);
  const publishState = useSettings((s) => s.values[RemoteSetting.CloudPublish]);
  const locked = cloud.locked || urlState?.locked === true;
  const configuredUrl = urlState && urlState.source !== 'default' && typeof urlState.value === 'string' ? urlState.value : cloud.url;
  const publishOn =
    publishState && publishState.source !== 'default' && typeof publishState.value === 'boolean' ? publishState.value : cloud.publish;

  const [urlDraft, setUrlDraft] = useState(configuredUrl);
  useEffect(() => setUrlDraft(configuredUrl), [configuredUrl]);
  const [err, save] = useSave(onChanged);
  const [actionErr, setActionErr] = useState<string>();
  const [busy, setBusy] = useState(false);

  const [localPending, setLocalPending] = useState<CloudLoginPending | undefined>(cloud.pendingLogin);
  const prevServerPending = useRef(cloud.pendingLogin);
  useEffect(() => {
    if (cloud.signedIn || !configuredUrl) {
      setLocalPending(undefined);
    } else if (cloud.pendingLogin) {
      setLocalPending(cloud.pendingLogin);
    } else if (prevServerPending.current && !cloud.pendingLogin) {
      setLocalPending(undefined);
    }
    prevServerPending.current = cloud.pendingLogin;
  }, [cloud.pendingLogin, cloud.signedIn, configuredUrl]);

  const pending = !cloud.signedIn && configuredUrl ? (cloud.pendingLogin ?? localPending) : undefined;
  const now = useNow(Boolean(pending));
  const remaining = pending ? pending.expiresAt - now : 0;
  const pendingExpired = Boolean(pending && remaining <= 0);

  const trimmedUrl = urlDraft.trim();
  const urlProblem = trimmedUrl && !validCloudUrl(trimmedUrl) ? t('remote.cloud.urlInvalid') : undefined;
  const canSaveUrl = !locked && !busy && !urlProblem && trimmedUrl !== configuredUrl;
  const canClearUrl = !locked && !busy && (configuredUrl !== '' || urlDraft !== '');

  const saveUrl = async () => {
    if (!canSaveUrl) return;
    setActionErr(undefined);
    setBusy(true);
    try {
      await save(RemoteSetting.CloudUrl, trimmedUrl);
    } finally {
      setBusy(false);
    }
  };

  // What ends phones' sessions asks first, naming them (the guards of
  // docs/features/52-ui-components.md): signing out, clearing the address
  // of a Cloud signed in to, turning publishing off while sessions run.
  const live = cloud.activeSessions > 0;
  const ask = (what: 'signOut' | 'clearUrl' | 'unpublish') =>
    confirmDialog({
      title: t(`remote.cloud.${what}Title`),
      message: t(`remote.cloud.${what}Confirm`, { url: configuredUrl || cloud.url, n: cloud.activeSessions }),
      confirm: t(`remote.cloud.${what}Yes`),
      danger: true,
    });

  const clearUrl = async () => {
    if (!canClearUrl) return;
    if (cloud.signedIn && configuredUrl !== '' && (cloud.published || live) && !(await ask('clearUrl'))) return;
    setActionErr(undefined);
    setUrlDraft('');
    setLocalPending(undefined);
    if (configuredUrl !== '') {
      setBusy(true);
      try {
        await save(RemoteSetting.CloudUrl, '');
      } finally {
        setBusy(false);
      }
    }
  };

  const doStartLogin = async () => {
    if (busy) return;
    setActionErr(undefined);
    setBusy(true);
    try {
      const res = await startCloudLogin();
      if (res.ok) {
        setLocalPending(res.data);
        onChanged();
      } else {
        setActionErr(codeText(res.error));
      }
    } finally {
      setBusy(false);
    }
  };

  const doCancelLogin = async () => {
    if (busy) return;
    setActionErr(undefined);
    setBusy(true);
    try {
      const res = await cancelCloudLogin();
      if (res.ok) {
        setLocalPending(undefined);
        onChanged();
      } else {
        setActionErr(codeText(res.error));
      }
    } finally {
      setBusy(false);
    }
  };

  const doLogout = async () => {
    if (busy) return;
    if ((cloud.published || live) && !(await ask('signOut'))) return;
    setActionErr(undefined);
    setBusy(true);
    try {
      const res = await logoutCloud();
      if (res.ok) {
        setLocalPending(undefined);
        onChanged();
      } else {
        setActionErr(codeText(res.error));
      }
    } finally {
      setBusy(false);
    }
  };

  const togglePublish = async () => {
    if (publishState?.locked === true || busy) return;
    if (publishOn && live && !(await ask('unpublish'))) return;
    setActionErr(undefined);
    setBusy(true);
    try {
      await save(RemoteSetting.CloudPublish, !publishOn);
    } finally {
      setBusy(false);
    }
  };

  const badges = (
    <>
      {cloud.signedIn ? (
        <>
          {cloud.published ? (
            <span className="tag remote-on" data-testid="remote-cloud-published">
              {t('remote.cloud.published')}
            </span>
          ) : (
            <span className="tag" data-testid="remote-cloud-published">
              {t('remote.off')}
            </span>
          )}
          <span className={`tag ${cloud.connected ? 'remote-on' : ''}`} data-testid="remote-cloud-connection">
            {t(cloud.connected ? 'remote.cloud.connected' : 'remote.cloud.offline')}
          </span>
          <span className={`tag ${cloud.rtcAvailable ? 'remote-on' : 'remote-warn'}`} data-testid="remote-cloud-rtc">
            {t(cloud.rtcAvailable ? 'remote.cloud.rtcReady' : 'remote.cloud.rtcUnavailableBadge')}
          </span>
          <span className="tag" data-testid="remote-cloud-sessions">
            {t('remote.cloud.activeSessions', { n: cloud.activeSessions })}
          </span>
        </>
      ) : (
        <span className="tag">{t('remote.off')}</span>
      )}
      {locked && (
        <span className="tag" data-testid="remote-cloud-locked">
          <Lock aria-hidden /> {t('remote.locked')}
        </span>
      )}
    </>
  );

  return (
    <Card title={t('remote.cloud.title')} badges={badges} desc={t('remote.cloud.desc')} testId="remote-cloud">
      <div className="remote-fields">
        <label className="remote-label" htmlFor="remote-cloud-url">
          {t('remote.cloud.url')}
        </label>
        <div className="remote-field">
          <div className="remote-inline">
            <input
              id="remote-cloud-url"
              className="settings-input"
              value={urlDraft}
              disabled={locked || busy}
              spellCheck={false}
              aria-label={t('remote.cloud.url')}
              aria-invalid={urlProblem ? true : undefined}
              placeholder={t('remote.cloud.urlPlaceholder')}
              onChange={(e) => setUrlDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void saveUrl();
                if (e.key === 'Escape') {
                  e.stopPropagation();
                  setUrlDraft(configuredUrl);
                }
              }}
            />
            <button type="button" className="sm primary" data-action="cloud-url-save" disabled={!canSaveUrl} onClick={() => void saveUrl()}>
              {t('remote.cloud.save')}
            </button>
            <button type="button" className="sm" data-action="cloud-url-clear" disabled={!canClearUrl} onClick={() => void clearUrl()}>
              {t('remote.cloud.clear')}
            </button>
          </div>
          {urlProblem && <span className="error small">{urlProblem}</span>}
          <span className="setting-desc">{t('remote.cloud.urlDesc')}</span>
        </div>
      </div>
      {locked && <Locked />}

      {configuredUrl !== '' && !cloud.signedIn && (
        <div className="remote-subcard remote-cloud-login">
          {pending ? (
            <div className="remote-cloud-login" data-testid="remote-cloud-login-pending">
              <div className="setting-title">{t('remote.cloud.loginTitle')}</div>
              <p className="setting-desc">{t('remote.cloud.loginDesc')}</p>
              <div className="remote-pair-secret">
                <code data-testid="remote-cloud-user-code">{pending.userCode}</code>
                <CopyButton text={pending.userCode} label={t('remote.cloud.copyCode')} />
              </div>
              <div className="remote-inline">
                <button
                  type="button"
                  className="sm primary ui-copy-text"
                  data-action="cloud-open-verify"
                  disabled={pendingExpired}
                  onClick={() => openVerificationUrl(pending.verificationUrlComplete)}
                >
                  <ExternalLink aria-hidden />
                  <span>{t('remote.cloud.openVerification')}</span>
                </button>
                <button type="button" className="sm" data-action="cloud-login-cancel" disabled={busy} onClick={() => void doCancelLogin()}>
                  {t('dialog.cancel')}
                </button>
                <span className="muted small" data-testid="remote-cloud-login-countdown">
                  {pendingExpired ? t('remote.cloud.loginExpired') : t('remote.pair.expiresIn', { time: formatCountdown(remaining) })}
                </span>
              </div>
              <div className="remote-fields">
                <span className="remote-label">{t('remote.cloud.verificationUrl')}</span>
                <CopyValue value={pending.verificationUrlComplete} label={t('remote.cloud.copyUrl')} testId="remote-cloud-verify-url" />
              </div>
              {!pendingExpired ? (
                <p className="muted small">{t('remote.cloud.loginWaiting')}</p>
              ) : (
                <div className="remote-inline">
                  <button
                    type="button"
                    className="sm primary"
                    data-action="cloud-login"
                    disabled={busy}
                    onClick={() => void doStartLogin()}
                  >
                    {t('remote.cloud.signIn')}
                  </button>
                </div>
              )}
            </div>
          ) : (
            <div className="remote-inline">
              <button type="button" className="sm primary" data-action="cloud-login" disabled={busy} onClick={() => void doStartLogin()}>
                {t('remote.cloud.signIn')}
              </button>
            </div>
          )}
        </div>
      )}

      {cloud.signedIn && (
        <div className="remote-subcard">
          <SettingItem
            data-testid="remote-cloud-account"
            title={t('remote.cloud.account')}
            description={
              <span className="remote-cloud-user">
                <strong>{cloud.user?.displayName || cloud.user?.username}</strong>
                {cloud.user?.displayName && cloud.user.displayName !== cloud.user.username && (
                  <span className="muted remote-mono"> @{cloud.user.username}</span>
                )}
                {cloud.user?.email && <span className="muted"> ({cloud.user.email})</span>}
              </span>
            }
            control={
              <button type="button" className="sm" data-action="cloud-logout" disabled={busy} onClick={() => void doLogout()}>
                {t('remote.cloud.signOut')}
              </button>
            }
          />
          <SettingItem
            title={t('remote.cloud.publish')}
            description={t('remote.cloud.publishDesc')}
            control={
              <Switch
                data-testid="remote-cloud-publish-switch"
                checked={publishOn}
                aria-label={t('remote.cloud.publish')}
                disabledReason={publishState?.locked === true ? { text: t('remote.lockedDesc') } : busy ? 'running' : undefined}
                onChange={() => void togglePublish()}
              />
            }
          />
          {!cloud.rtcAvailable && (
            <Callout kind="warning">
              <span data-testid="remote-cloud-rtc-warning">{t('remote.cloud.rtcUnavailable')}</span>
            </Callout>
          )}
        </div>
      )}

      {cloud.error && (
        <Callout kind="error">
          <span data-testid="remote-cloud-error" data-error={cloud.error}>
            {codeText(cloud.error)}
          </span>
        </Callout>
      )}
      {(err || actionErr) && (
        <p className="error small" role="alert">
          {err || actionErr}
        </p>
      )}
    </Card>
  );
}
