// Biometrics in the vault's page of Settings (SettingsExtra.tsx): what
// stands in for the passphrase (proof.ts: the desktop app's Touch ID or
// Windows Hello, WebAuthn credentials of browsers with PRF), which also
// unlocks the locked vault, the rule that every Allow needs it, and the
// apps exempt from asking. One added before unlock entries only approves
// until it is added again. The hub shows them to a page with a session
// only: without one the page asks for the passphrase to unlock first.
// Changes need a session the passphrase opened (a page whose session a
// proof opened asks for the passphrase first), and adding an
// authenticator or an exemption the passphrase again with the request.
// The passphrase is asked beside the control whose change needs it, when
// that change is made, and dropped once it was sent: no field of the page
// holds it between changes. Each is a setting's row (SettingItem): its
// name and what it does, its switch or button at the end, its list and the
// passphrase's field under it.
import { SettingItem } from '../../components/settings/SettingItem';
import { Combobox, Dropdown, IconButton, List, ListRow, Switch } from '../../ui';
import { useState, useEffect, type ReactNode } from 'react';
import { Plus, Trash2 } from 'lucide-react';
import { confirmDialog } from '../../dialog';
import { t } from '../../i18n';
import { useStore } from '../../state/store';
import { noManager } from './fields';
import {
  addExemption,
  appOf,
  errorText,
  openSession,
  removeAuthenticator,
  removeExemption,
  setVerifyEachAllow,
  useVault,
  VaultCode,
  VaultError,
  type Authenticator,
  type VaultExemption,
} from './api';
import { registerDesktop, registerWebAuthn, verifyUser, webauthnState } from './proof';
import { machineItems } from './shared';
import { useCanUnlock, wayName } from './useWay';

const day = (iso?: string) => (iso ? new Date(iso).toLocaleDateString() : '');

