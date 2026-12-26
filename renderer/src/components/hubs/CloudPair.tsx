import { useWindow } from '@workspace/ui/window';
import { useEffect, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import type { DesktopCloudResult, PairedHubSummary } from '@workspace/desktop-contract';
import { APP_SLUG } from '@workspace/client-core/brand';
import { safeWebUrl } from '@workspace/client-core/webUrl';
import { cloudUrlRefusal, normalizeCloudUrl } from '@workspace/hub-contract/remote';
import { StatusDot } from '@workspace/ui/Badge';
import { IconButton } from '@workspace/ui/IconButton';
import { ListRow } from '@workspace/ui/ListRow';
import { NoticeBar } from '@workspace/ui/NoticeBar';
import { Spinner } from '@workspace/ui/Spinner';
import { useSecondTick } from '@workspace/ui/scheduler';
import { t } from '../../i18n';
import { codeText } from '../../lib/api';
import { cloudCommand, signOutDesktopCloud } from './hubOps';

type Add = { purpose: 'add'; hubs: readonly PairedHubSummary[]; onAdded: () => void };
type Publish = { purpose: 'publish'; url: string; onBound: () => void };
type Phase<P extends DesktopCloudResult['phase']> = Extract<DesktopCloudResult, { phase: P }>;
const describe = (code: string) => codeText(code, 'hubs.pairError');

function TimeLeft({ until }: { until: number }) {
  const now = useSecondTick(true);
  const sec = Math.max(0, Math.ceil((until - now) / 1000));
  return (
    <span className="hub-switcher-note">
      {t('hubs.cloud.expires', { time: Math.floor(sec / 60) + ':' + String(sec % 60).padStart(2, '0') })}
    </span>
  );
}

/** A shared device-code sign-in for the switcher and the built-in publisher.
 * The shell keeps the device code and token even if this view closes. */
export function DesktopCloudAccount(props: Add | Publish) {
  const window = useWindow();

  const [state, setState] = useState<Phase<'signedIn' | 'signedOut' | 'pending'>>();
  const [error, setError] = useState('');
  const [url, setUrl] = useState('');
  const [busy, setBusy] = useState(false);
  const request = useRef(0);
  const receive = (res: DesktopCloudResult) => {
    if (res.phase === 'error') {
      setError(describe(res.error));
      setState((prev) => (prev?.phase === 'signedIn' && res.error !== 'cloud_auth_expired' ? prev : { phase: 'signedOut' }));
    } else if (res.phase === 'signedOut' || res.phase === 'signedIn' || res.phase === 'pending') {
      setState(res);
      if (res.phase === 'signedOut' && res.url) setUrl(res.url);
    }
  };
  const pending = state?.phase === 'pending' ? state.userCode : undefined;
  useEffect(() => {
    if (state && !pending) return;
    const seq = ++request.current;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      const result = await cloudCommand({ action: 'status' });
      if (request.current !== seq) return;
      receive(result);
      if (result.phase === 'pending') timer = setTimeout(poll, 1000);
    };
    if (!pending) void poll();
    else timer = setTimeout(poll, 1000);
    return () => {
      clearTimeout(timer);
      request.current++;
    };
  }, [pending, !!state]);
  const server = props.purpose === 'publish' ? props.url : url.trim();
  const invalid = !!cloudUrlRefusal(server);
  const act = async (action: 'login' | 'bind' | 'cancelLogin' | 'logout') => {
    const seq = ++request.current;
    setBusy(true);
    setError('');
    const res =
      action === 'logout' ? await signOutDesktopCloud() : await cloudCommand(action === 'login' ? { action, url: server } : { action });
    if (request.current !== seq) return;
    setBusy(false);
    if (!res) return;
    receive(res);
    if (action === 'bind' && res.phase === 'signedIn' && props.purpose === 'publish') props.onBound();
  };
  return (
    <div className="hub-pair-form" data-testid="desktop-cloud">
      {!state && <Spinner />}
      {state?.phase === 'signedOut' && (
        <form
          className="hub-pair-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (!busy && server && !invalid) void act('login');
          }}
        >
          {props.purpose === 'add' && (
            <label className="hub-pair-field">
              <span className="hub-pair-label">{t('hubs.cloud.address')}</span>
              <input
                type="url"
                required
                value={url}
                placeholder={t('hubs.cloud.addressHint')}
                autoComplete="off"
                spellCheck={false}
                aria-invalid={invalid}
                onChange={(e) => setUrl(e.target.value)}
              />
            </label>
          )}
          {invalid && <span className="hub-pair-invalid">{describe('invalid_address')}</span>}
          <div className="hub-switcher-actions">
            <button type="submit" className="sm primary" disabled={!server || invalid || busy}>
              {t('hubs.cloud.signIn')}
            </button>
          </div>
        </form>
      )}
      {state?.phase === 'pending' && (
        <>
          <span className="hub-switcher-note">{t('hubs.cloud.loginHint')}</span>
          <code className="hub-pair-fingerprint">{state.userCode}</code>
          <div className="hub-switcher-meta ellipsis">{state.verificationUrl}</div>
          <div className="hub-switcher-actions">
            <button
              type="button"
              className="sm primary"
              onClick={() => {
                const url = safeWebUrl(state.verificationUrlComplete);
                if (url) window.open(url, '_blank', 'noopener,noreferrer');
              }}
            >
              {t('hubs.cloud.open')}
            </button>
            <button type="button" className="sm" disabled={busy} onClick={() => void act('cancelLogin')}>
              {t('hubs.cancel')}
            </button>
            <TimeLeft until={state.expiresAt} />
          </div>
        </>
      )}
      {state?.phase === 'signedIn' && (
        <>
          <div className="hub-switcher-row-top">
            <strong className="hub-switcher-name">{state.username}</strong>
            <button type="button" className="sm" disabled={busy} onClick={() => void act('logout')}>
              {t('hubs.cloud.signOut')}
            </button>
          </div>
          <div className="hub-switcher-meta ellipsis">{state.url}</div>
          {props.purpose === 'publish' ? (
            invalid || state.url !== normalizeCloudUrl(server) ? (
              <NoticeBar tone="warning" text={describe('cloud_account_mismatch')} />
            ) : (
              <div className="hub-switcher-actions">
                <button type="button" className="sm primary" disabled={busy} onClick={() => void act('bind')}>
                  {t('hubs.cloud.bind')}
                </button>
              </div>
            )
          ) : (
            <Directory
              {...props}
              onExpired={() => {
                setState({ phase: 'signedOut', url: state.url });
                setUrl(state.url);
                setError(describe('cloud_auth_expired'));
              }}
            />
          )}
        </>
      )}
      {error && <NoticeBar tone="danger" text={error} />}
    </div>
  );
}

