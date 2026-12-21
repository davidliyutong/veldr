import { useLayoutEffect, useRef, useState } from 'react';
import { t } from '@host/i18n';
import { ApiError, codeText, errorText } from '@host/http';
import { cancelLogin, loginStep, secretStatus, type LoginStep, type LoginPrompt, type LoginAnswer, type SecretStatus } from './sshLogin';
import { useStore } from '@host/windowState';
import { Dialog, disabledTriggerProps, Spinner, Tooltip, type DisabledReason } from '@workspace/ui';

type Waiting = { kind: 'connecting' } | { kind: 'sending'; login: string };
type SignIn =
  | Waiting
  | { kind: 'answer'; login: string; prompt: Exclude<LoginPrompt, { kind: 'hostkey' }>; value: string; remember: boolean }
  | { kind: 'hostkey'; login: string; prompt: Extract<LoginPrompt, { kind: 'hostkey' }> }
  | { kind: 'failed'; message: string }
  | { kind: 'finished' };

function received(step: LoginStep): SignIn {
  if ('done' in step) return step.ok ? { kind: 'finished' } : { kind: 'failed', message: failureText(step) };
  const { login, prompt } = step;
  if (prompt.kind === 'hostkey') return { kind: 'hostkey', login, prompt };
  // The next question may concern a different account or a jump host.
  return { kind: 'answer', login, prompt, value: '', remember: false };
}

/** Why a sign-in ended without signing in, as the user reads it. */
function failureText(d: Extract<LoginStep, { ok: false }>): string {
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
  const [state, render] = useState<SignIn>({ kind: 'connecting' });
  const [status, setStatus] = useState<SecretStatus>();
  const [attempt, setAttempt] = useState(0);
  const live = useRef<SignIn | undefined>(undefined);
  const input = useRef<HTMLInputElement>(null);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const againButton = useRef<HTMLButtonElement>(null);

  // Publish before React commits. A second submit in the same turn cannot
  // answer a later question from the same SSH session.
  function move(next: SignIn) {
    live.current = next;
    render(next);
  }

  function send(answer?: LoginAnswer) {
    const request: Waiting = answer ? { kind: 'sending', login: answer.login } : { kind: 'connecting' };
    move(request);
    const reply = answer ? loginStep(m, answer) : loginStep(m);
    void reply.then(
      (step) => {
        if (live.current !== request) {
          // A cancelled start had no login id until this response arrived.
          if (request.kind === 'connecting' && 'login' in step) cancelLogin(m, step.login);
          return;
        }
        move(received(step));
        if (!('done' in step) || !step.ok) return;
        const toast = useStore.getState().toast;
        if (step.saved) toast(t('auth.saved', { machine: label }));
        else if (step.save_error)
          toast(t('auth.notSaved', { machine: label, detail: codeText(step.save_error) }), undefined, undefined, 'error');
        onClose();
      },
      (e) => {
        if (live.current !== request) return;
        if (request.kind === 'sending') cancelLogin(m, request.login);
        else if (e instanceof ApiError && e.status === 404 && e.code !== 'unknown') {
          move({ kind: 'finished' });
          onTerminal();
          return;
        }
        move({ kind: 'failed', message: errorText(e) });
      },
    );
  }

  useLayoutEffect(() => {
    const request = new AbortController();
    setStatus(undefined);
    void secretStatus(m, request.signal).then(
      (s) => {
        if (!request.signal.aborted) setStatus(s);
      },
      () => {},
    );
    send();
    return () => {
      const previous = live.current;
      live.current = undefined;
      request.abort();
      if (previous && 'login' in previous) cancelLogin(m, previous.login);
    };
  }, [m, attempt]);

  const question = 'prompt' in state ? state.prompt : undefined;
  // Enter alone must never approve a host key.
  useLayoutEffect(() => {
    if (state.kind === 'answer') input.current?.focus();
    else if (state.kind === 'failed') againButton.current?.focus();
    else cancelButton.current?.focus();
  }, [state.kind, question]);

  const hint = vaultHint(status);
  const kind = question?.kind;
  const canRemember = state.kind === 'answer' && state.prompt.kind !== 'other' && state.prompt.remember;
  const why: DisabledReason | undefined =
    state.kind === 'answer' && kind !== 'other' && !state.value
      ? { text: t(kind === 'passphrase' ? 'auth.typePassphrase' : 'auth.typePassword') }
      : undefined;

  const submit = () => {
    if (state !== live.current || state.kind !== 'answer' || why) return;
    send({ login: state.login, value: state.value, remember: canRemember && state.remember && status?.vault === 'unlocked' });
  };

  const lockedSaved = status?.vault === 'locked' && status.secrets.length > 0;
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
        {state.kind === 'hostkey' ? (
          <div className="ssh-hostkey" data-row="hostkey">
            <div>{t('auth.hostKey.new', { host: state.prompt.host ?? label })}</div>
            <code className="ssh-hostkey-fp" data-fingerprint={state.prompt.fingerprint}>
              {state.prompt.fingerprint}
            </code>
            <div className="muted small">{t('auth.hostKey.check')}</div>
          </div>
        ) : state.kind === 'answer' ? (
          <>
            <label>
              <span className="ssh-prompt-text">{state.prompt.text}</span>
              <input
                ref={input}
                type="password"
                value={state.value}
                autoComplete="off"
                autoCapitalize="off"
                spellCheck={false}
                aria-label={state.prompt.text}
                onChange={(e) => {
                  if (state === live.current) move({ ...state, value: e.target.value });
                }}
              />
            </label>
            {canRemember && status && status.vault !== 'off' && status.vault !== 'unavailable' && (
              <>
                <label className="row dialog-check" data-row="remember">
                  <input
                    type="checkbox"
                    checked={state.remember && !hint}
                    disabled={!!hint}
                    onChange={(e) => {
                      if (state === live.current) move({ ...state, remember: e.target.checked });
                    }}
                  />
                  <span>{t(kind === 'passphrase' ? 'auth.remember.passphrase' : 'auth.remember.password')}</span>
                </label>
                <div className="muted small" data-hint="remember">
                  {hint ?? t('auth.remember.desc')}
                </div>
              </>
            )}
          </>
        ) : state.kind === 'failed' ? (
          <div className="error ssh-prompt-failed" role="alert">
            {state.message}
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
        {state.kind === 'hostkey' ? (
          !!state.prompt.fingerprint && (
            <button
              type="button"
              className="primary"
              data-action="trust"
              onClick={() => {
                if (state === live.current) send({ login: state.login, accept_host_key: state.prompt.fingerprint });
              }}
            >
              {t('auth.hostKey.trust')}
            </button>
          )
        ) : state.kind === 'answer' ? (
          <Tooltip disabledReason={why}>
            <button type="submit" className="primary" {...disabledTriggerProps(why)}>
              {t(kind === 'passphrase' ? 'auth.unlock' : kind === 'other' ? 'auth.continue' : 'auth.connect')}
            </button>
          </Tooltip>
        ) : (
          state.kind === 'failed' && (
            <button type="button" ref={againButton} className="primary" data-action="again" onClick={() => setAttempt((n) => n + 1)}>
              {t('auth.again')}
            </button>
          )
        )}
      </div>
    </Dialog>
  );
}