/** A change that waits for the passphrase, asked beside its control. */
interface Ask {
  at: 'desktop' | 'webauthn' | 'verify' | 'exempt';
  /** The button that makes the change. */
  confirm: string;
  /** That button's data-action. */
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

export function BiometricsSettings({ viewOnly }: { viewOnly: boolean }) {
  const status = useVault((s) => s.status);
  const guard = useVault((s) => s.guard);
  const session = useVault((s) => s.session);
  const sessionProof = useVault((s) => s.sessionProof);
  const prompt = useDesktopPrompt();
  const canUnlock = useCanUnlock();
  const [ask, setAsk] = useState<Ask>();
  const [adding, setAdding] = useState(false);
  const [label, setLabel] = useState('');
  const [pass, setPass] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  if (!status || status.setup) return null;
  const askPass = !session || sessionProof;
  const off = viewOnly || busy;

  /** Runs a change after a session the passphrase opened. The passphrase
   * typed for it is dropped whatever came of it. */
  const run = async (fn: () => Promise<unknown>, typed = '') => {
    setErr('');
    setBusy(true);
    try {
      // Adding takes the passphrase again in its body; the session is for
      // the route.
      if (askPass) await openSession(typed);
      await fn();
      return true;
    } catch (e) {
      setErr(e instanceof VaultError && e.code === VaultCode.Passphrase ? t('vault.guard.needPassphrase') : errorText(e));
      return false;
    } finally {
      setBusy(false);
      setPass('');
    }
  };

  // Without a session (or while the hub does not hold the key) the hub
  // shows none of this: the passphrase unlocks it first.
  if (!guard?.full || !session)
    return (
      <div data-guard="">
        <h4 className="settings-group">{t('vault.guard.title')}</h4>
        <form
          className="vault-guard-form"
          data-form="unlock"
          onSubmit={(e) => {
            e.preventDefault();
            void run(async () => {}, pass);
          }}
        >
          <PassInput value={pass} onChange={setPass} disabled={viewOnly} />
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
  /** Makes a change: at once where the session is the passphrase's and the
   * change takes no passphrase of its own, else once it was typed beside
   * the control. */
  const change = (a: Ask, always = false) => {
    close();
    if (always || askPass) setAsk(a);
    else void run(() => a.fn(''));
  };
  const submitAsk = async () => {
    if (ask && (await run(() => ask.fn(pass), pass))) setAsk(undefined);
  };
  /** The passphrase asked for the change of the control at `at`. */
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
          <PassInput value={pass} onChange={setPass} focus disabled={viewOnly} />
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
  // The desktop app proves the user with the system's prompt: WebAuthn
  // credentials are only listed there, to be removed.
  const inApp = !!verifyUser();
  const desktopOn = guard.authenticators.find((a) => a.kind === 'desktop');
  // The desktop authenticator is the switch where the app can prompt and
  // keep an unlock key, and listed elsewhere (a browser, an app without
  // the Secure Enclave or Windows Hello), so it can be removed there.
  const switchable = !!prompt && canUnlock;
  const listed = guard.authenticators.filter((a) => a.kind === 'webauthn' || !switchable);
  /** The note on one added before unlock entries: it only approves. */
  const approvalsOnly = (a?: Authenticator) =>
    a?.unlock === false && (
      <span className="muted" data-note="approvals-only">
        {t('vault.guard.approvalsOnly')}
      </span>
    );

  const addWebAuthn = async () => {
    const ok = await run(async () => {
      if (!(await registerWebAuthn(label.trim(), pass))) throw new VaultError('proof_cancelled');
    }, pass);
    if (ok) close();
  };

  const remove = async (a: Authenticator, at: Ask['at']) => {
    const ok = await confirmDialog({
      title: t('vault.guard.removeTitle'),
      message: t('vault.guard.removeMessage', { label: a.label }),
      confirm: t('vault.guard.remove'),
      danger: true,
    });
    if (ok) change({ at, confirm: t('vault.guard.remove'), fn: () => removeAuthenticator(a.id) });
  };

  return (
    <div data-guard="">
      <h4 className="settings-group">{t('vault.guard.title')}</h4>
      {switchable && prompt && (
        <SettingItem
          data-switch="desktop"
          title={t('vault.guard.desktop', { way: wayName(prompt) })}
          description={desktopOn?.unlock === false ? approvalsOnly(desktopOn) : undefined}
          control={
            <Switch
              checked={!!desktopOn || ask?.action === 'desktop-confirm'}
              disabled={off}
              aria-label={t('vault.guard.desktop', { way: wayName(prompt) })}
              onChange={(next) => {
                if (!next) {
                  if (desktopOn) void remove(desktopOn, 'desktop');
                  else close();
                  return;
                }
                // Turning it on takes the passphrase with the request.
                change(
                  {
                    at: 'desktop',
                    confirm: t('vault.guard.desktopOn', { way: wayName(prompt) }),
                    action: 'desktop-confirm',
                    fn: async (typed) => {
                      const added = await registerDesktop(t('vault.guard.desktopLabel', { way: wayName(prompt) }), typed);
                      if (!added) throw new VaultError('proof_cancelled');
                    },
                  },
                  true,
                );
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
                    badge={approvalsOnly(a)}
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
                        disabledReason={viewOnly ? 'viewOnly' : busy ? 'running' : undefined}
                        onPress={() => void remove(a, 'webauthn')}
                      />
                    }
                  />
                ))}
              </List>
            )
          }
        >
          {asking('webauthn')}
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
                <PassInput value={pass} onChange={setPass} disabled={viewOnly} />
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
      <SettingItem
        data-switch="verify"
        title={t('vault.guard.verifyEach')}
        description={t('vault.guard.verifyEachText')}
        control={
          <Switch
            checked={guard.verifyEachAllow}
            disabled={off}
            aria-label={t('vault.guard.verifyEach')}
            onChange={(on) =>
              // Ending the rule takes the passphrase with the request.
              change({ at: 'verify', confirm: t('vault.save'), fn: (typed) => setVerifyEachAllow(on, on ? undefined : typed) }, !on)
            }
          />
        }
      >
        {asking('verify')}
      </SettingItem>
      <Exemptions
        list={guard.exempt}
        disabled={off}
        run={run}
        onStart={close}
        onRemove={(id) => change({ at: 'exempt', confirm: t('vault.guard.remove'), fn: () => removeExemption(id) })}
        asking={asking('exempt')}
      />
      {err && !ask && !adding && <div className="callout error">{err}</div>}
    </div>
  );
}

/** The apps exempt from asking, by machine, and adding one: its name (the
 * apps seen asking on the machine are offered), the machines and the
 * passphrase, which an exemption takes with it. */
function Exemptions({
  list,
  disabled,
  run,
  onStart,
  onRemove,
  asking,
}: {
  list: VaultExemption[];
  disabled: boolean;
  run(fn: () => Promise<unknown>, typed?: string): Promise<boolean>;
  /** An exemption is being written: what else asked for the passphrase ends. */
  onStart(): void;
  onRemove(id: string): void;
  /** The passphrase asked for a removal, if one waits for it. */
  asking: ReactNode;
}) {
  const machines = useStore((s) => s.machines);
  const viewOnly = useStore((s) => s.viewOnly);
  const order = useStore((s) => s.order);
  const log = useVault((s) => s.log);
  const [app, setApp] = useState('');
  const [picked, setPicked] = useState<string[]>([]);
  const [pass, setPass] = useState('');
  const label = (m: string) => machines[m]?.label ?? m;
  // The apps that asked on the machines chosen (or any), as the hub saw them.
  const seen = [...new Set(log.filter((a) => a.m && (!picked.length || picked.includes(a.m))).map((a) => appOf(a.process)))].filter(
    Boolean,
  );
  const name = app.trim();
  const drafting = !!name || picked.length > 0;
  useEffect(() => {
    if (drafting) onStart();
    else setPass('');
    // onStart is the page's own function, new with every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [drafting]);
  const add = async () => {
    const typed = pass;
    setPass('');
    if (await run(() => addExemption(name, picked, typed), typed)) {
      setApp('');
      setPicked([]);
    }
  };
  // The apps seen that complete what is typed, as suggestions.
  const typed = app.trim().toLowerCase();
  const offered = seen.filter((a) => a.toLowerCase() !== typed && a.toLowerCase().includes(typed));
  return (
    <SettingItem
      data-exempt=""
      title={t('vault.exempt.title')}
      description={t('vault.exempt.text')}
      wide={
        list.length > 0 && (
          <List label={t('vault.exempt.title')} flush>
            {list.map((e) => (
              <ListRow
                key={e.id}
                data-exemption={e.id}
                title={t('vault.exempt.on', { app: e.app, machine: label(e.machine) })}
                meta={t('vault.guard.added', { date: day(e.created) })}
                actions={
                  <IconButton
                    icon={Trash2}
                    label={t('vault.guard.remove')}
                    data-action="remove-exempt"
                    disabledReason={disabled ? (viewOnly ? 'viewOnly' : 'running') : undefined}
                    onPress={() => onRemove(e.id)}
                  />
                }
              />
            ))}
          </List>
        )
      }
    >
      {asking}
      <form
        className="vault-guard-form"
        data-form="exempt"
        onSubmit={(e) => {
          e.preventDefault();
          void add();
        }}
      >
        <Combobox<string>
          className="vault-exempt-app"
          inputClassName="input"
          data-field="exempt-app"
          placeholder={t('vault.exempt.app')}
          aria-label={t('vault.exempt.app')}
          label={t('vault.exempt.app')}
          maxLength={64}
          value={app}
          onChange={setApp}
          items={offered.map((a) => ({ value: a, label: a }))}
          onPick={(a) => setApp(a)}
        />
        <Dropdown
          multiple
          className="vault-machines-picker"
          aria-label={t('vault.exempt.machines')}
          label={t('vault.exempt.machines')}
          noneLabel={t('vault.access.pickMachines')}
          items={machineItems(order, machines, picked)}
          value={picked}
          onChange={setPicked}
        />
        {drafting && <PassInput value={pass} onChange={setPass} disabled={disabled} />}
        <button type="submit" disabled={disabled || !name || !picked.length || !pass}>
          <Plus aria-hidden /> {t('vault.exempt.add')}
        </button>
      </form>
    </SettingItem>
  );
}
