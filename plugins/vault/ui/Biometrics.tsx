// Biometrics in the vault's page of Settings (SettingsExtra.tsx): authenticators
// that can unlock the locked vault (proof.ts: the desktop app's Touch ID or
// Windows Hello, and WebAuthn credentials of browsers with PRF). Enrolling an
// authenticator requires the master passphrase so the hub can derive an
// extractable master key to wrap for the authenticator; removing one requires
// only confirmation while unlocked.
import { SettingItem } from '@host/settingItem';
import { IconButton, List, ListRow, Switch } from '@workspace/ui';
import { useState, useEffect, useRef, type ReactNode } from 'react';
import { Plus, Trash2 } from 'lucide-react';
import { confirmDialog } from '@workspace/ui/dialogState';
import { t } from '@host/i18n';
import { noManager } from './fields';
import { isVaultUnlocked, removeAuthenticator, unlockVault, useVault, VaultError, type Authenticator } from './api';
import { registerDesktop, registerWebAuthn, verifyUser, webauthnState } from './proof';
import { useCanUnlock, wayName } from './useWay';
import { confirmVaultWork, runVaultWork, useVaultWork } from './work';

const BIOMETRICS_WORK = 'biometrics:action';

const day = (iso?: string) => (iso ? new Date(iso).toLocaleDateString() : '');

/** Enrolling desktop biometrics waits for the passphrase beside its control. */
interface Ask {
  at: 'desktop';
  confirm: string;
  action?: string;
  fn(pass: string): Promise<unknown>;
}

/** The field a passphrase for one change is typed into. */
function PassInput({
  value,
  onChange,
  focus,
  disabled,
}: {
  value: string;
  onChange(v: string): void;
  focus?: boolean;
  disabled?: boolean;
}) {
  return (
    <input
      className="input"
      type="password"
      {...noManager}
      autoFocus={focus}
      data-field="guard-passphrase"
      placeholder={t('vault.passphrase')}
      aria-label={t('vault.passphrase')}
      disabled={disabled}
      value={value}
      onChange={(e) => onChange(e.target.value)}
    />
  );
}

/** The prompt the desktop app has (Touch ID, Windows Hello), if any. */
function useDesktopPrompt(): 'touchid' | 'hello' | null {
  const [prompt, setPrompt] = useState<'touchid' | 'hello' | null>(null);
  useEffect(() => {
    let live = true;
    void verifyUser()
      ?.available()
      .then(
        (a) => live && setPrompt(a),
        () => {},
      );
    return () => {
      live = false;
    };
  }, []);
  return prompt;
}

