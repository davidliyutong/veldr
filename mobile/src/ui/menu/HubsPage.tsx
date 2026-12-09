// Hubs and pairing: the Cloud account (signing in is needed only for Hubs
// paired through the Cloud), the Hubs paired on this phone (each its own
// page), pairing another, and the Hubs the Cloud account published.
import { useEffect, useState, type FormEvent } from 'react';
import { ExternalLink, LogOut, Plus, RefreshCw, Server, UserRound } from 'lucide-react';
import { StatusDot } from '../../../../web/src/ui/Badge.tsx';
import { Dialog } from '../../../../web/src/ui/Dialog.tsx';
import { ListRow } from '../../../../web/src/ui/ListRow.tsx';
import { useApp } from '../../app/context.ts';
import { navigate } from '../../app/navigation.ts';
import type { CloudUser } from '../../auth/cloudClient.ts';
import { t } from '../../i18n/index.ts';
import { hubLabel, shortHubFingerprint } from '../../model/hubName.ts';
import { CONNECTION_STATUS } from '../../model/status.ts';
import { useMobileStore } from '../../state/mobileStore.ts';
import { LOCAL_ACCOUNT_ID, type HubPairingRecord } from '../../storage/index.ts';
import { errorText } from '../errorText.ts';
import { Group, Note, Rows } from '../Page.tsx';
import { MenuFrame, MenuRow } from './MenuLayer.tsx';

function identity(user: CloudUser): string | undefined {
  const parts: string[] = [];
  if (user.display_name && user.display_name !== user.username) parts.push(user.username);
  if (user.email) parts.push(user.email);
  return parts.length > 0 ? parts.join(' · ') : undefined;
}

/** A paired Hub's state: the active one's connection, else not connected. */
export function useHubState(p: HubPairingRecord): { readonly status: keyof typeof CONNECTION_STATUS; readonly text: string } {
  const active = useMobileStore((s) => s.activeHubId === p.hubId);
  const status = useMobileStore((s) => (active ? s.connectionStatus : 'disconnected'));
  const how = p.accountId === LOCAL_ACCOUNT_ID ? t('hubs.direct') : t('hubs.viaCloud');
  return { status, text: `${t(`status.${status}`)} · ${how}` };
}

function PairedHubRow({ pairing }: { readonly pairing: HubPairingRecord }) {
  const { status, text } = useHubState(pairing);
  const active = useMobileStore((s) => s.activeHubId === pairing.hubId);
  return (
    <MenuRow
      icon={
        <span className="m-lead">
          <StatusDot status={CONNECTION_STATUS[status]} title={t(`status.${status}`)} />
          <Server />
        </span>
      }
      title={hubLabel(pairing)}
      meta={[active ? t('hubs.active') : null, text, shortHubFingerprint(pairing.hubPubkey)].filter(Boolean).join(' · ')}
      onOpen={() => navigate({ page: 'menu', menu: 'hub', hubId: pairing.hubId })}
      row={`hub:${pairing.hubId}`}
    />
  );
}

/** Signing out asks first: it hides the Cloud's Hubs and ends their
 * lock-screen notifications on this phone. */
function SignOutDialog({ onDone }: { readonly onDone: () => void }) {
  const { auth } = useApp();
  const [busy, setBusy] = useState(false);
  return (
    <Dialog title={t('auth.signOutTitle')} onCancel={onDone} data-dialog="sign-out">
      <div className="dialog-body">{t('auth.signOutBody')}</div>
      <div className="dialog-actions">
        <button type="button" autoFocus onClick={onDone}>
          {t('dialog.cancel')}
        </button>
        <button
          type="button"
          className="primary danger"
          disabled={busy}
          onClick={() => {
            setBusy(true);
            void auth.handleLogout().finally(onDone);
          }}
        >
          {t('auth.signOut')}
        </button>
      </div>
    </Dialog>
  );
}

/** Signing in to the Cloud, with a second factor when the account has one. */
function SignIn() {
  const { hub, auth } = useApp();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async (e: FormEvent, action: () => Promise<void>) => {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      await action();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };
  const info = hub.cloudInfo;
  const setupUrl = auth.cloudPublicUrl ? `${auth.cloudPublicUrl}/setup` : null;

  if (hub.mfaPending) {
    return (
      <form className="m-form" data-testid="cloud-auth-card" onSubmit={(e) => void run(e, () => auth.handleVerifyMfa(code.trim()))}>
        <p className="m-form-hint">{t('auth.mfaHint')}</p>
        <label className="m-field">
          <span>{t('auth.mfaCodeLabel')}</span>
          <input
            id="mobile-auth-mfa-code"
            className="input mono"
            inputMode="numeric"
            autoComplete="one-time-code"
            value={code}
            onChange={(e) => setCode(e.target.value)}
            placeholder={t('auth.mfaCodePlaceholder')}
            required
          />
        </label>
        <div className="m-buttons">
          <button type="submit" className="primary" disabled={busy || !code.trim()}>
            {t('auth.mfaVerify')}
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              setCode('');
              void auth.handleLogout();
            }}
          >
            {t('auth.mfaCancel')}
          </button>
        </div>
        {error && (
          <p className="m-form-error" role="alert">
            {error}
          </p>
        )}
      </form>
    );
  }

  return (
    <form
      className="m-form"
      data-testid="cloud-auth-card"
      onSubmit={(e) =>
        void run(e, async () => {
          await auth.handleLogin(username.trim(), password);
          setPassword('');
        })
      }
    >
      <p className="m-form-hint">{t('auth.signInHint')}</p>
      {info?.setup_required && (
        <p className="m-form-hint">
          {t('auth.setupRequired')}{' '}
          {setupUrl && (
            <a href={setupUrl} target="_blank" rel="noopener noreferrer">
              {t('auth.openSetup')}
            </a>
          )}
        </p>
      )}
      <label className="m-field">
        <span>{t('auth.usernameLabel')}</span>
        <input
          id="mobile-auth-username"
          className="input"
          autoComplete="username"
          autoCapitalize="none"
          spellCheck={false}
          value={username}
          onChange={(e) => setUsername(e.target.value)}
          placeholder={t('auth.usernamePlaceholder')}
          required
        />
      </label>
      <label className="m-field">
        <span>{t('auth.passwordLabel')}</span>
        <input
          id="mobile-auth-password"
          type="password"
          className="input"
          autoComplete="current-password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          placeholder={t('auth.passwordPlaceholder')}
          required
        />
      </label>
      <div className="m-buttons">
        <button type="submit" className="primary" disabled={busy}>
          {t('auth.signIn')}
        </button>
        {info?.oidc_enabled && (
          <button type="button" disabled={busy} onClick={auth.handleOidcLogin}>
            {info.oidc_button_label?.trim() || t('auth.oidcSignIn')}
          </button>
        )}
      </div>
      {error && (
        <p className="m-form-error" role="alert">
          {error}
        </p>
      )}
    </form>
  );
}

