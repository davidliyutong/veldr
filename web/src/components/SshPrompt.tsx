// A machine's ssh sign-in as a prompt: the hub runs ssh on its host and
// passes what it asks (the account's password, a key's passphrase, a
// one-time code) to this dialog one question at a time (lib/sshLogin.ts).
// A password or passphrase can be remembered: the hub keeps it sealed in
// the Variable Vault once ssh has authenticated and signs in with it from
// then on. A key ssh has never seen is shown with its fingerprint, and an
// administrator may trust it here: ssh adds it to the hub's own known
// hosts. A key that changed is refused, and
// its old entry is removed in Settings › Machines.
//
// It stays a dialog (a question about security,
// docs/features/52-ui-components.md#guards): Use Terminal at the start, then
// Cancel, then the answer. The keyboard starts on Cancel while ssh connects,
// goes to the field ssh asks for, and to Cancel for a host key, never to
// Trust: trusting is not taken back here (only in Settings › Machines), so
// Enter alone never trusts a key. After a failure it is on Try Again. A
// button that cannot act says why in its tooltip.
import { useEffect, useRef, useState } from 'react';
import { t } from '../i18n';
import { ApiError, codeText, errorText } from '../lib/api';
import { cancelLogin, loginStep, secretStatus, type LoginStep, type SecretStatus } from '../lib/sshLogin';
import { useStore } from '../state/store';
import { Dialog, disabledTriggerProps, Spinner, Tooltip, type DisabledReason } from '../ui';

type Prompt = Extract<LoginStep, { login: string }>;
type Done = Extract<LoginStep, { done: true }>;

/** Why a sign-in ended without signing in, as the user reads it. */
function failureText(d: Done): string {
  const text =
    d.code === 'denied' || d.code === 'host_key' || d.code === 'timeout' || d.code === 'cancelled'
      ? t(`auth.failed.${d.code}`)
      : t('auth.failed.failed');
  return d.detail && d.code !== 'denied' && d.code !== 'cancelled' ? `${text}\n${d.detail}` : text;
}

/** Why the answer cannot be remembered now; undefined when it can. */
function vaultHint(s: SecretStatus | undefined): string | undefined {
  if (s?.vault === 'locked') return t('auth.remember.locked');
  if (s?.vault === 'setup') return t('auth.remember.setup');
  return undefined;
}

