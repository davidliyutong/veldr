import { useState, type FormEvent } from 'react';
import { Navigate, useNavigate } from 'react-router';
import { CheckCircle2, Circle, Rocket } from 'lucide-react';
import { api } from '../api/index.ts';
import { APP_NAME } from '../brand.ts';
import { ErrorState } from '../../../../web/src/ui/States.tsx';
import { ActionButton, Field, FormGrid, PasswordInput, TextInput } from '../components/fields.tsx';
import { FIRST_PLACE } from '../components/nav.ts';
import { CenteredLayout } from '../components/Shell.tsx';
import { useI18n } from '../i18n/index.tsx';
import { useSession } from '../lib/session.tsx';

export function SetupPage() {
  const { t, errMsg } = useI18n();
  const { info, setUser, refresh } = useSession();
  const navigate = useNavigate();

  const [secret, setSecret] = useState('');
  const [username, setUsername] = useState('admin');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [validation, setValidation] = useState<'short' | 'mismatch' | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [done, setDone] = useState(false);

  if (!info.setup_required && !done) {
    return <Navigate to={FIRST_PLACE} replace />;
  }

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (password.length < 8) {
      setValidation('short');
      return;
    }
    if (password !== confirm) {
      setValidation('mismatch');
      return;
    }
    setValidation(null);
    setBusy(true);
    setError(null);
    try {
      const res = await api.setup({
        secret: secret.trim(),
        username: username.trim(),
        password,
        email: email.trim() || undefined,
      });
      setDone(true);
      setUser(res.user, false);
      await refresh().catch(() => undefined);
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  if (done) {
    const steps = [t('setup.step.mfa'), t('setup.step.oidc'), t('setup.step.hubs')];
    return (
      <CenteredLayout wide icon={<CheckCircle2 aria-hidden />} title={t('setup.doneTitle')} subtitle={t('setup.doneSubtitle')}>
        <ol className="portal-steps">
          {steps.map((step, idx) => (
            <li key={idx}>
              <Circle aria-hidden />
              <span>{step}</span>
            </li>
          ))}
        </ol>
        <div className="portal-form">
          <button type="button" className="primary portal-block-button" onClick={() => navigate('/admin/settings')}>
            {t('setup.goAdmin')}
          </button>
          <button type="button" className="portal-block-button" onClick={() => navigate(FIRST_PLACE)}>
            {t('setup.goSettings')}
          </button>
        </div>
      </CenteredLayout>
    );
  }

  const brandName = info.name || APP_NAME;

  return (
    <CenteredLayout wide icon={<Rocket aria-hidden />} title={t('setup.title', { name: brandName })} subtitle={t('setup.subtitle')}>
      <form className="portal-form" onSubmit={handleSubmit} data-form="setup">
        {error != null && <ErrorState>{errMsg(error)}</ErrorState>}
        <FormGrid>
          <Field id="setup-secret" label={t('setup.secret')} hint={t('setup.secretHint')} span>
            <PasswordInput
              id="setup-secret"
              name="secret"
              value={secret}
              onChange={(e) => setSecret(e.target.value)}
              required
              autoFocus
              autoComplete="off"
            />
          </Field>
          <Field id="setup-username" label={t('common.username')}>
            <TextInput
              id="setup-username"
              name="username"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              required
              autoComplete="username"
            />
          </Field>
          <Field id="setup-email" label={t('common.email')} optional>
            <TextInput
              id="setup-email"
              name="email"
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              autoComplete="email"
            />
          </Field>
          <Field
            id="setup-password"
            label={t('common.password')}
            hint={t('setup.passwordShort')}
            error={validation === 'short' ? t('setup.passwordShort') : null}
          >
            <PasswordInput
              id="setup-password"
              name="password"
              value={password}
              onChange={(e) => {
                setPassword(e.target.value);
                if (validation === 'short') setValidation(null);
              }}
              required
              autoComplete="new-password"
              invalid={validation === 'short'}
            />
          </Field>
          <Field
            id="setup-confirm"
            label={t('setup.confirmPassword')}
            error={validation === 'mismatch' ? t('setup.passwordMismatch') : null}
          >
            <PasswordInput
              id="setup-confirm"
              name="confirm"
              value={confirm}
              onChange={(e) => {
                setConfirm(e.target.value);
                if (validation === 'mismatch') setValidation(null);
              }}
              required
              autoComplete="new-password"
              invalid={validation === 'mismatch'}
            />
          </Field>
        </FormGrid>
        <ActionButton submit primary busy={busy} className="portal-block-button">
          {t('setup.submit')}
        </ActionButton>
      </form>
    </CenteredLayout>
  );
}