export function BiometricsSettings() {
  const status = useVault((s) => s.status);
  const guard = useVault((s) => s.guard);
  const unlock = useVault((s) => s.unlock);
  const unlocked = isVaultUnlocked(status);
  const prompt = useDesktopPrompt();
  const canUnlock = useCanUnlock();
  const [ask, setAsk] = useState<Ask>();
  const [adding, setAdding] = useState(false);
  const [label, setLabel] = useState('');
  const [pass, setPass] = useState('');
  const [err, setErr] = useState('');
  const bioState = useVaultWork(BIOMETRICS_WORK);
  const busy = bioState?.kind === 'running';
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  if (!status || status.setup) return null;
  const off = busy;

  const run = async (fn: () => Promise<unknown>) => {
    if (busy) return false;
    setErr('');
    const settled = await runVaultWork(BIOMETRICS_WORK, async () => {
      await fn();
    });
    if (mountedRef.current) {
      setPass('');
      if (settled?.kind === 'failed') setErr(settled.error);
    }
    return settled?.kind === 'done';
  };

  // While locked, the hub does not decrypt the authenticator list: unlock first.
  if (!guard || !unlocked)
    return (
      <div data-guard="">
        <h4 className="settings-group">{t('vault.guard.title')}</h4>
        <form
          className="vault-guard-form"
          data-form="unlock"
          onSubmit={(e) => {
            e.preventDefault();
            void run(() => unlockVault(pass));
          }}
        >
          <PassInput value={pass} onChange={setPass} />
          <button type="submit" className="primary" disabled={off || !pass}>
            {t('vault.unlock')}
          </button>
        </form>
        {err && <div className="callout error">{err}</div>}
      </div>
    );

  /** Ends whatever asks for the passphrase, and forgets what was typed. */
  const close = () => {
    setAsk(undefined);
    setAdding(false);
    setLabel('');
    setPass('');
    setErr('');
  };
  const submitAsk = async () => {
    if (ask && (await run(() => ask.fn(pass)))) setAsk(undefined);
  };
  const asking = (at: Ask['at']): ReactNode =>
    ask?.at === at && (
      <>
        <form
          className="vault-guard-form"
          data-form="guard-ask"
          onSubmit={(e) => {
            e.preventDefault();
            void submitAsk();
          }}
        >
          <PassInput value={pass} onChange={setPass} focus />
          <button type="button" onClick={close}>
            {t('dialog.cancel')}
          </button>
          <button className="primary" type="submit" data-action={ask.action ?? 'ask-confirm'} disabled={off || !pass}>
            {ask.confirm}
          </button>
        </form>
        {err && <div className="callout error">{err}</div>}
      </>
    );

  const state = webauthnState(guard);
  // The desktop app uses the system prompt: WebAuthn credentials are only
  // listed there so they can be removed.
  const inApp = !!verifyUser();
  const desktopAuth = guard.authenticators.find((a) => a.kind === 'desktop');
  const desktopWay = prompt === 'touchid' ? 'enclave' : prompt === 'hello' ? 'hello' : null;
  const desktopUsable = !!desktopAuth && !!desktopWay && !!unlock?.ways.includes(desktopWay);
  const switchable = !!prompt && canUnlock;
  const listed = guard.authenticators.filter((a) => a.kind === 'webauthn' || !switchable || !desktopUsable);

  const addWebAuthn = async () => {
    const ok = await run(async () => {
      if (!(await registerWebAuthn(label.trim(), pass))) throw new VaultError('proof_cancelled');
    });
    if (ok) close();
  };

  const remove = async (a: Authenticator) => {
    if (busy) return;
    const settled = await confirmVaultWork(
      BIOMETRICS_WORK,
      (signal) =>
        confirmDialog(
          {
            title: t('vault.guard.removeTitle'),
            message: t('vault.guard.removeMessage', { label: a.label }),
            confirm: t('vault.guard.remove'),
            danger: true,
          },
          signal,
        ),
      async () => {
        await removeAuthenticator(a.id);
      },
    );
    if (!settled || !mountedRef.current) return;
    if (settled.kind === 'done') close();
    else if (settled.kind === 'failed') {
      close();
      setErr(settled.error);
    }
  };

  return (
    <div data-guard="">
      <h4 className="settings-group">{t('vault.guard.title')}</h4>
      {switchable && prompt && (
        <SettingItem
          data-switch="desktop"
          title={t('vault.guard.desktop', { way: wayName(prompt) })}
          control={
            <Switch
              checked={desktopUsable || ask?.action === 'desktop-confirm'}
              disabled={off}
              aria-label={t('vault.guard.desktop', { way: wayName(prompt) })}
              onChange={(next) => {
                if (!next) {
                  if (desktopUsable && desktopAuth) void remove(desktopAuth);
                  else close();
                  return;
                }
                close();
                // Enrolling requires the passphrase to derive an extractable key for wrapping.
                setAsk({
                  at: 'desktop',
                  confirm: t('vault.guard.desktopOn', { way: wayName(prompt) }),
                  action: 'desktop-confirm',
                  fn: async (typed) => {
                    const added = await registerDesktop(t('vault.guard.desktopLabel', { way: wayName(prompt) }), typed);
                    if (!added) throw new VaultError('proof_cancelled');
                  },
                });
              }}
            />
          }
        >
          {asking('desktop')}
        </SettingItem>
      )}
      {(!inApp || listed.length > 0) && (
        <SettingItem
          data-webauthn=""
          title={t('vault.guard.webauthn')}
          description={
            state === 'untrusted' ? (
              <span data-note="untrusted">{t('vault.guard.untrusted')}</span>
            ) : state === 'unavailable' ? (
              t('vault.guard.unavailable')
            ) : undefined
          }
          control={
            !adding &&
            state === 'ready' && (
              <button
                type="button"
                className="sm"
                data-action="add-webauthn"
                disabled={off}
                onClick={() => {
                  close();
                  setAdding(true);
                }}
              >
                <Plus aria-hidden /> {t('vault.guard.addWebauthn')}
              </button>
            )
          }
          wide={
            listed.length > 0 && (
              <List label={t('vault.guard.webauthn')} flush>
                {listed.map((a) => (
                  <ListRow
                    key={a.id}
                    data-auth={a.id}
                    title={a.label}
                    meta={[
                      a.origin || a.rpId,
                      t('vault.guard.added', { date: day(a.created) }),
                      a.lastUsed && t('vault.guard.lastUsed', { date: day(a.lastUsed) }),
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                    actions={
                      <IconButton
                        icon={Trash2}
                        label={t('vault.guard.remove')}
                        data-action="remove-auth"
                        disabledReason={busy ? 'running' : undefined}
                        onPress={() => void remove(a)}
                      />
                    }
                  />
                ))}
              </List>
            )
          }
        >
          {adding && (
            <>
              <form
                className="vault-guard-form"
                data-form="webauthn"
                onSubmit={(e) => {
                  e.preventDefault();
                  void addWebAuthn();
                }}
              >
                <input
                  className="input"
                  data-field="auth-label"
                  autoFocus
                  placeholder={t('vault.guard.label')}
                  aria-label={t('vault.guard.label')}
                  maxLength={64}
                  value={label}
                  onChange={(e) => setLabel(e.target.value)}
                />
                <PassInput value={pass} onChange={setPass} />
                <button type="button" onClick={close}>
                  {t('dialog.cancel')}
                </button>
                <button className="primary" type="submit" disabled={off || !label.trim() || !pass}>
                  {t('vault.guard.add')}
                </button>
              </form>
              {err && <div className="callout error">{err}</div>}
            </>
          )}
        </SettingItem>
      )}
      {err && !ask && !adding && <div className="callout error">{err}</div>}
    </div>
  );
}
