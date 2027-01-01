// Global modal overlay for interactive SSH prompts during explicit user-
// initiated Git remote operations (passphrase, password, unseen host key, or
// other challenge). Masks all non-hostkey inputs with type="password" (matching
// SshPrompt.tsx) and focuses Cancel by default on host key verification so
// Enter alone can never trust a host key.
import { useLayoutEffect, useRef, useState } from 'react';
import { t, type MessageKey } from '@host/i18n';
import { Dialog, disabledTriggerProps, Spinner, Tooltip, type DisabledReason } from '@workspace/ui';
import { acceptGitHostKey, cancelGitAuth, skipGitAuth, submitGitAuth, useGitAuth, type GitAuthEntry } from './auth';
import { baseName } from './manifest';

function actionLabel(action: GitAuthEntry['action']): string {
  return t(`git.auth.action.${action}` as MessageKey);
}

function titleKey(kind: GitAuthEntry['prompt']['kind']): MessageKey {
  switch (kind) {
    case 'passphrase':
      return 'git.auth.title.passphrase';
    case 'hostkey':
      return 'git.auth.title.hostkey';
    case 'other':
      return 'git.auth.title.other';
    default:
      return 'git.auth.title.password';
  }
}

function PromptBody({ entry }: { entry: GitAuthEntry }) {
  const [value, setValue] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const { prompt, sending } = entry;
  const kind = prompt.kind;
  const repoName = baseName(entry.root);

  useLayoutEffect(() => {
    setValue('');
    // Enter alone must never approve a host key.
    if (kind === 'hostkey') cancelRef.current?.focus();
    else inputRef.current?.focus();
  }, [entry.key, prompt.id, kind]);

  const why: DisabledReason | undefined =
    kind !== 'hostkey' && kind !== 'other' && !value && !sending
      ? { text: t(kind === 'passphrase' ? 'git.auth.typePassphrase' : 'git.auth.typePassword') }
      : undefined;

  const submit = () => {
    if (sending || kind === 'hostkey' || why) return;
    submitGitAuth(entry, value);
  };

  return (
    <Dialog
      title={t(titleKey(kind), { repo: repoName })}
      onCancel={() => cancelGitAuth(entry)}
      onSubmit={
        kind === 'hostkey'
          ? undefined
          : (e) => {
              e.preventDefault();
              submit();
            }
      }
      className="git-auth"
      data-kind={kind}
    >
      <div className="dialog-body form">
        <div className="muted small git-auth-meta" data-meta="repo">
          {t('git.auth.context', { action: actionLabel(entry.action), repo: repoName })}
        </div>
        {kind === 'hostkey' ? (
          <div className="git-auth-hostkey" data-row="hostkey">
            <div>{t('git.auth.hostKey.new', { host: prompt.host ?? repoName })}</div>
            <code className="git-auth-hostkey-fp" data-fingerprint={prompt.fingerprint}>
              {prompt.fingerprint}
            </code>
            <div className="muted small">{t('git.auth.hostKey.check')}</div>
          </div>
        ) : (
          <label>
            <span className="git-auth-prompt-text">{prompt.text}</span>
            <input
              ref={inputRef}
              type="password"
              value={value}
              disabled={sending}
              autoComplete="off"
              autoCapitalize="off"
              spellCheck={false}
              aria-label={prompt.text}
              onChange={(e) => setValue(e.target.value)}
            />
          </label>
        )}
      </div>
      <div className="dialog-actions">
        <button type="button" ref={cancelRef} autoFocus={kind === 'hostkey'} onClick={() => cancelGitAuth(entry)} data-action="cancel">
          {t('dialog.cancel')}
        </button>
        {kind === 'hostkey' ? (
          !!prompt.fingerprint && (
            <button type="button" className="primary" data-action="trust" disabled={sending} onClick={() => acceptGitHostKey(entry)}>
              {sending && <Spinner />}
              <span>{t('git.auth.hostKey.trust')}</span>
            </button>
          )
        ) : (
          <>
            <button type="button" data-action="skip" disabled={sending} onClick={() => skipGitAuth(entry)}>
              {t('git.auth.skip')}
            </button>
            <Tooltip disabledReason={why}>
              <button type="submit" className="primary" data-action="submit" disabled={sending} {...disabledTriggerProps(why)}>
                {sending && <Spinner />}
                <span>{t(kind === 'passphrase' ? 'git.auth.unlock' : kind === 'other' ? 'git.auth.continue' : 'git.auth.submit')}</span>
              </button>
            </Tooltip>
          </>
        )}
      </div>
    </Dialog>
  );
}

export function GitAuthDialog() {
  const entry = useGitAuth((s) => s.queue[0]);
  if (!entry) return null;
  return <PromptBody key={entry.key} entry={entry} />;
}
