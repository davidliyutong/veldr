// The account's profile (who it is, what it can do, since when) and its
// password, which is changed (or set, for an account that signs in through
// single sign-on only) with the current one.
import { useState, type FormEvent, type ReactNode } from 'react';
import { Badge } from '../../../../../web/src/ui/Badge.tsx';
import { Section } from '../../../../../web/src/ui/Section.tsx';
import { api } from '../../api/index.ts';
import { ActionButton, Field, FormActions, FormGrid, PasswordInput } from '../../components/fields.tsx';
import { Page } from '../../components/Page.tsx';
import { StatusText } from '../../components/Rows.tsx';
import { useI18n } from '../../i18n/index.tsx';
import { formatDate, formatRelative } from '../../lib/format.ts';
import { useSession, useUser } from '../../lib/session.tsx';
import { notify } from '../../lib/toast.tsx';

export function ProfilePage() {
  const { t, locale } = useI18n();
  const user = useUser();
  return (
    <Page title={t('nav.profile')} description={t('account.profileDesc')}>
      <Section title={t('account.profile')}>
        <dl className="portal-details">
          <Detail label={t('common.username')}>
            <span className="mono">{user.username}</span>
          </Detail>
          <Detail label={t('common.displayName')}>{user.display_name || '—'}</Detail>
          <Detail label={t('common.email')}>{user.email || '—'}</Detail>
          <Detail label={t('common.role')}>
            <span className="portal-badges">
              <Badge tone={user.role === 'admin' ? 'accent' : 'neutral'}>{t(`role.${user.role}`)}</Badge>
              {user.oidc_linked && <Badge>{t('account.ssoLinked')}</Badge>}
            </span>
          </Detail>
          <Detail label={t('nav.security')}>
            <StatusText status={user.totp_enabled ? 'ready' : 'off'}>{t(user.totp_enabled ? 'totp.on' : 'totp.off')}</StatusText>
          </Detail>
          <Detail label={t('account.memberSince')}>{formatDate(user.created_at, locale)}</Detail>
          <Detail label={t('account.lastLogin')}>{formatRelative(user.last_login_at, locale)}</Detail>
        </dl>
      </Section>
      <PasswordSection />
    </Page>
  );
}

function Detail({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="portal-detail">
      <dt>{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}

function PasswordSection() {
  const { t, errMsg } = useI18n();
  const user = useUser();
  const { refresh } = useSession();
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [validation, setValidation] = useState<'short' | 'mismatch' | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    if (newPassword.length < 8) return setValidation('short');
    if (newPassword !== confirmPassword) return setValidation('mismatch');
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
      notify.success(t('account.passwordUpdated'));
    } catch (err) {
      notify.error(errMsg(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Section
      title={user.has_password ? t('account.passwordChangeTitle') : t('account.passwordSetTitle')}
      description={t('account.passwordDesc')}
    >
      <form className="portal-form" onSubmit={submit} data-form="password">
        <FormGrid>
          {user.has_password && (
            <Field id="pw-current" label={t('account.currentPassword')} span>
              <PasswordInput
                id="pw-current"
                name="current_password"
                value={currentPassword}
                onChange={(e) => setCurrentPassword(e.target.value)}
                autoComplete="current-password"
                required
              />
            </Field>
          )}
          <Field
            id="pw-new"
            label={t('account.newPassword')}
            hint={t('setup.passwordShort')}
            error={validation === 'short' ? t('setup.passwordShort') : null}
          >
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
          </Field>
          <Field
            id="pw-confirm"
            label={t('account.confirmNewPassword')}
            error={validation === 'mismatch' ? t('setup.passwordMismatch') : null}
          >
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
          </Field>
        </FormGrid>
        <FormActions>
          <ActionButton submit primary busy={busy}>
            {t('common.save')}
          </ActionButton>
        </FormActions>
      </form>
    </Section>
  );
}