function Directory({ hubs, onAdded, onExpired }: Add & { onExpired: () => void }) {
  const [items, setItems] = useState<Phase<'directory'>['hubs']>();
  const [verification, setVerification] = useState<Phase<'verify'>>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const seq = useRef(0);
  const claim = useRef<string | undefined>(undefined);
  const run = async (cmd: Parameters<typeof cloudCommand>[0]) => {
    const key = ++seq.current;
    setBusy(true);
    setError('');
    const res = await cloudCommand(cmd);
    if (seq.current !== key) {
      if (res.phase === 'verify') void cloudCommand({ action: 'cancel', attemptId: res.attemptId });
      return;
    }
    setBusy(false);
    if (res.phase === 'verify') {
      claim.current = res.attemptId;
      setVerification(res);
      return;
    }
    if (res.phase === 'directory') setItems(res.hubs);
    else if (res.phase === 'paired') {
      claim.current = undefined;
      onAdded();
    } else if (res.phase === 'signedOut' || (res.phase === 'error' && res.error === 'cloud_auth_expired')) onExpired();
    else if (res.phase === 'error') {
      claim.current = undefined;
      setVerification(undefined);
      setError(describe(res.error));
    }
  };
  const withdraw = () => {
    seq.current++;
    const attemptId = claim.current;
    claim.current = undefined;
    if (attemptId) void cloudCommand({ action: 'cancel', attemptId });
  };
  useEffect(() => {
    void run({ action: 'directory' });
    return withdraw;
  }, []);
  useEffect(() => {
    if (!verification) return;
    const timer = setTimeout(
      () => {
        withdraw();
        setVerification(undefined);
        setError(describe('pairing_expired'));
        setBusy(false);
      },
      Math.max(0, verification.expiresAt - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [verification]);
  if (verification)
    return (
      <>
        <span className="hub-switcher-note">{t('hubs.cloud.compare')}</span>
        <span className="hub-pair-label">{t('hubs.cloud.hubKey')}</span>
        <code className="hub-pair-fingerprint">{verification.hubFingerprint}</code>
        <span className="hub-pair-label">{t('hubs.cloud.deviceKey')}</span>
        <code className="hub-pair-fingerprint">{verification.fingerprint}</code>
        <TimeLeft until={verification.expiresAt} />
        <div className="hub-switcher-actions">
          <button
            type="button"
            className="sm"
            onClick={() => {
              withdraw();
              setVerification(undefined);
              setBusy(false);
            }}
          >
            {t('hubs.cancel')}
          </button>
          {busy ? (
            <span role="status">{t('hubs.cloud.waiting')}</span>
          ) : (
            <button type="button" className="sm primary" onClick={() => void run({ action: 'confirm', attemptId: verification.attemptId })}>
              {t('hubs.cloud.confirm')}
            </button>
          )}
        </div>
      </>
    );
  return (
    <>
      <div className="hub-switcher-row-top">
        <span className="hub-switcher-note">{t('hubs.cloud.hint', { command: APP_SLUG + ' pair --cloud' })}</span>
        <IconButton
          icon={RefreshCw}
          label={t('ui.refresh')}
          busy={busy}
          disabledReason={busy ? 'running' : undefined}
          onPress={() => void run({ action: 'directory' })}
        />
      </div>
      {error && <NoticeBar tone="danger" text={error} />}
      {items?.length === 0 && <span className="hub-switcher-note">{t('hubs.cloud.empty')}</span>}
      {items?.map((h) => {
        const paired = hubs.some((hub) => hub.id === h.id);
        return (
          <ListRow
            key={h.id}
            icon={<StatusDot status={h.online ? 'running' : 'offline'} />}
            title={h.name}
            meta={paired ? t('hubs.cloud.paired') : t(h.online ? 'ui.status.online' : 'ui.status.offline')}
            actions={
              paired ? undefined : (
                <button
                  type="button"
                  className="sm"
                  disabled={busy || !h.online}
                  onClick={() => void run({ action: 'pair', id: h.id, hubId: h.hubId, hubPubkey: h.hubPubkey })}
                >
                  {t('hubs.cloud.request')}
                </button>
              )
            }
          />
        );
      })}
    </>
  );
}