export function HubsPage() {
  const { hub, auth } = useApp();
  const account = useMobileStore((s) => s.account);
  const pairings = useMobileStore((s) => s.pairings);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [signingOut, setSigningOut] = useState(false);
  // Why the page opened in place of a notification's or a link's Hub, said
  // until the page is left.
  const note = useMobileStore((s) => s.hubsNote);
  useEffect(() => () => useMobileStore.getState().setHubsNote(null), []);
  const cloudEnabled = hub.cloud !== null;
  const settingsUrl = auth.cloudPublicUrl ? `${auth.cloudPublicUrl}/settings` : null;

  return (
    <MenuFrame title={t('menu.hubs')}>
      {note && (
        <Note tone="error">
          <span data-note={note}>{note === 'signIn' ? t('hubs.noteSignIn') : t('hubs.noteNotPaired')}</span>
        </Note>
      )}
      <Group title={t('hubs.title')}>
        <Rows label={t('hubs.title')}>
          {pairings.map((p) => (
            <PairedHubRow key={p.nsKey} pairing={p} />
          ))}
          <MenuRow icon={<Plus />} title={t('hubs.pairNew')} onOpen={() => navigate({ page: 'menu', menu: 'pair' })} row="pair" />
        </Rows>
        {pairings.length === 0 && <Note>{t('hubs.empty')}</Note>}
      </Group>

      {cloudEnabled && (
        <Group title={hub.mfaPending ? t('auth.mfaTitle') : t('auth.cloudTitle')}>
          {account && !hub.mfaPending ? (
            <Rows>
              <ListRow
                icon={<UserRound />}
                title={t('auth.signedInAs', { user: account.display_name || account.username })}
                meta={identity(account)}
                actions={
                  <button
                    type="button"
                    className="icon"
                    aria-label={t('auth.signOut')}
                    title={t('auth.signOut')}
                    onClick={() => setSigningOut(true)}
                  >
                    <LogOut />
                  </button>
                }
                data-testid="cloud-auth-card"
              />
              {settingsUrl && (
                <ListRow
                  icon={<ExternalLink />}
                  title={
                    <a className="m-link" href={settingsUrl} target="_blank" rel="noopener noreferrer">
                      {t('auth.manageAccount')}
                    </a>
                  }
                />
              )}
            </Rows>
          ) : (
            <SignIn />
          )}
        </Group>
      )}

      {cloudEnabled && account && !hub.mfaPending && (
        <Group
          title={t('hubs.publishedTitle')}
          actions={
            <button
              type="button"
              className="icon"
              aria-label={t('hubs.refresh')}
              title={t('hubs.refresh')}
              disabled={refreshing}
              onClick={() => {
                setRefreshing(true);
                setRefreshError(null);
                void auth
                  .handleRefreshDirectoryHubs()
                  .catch((err: unknown) => setRefreshError(errorText(err)))
                  .finally(() => setRefreshing(false));
              }}
            >
              <RefreshCw className={refreshing ? 'spin' : undefined} />
            </button>
          }
        >
          <div data-testid="published-hubs-card">
            {refreshError && <Note tone="error">{refreshError}</Note>}
            <Rows label={t('hubs.publishedTitle')}>
              {hub.directoryHubs.map((d) => {
                const paired = pairings.find((p) => p.accountId === account.id && p.hubId === d.hubId);
                return (
                  <ListRow
                    key={d.hubId}
                    icon={
                      <span className="m-lead">
                        <StatusDot status={d.online ? 'running' : 'offline'} title={d.online ? t('hubs.online') : t('hubs.offline')} />
                        <Server />
                      </span>
                    }
                    title={hubLabel({ hubId: d.hubId, hubName: d.name, hubPubkey: d.hubPubkey })}
                    meta={[d.online ? t('hubs.online') : t('hubs.offline'), paired ? t('hubs.pairedBadge') : t('hubs.notPairedHint')].join(
                      ' · ',
                    )}
                    onOpen={() =>
                      paired ? navigate({ page: 'menu', menu: 'hub', hubId: paired.hubId }) : navigate({ page: 'menu', menu: 'pair' })
                    }
                    data-row={`published:${d.hubId}`}
                  />
                );
              })}
            </Rows>
            {hub.directoryHubs.length === 0 && !refreshError && <Note>{t('hubs.publishedEmpty')}</Note>}
          </div>
        </Group>
      )}
      {signingOut && <SignOutDialog onDone={() => setSigningOut(false)} />}
    </MenuFrame>
  );
}