export function SshPrompt({ m, label, onTerminal, onClose }: { m: string; label: string; onTerminal(): void; onClose(): void }) {
  const [prompt, setPrompt] = useState<Prompt>();
  const [done, setDone] = useState<Done>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(true);
  const [value, setValue] = useState('');
  const [remember, setRemember] = useState(false);
  const [status, setStatus] = useState<SecretStatus>();
  const [attempt, setAttempt] = useState(0);
  const live = useRef<{ login?: string; open: boolean }>({ open: true });
  const input = useRef<HTMLInputElement>(null);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const againButton = useRef<HTMLButtonElement>(null);

  const take = (step: LoginStep) => {
    setBusy(false);
    setValue('');
    if ('done' in step) {
      live.current.login = undefined;
      setPrompt(undefined);
      if (!step.ok) return setDone(step);
      // Signed in: the machine connects by itself. What became of the
      // answer to remember is said, as nothing else shows it.
      const toast = useStore.getState().toast;
      if (step.saved) toast(t('auth.saved', { machine: label }));
      else if (step.save_error)
        toast(t('auth.notSaved', { machine: label, detail: codeText(step.save_error) }), undefined, undefined, 'error');
      return onClose();
    }
    live.current.login = step.login;
    setPrompt(step);
    setDone(undefined);
  };

  // A sign-in per attempt; leaving the dialog ends the one under way.
  useEffect(() => {
    const here = { open: true } as { login?: string; open: boolean };
    live.current = here;
    setBusy(true);
    setPrompt(undefined);
    setDone(undefined);
    setError(undefined);
    setRemember(false);
    void secretStatus(m).then(
      (s) => here.open && setStatus(s),
      () => {},
    );
    void loginStep(m).then(
      (s) => (here.open ? take(s) : 'login' in s ? cancelLogin(m, s.login) : undefined),
      (e) => {
        if (!here.open) return;
        // A hub of an earlier release has no prompt: its terminal signs in.
        if (e instanceof ApiError && e.status === 404 && e.code !== 'unknown') return onTerminal();
        setBusy(false);
        setError(errorText(e));
      },
    );
    return () => {
      here.open = false;
      if (here.login) cancelLogin(m, here.login);
    };
  }, [m, attempt]);

  // Where the keyboard goes as the sign-in moves on (see the header).
  useEffect(() => {
    if (prompt?.prompt.kind === 'hostkey') cancelButton.current?.focus();
    else if (prompt) input.current?.focus();
    else if (done || error) againButton.current?.focus();
  }, [prompt, done, error]);

  const submit = () => {
    const here = live.current;
    if (!prompt || busy) return;
    // A host key: trusted by its fingerprint, which only this button sends.
    if (prompt.prompt.kind === 'hostkey') {
      if (!prompt.may_accept || !prompt.prompt.fingerprint) return;
      setBusy(true);
      void loginStep(m, { login: prompt.login, accept_host_key: prompt.prompt.fingerprint }).then(
        (s) => here.open && take(s),
        (e) => {
          if (!here.open) return;
          setBusy(false);
          setPrompt(undefined);
          setError(errorText(e));
        },
      );
      return;
    }
    // A password or passphrase is never empty; another answer may be.
    if (!value && prompt.prompt.kind !== 'other') return;
    setBusy(true);
    void loginStep(m, { login: prompt.login, value, remember: remember && prompt.prompt.remember && !hint }).then(
      (s) => here.open && take(s),
      (e) => {
        if (!here.open) return;
        setBusy(false);
        setPrompt(undefined);
        setError(errorText(e));
      },
    );
  };

  const hint = vaultHint(status);
  const kind = prompt?.prompt.kind;
  // Why the answer cannot be sent now: it is being sent, or nothing is typed.
  const why: DisabledReason | undefined = busy
    ? 'running'
    : prompt && kind !== 'hostkey' && kind !== 'other' && !value
      ? { text: t(kind === 'passphrase' ? 'auth.typePassphrase' : 'auth.typePassword') }
      : undefined;
  const lockedSaved = status?.saved && status.vault === 'locked';
  return (
    <Dialog
      title={t(
        kind === 'passphrase'
          ? 'auth.title.passphrase'
          : kind === 'hostkey'
            ? 'auth.title.hostkey'
            : kind === 'other'
              ? 'auth.title.other'
              : 'auth.title.password',
        { machine: label },
      )}
      onCancel={onClose}
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
      className="ssh-prompt"
      data-kind={kind}
    >
      <div className="dialog-body form">
        {lockedSaved && (
          <div className="muted small" data-hint="locked">
            {t('auth.savedLocked')}
          </div>
        )}
        {prompt?.prompt.kind === 'hostkey' ? (
          <div className="ssh-hostkey" data-row="hostkey">
            <div>{t('auth.hostKey.new', { host: prompt.prompt.host ?? label })}</div>
            <code className="ssh-hostkey-fp" data-fingerprint={prompt.prompt.fingerprint}>
              {prompt.prompt.fingerprint}
            </code>
            <div className="muted small">{t('auth.hostKey.check')}</div>
            {!prompt.may_accept && (
              <div className="muted small" data-hint="admin">
                {t('auth.hostKey.adminOnly')}
              </div>
            )}
          </div>
        ) : prompt ? (
          <>
            <label>
              <span className="ssh-prompt-text">{prompt.prompt.text}</span>
              <input
                ref={input}
                type="password"
                value={value}
                disabled={busy}
                autoComplete="off"
                autoCapitalize="off"
                spellCheck={false}
                aria-label={prompt.prompt.text}
                onChange={(e) => setValue(e.target.value)}
              />
            </label>
            {prompt.prompt.remember && status && status.vault !== 'off' && status.vault !== 'unavailable' && (
              <>
                <label className="row dialog-check" data-row="remember">
                  <input
                    type="checkbox"
                    checked={remember && !hint}
                    disabled={busy || !!hint}
                    onChange={(e) => setRemember(e.target.checked)}
                  />
                  <span>{t(kind === 'passphrase' ? 'auth.remember.passphrase' : 'auth.remember.password')}</span>
                </label>
                <div className="muted small" data-hint="remember">
                  {hint ?? t('auth.remember.desc')}
                </div>
              </>
            )}
          </>
        ) : done ? (
          <div className="error ssh-prompt-failed" role="alert">
            {failureText(done)}
          </div>
        ) : error ? (
          <div className="error" role="alert">
            {error}
          </div>
        ) : (
          <div className="row row-gap muted">
            <Spinner />
            <span>{t('auth.connecting')}</span>
          </div>
        )}
      </div>
      <div className="dialog-actions">
        <button type="button" className="dialog-extra" data-action="terminal" onClick={onTerminal}>
          {t('auth.useTerminal')}
        </button>
        <button type="button" ref={cancelButton} autoFocus onClick={onClose} data-action="cancel">
          {t('dialog.cancel')}
        </button>
        {kind === 'hostkey' ? (
          prompt?.may_accept && (
            <Tooltip disabledReason={why}>
              <button type="submit" className="primary" data-action="trust" {...disabledTriggerProps(why)}>
                {t('auth.hostKey.trust')}
              </button>
            </Tooltip>
          )
        ) : prompt ? (
          <Tooltip disabledReason={why}>
            <button type="submit" className="primary" {...disabledTriggerProps(why)}>
              {t(kind === 'passphrase' ? 'auth.unlock' : kind === 'other' ? 'auth.continue' : 'auth.connect')}
            </button>
          </Tooltip>
        ) : (
          (done || error) && (
            <button type="button" ref={againButton} className="primary" data-action="again" onClick={() => setAttempt((n) => n + 1)}>
              {t('auth.again')}
            </button>
          )
        )}
      </div>
    </Dialog>
  );
}
