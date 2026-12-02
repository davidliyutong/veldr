import { useState, type FormEvent } from 'react';
import { Navigate, useNavigate } from 'react-router';
import { ArrowRight, CheckCircle2, Circle, Rocket } from 'lucide-react';
import { api } from '../api/index.ts';
import { APP_NAME } from '../brand.ts';
import { CenteredLayout } from '../components/CenteredLayout.tsx';
import { Banner, PasswordInput } from '../components/Ui.tsx';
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
    return <Navigate to="/settings" replace />;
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
      <CenteredLayout wide icon={<CheckCircle2 size={24} />} title={t('setup.doneTitle')} subtitle={t('setup.doneSubtitle')}>
        <ol className="step-list">
          {steps.map((step, idx) => (
            <li key={idx}>
              <Circle size={15} style={{ marginTop: 3, flexShrink: 0 }} />
              <span>{step}</span>
            </li>
          ))}
        </ol>
        <div className="form-stack">
          <button type="button" className="btn btn-primary btn-full" onClick={() => navigate('/admin/settings')}>
            <span>{t('setup.goAdmin')}</span>
            <ArrowRight size={15} />
          </button>
          <button type="button" className="btn btn-secondary btn-full" onClick={() => navigate('/settings')}>
            {t('setup.goSettings')}
          </button>
        </div>
      </CenteredLayout>
    );
  }

  const brandName = info.name || APP_NAME;

  return (
    <CenteredLayout wide icon={<Rocket size={22} />} title={t('setup.title', { name: brandName })} subtitle={t('setup.subtitle')}>
      <form className="form-stack" onSubmit={handleSubmit}>
        {error != null && <Banner variant="error" title={errMsg(error)} />}

        <div className="field">
          <label htmlFor="setup-secret" className="field-label">
            {t('setup.secret')}
          </label>
          <PasswordInput
            id="setup-secret"
            name="secret"
            value={secret}
            onChange={(e) => setSecret(e.target.value)}
            required
            autoFocus
            autoComplete="off"
          />
          <span className="field-hint">{t('setup.secretHint')}</span>
        </div>

        <div className="field">
          <label htmlFor="setup-username" className="field-label">
            {t('common.username')}
          </label>
          <input
            id="setup-username"
            name="username"
            className="input"
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            required
            autoComplete="username"
          />
        </div>

        <div className="field">
          <label htmlFor="setup-email" className="field-label">
            <span>
              {t('common.email')} <span className="muted small">{t('common.optional')}</span>
            </span>
          </label>
          <input
            id="setup-email"
            name="email"
            type="email"
            className="input"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            autoComplete="email"
          />
        </div>

        <div className="field">
          <label htmlFor="setup-password" className="field-label">
            {t('common.password')}
          </label>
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
          {validation === 'short' ? (
            <span className="field-error">{t('setup.passwordShort')}</span>
          ) : (
            <span className="field-hint">{t('setup.passwordShort')}</span>
          )}
        </div>

        <div className="field">
          <label htmlFor="setup-confirm" className="field-label">
            {t('setup.confirmPassword')}
          </label>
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
          {validation === 'mismatch' && <span className="field-error">{t('setup.passwordMismatch')}</span>}
        </div>

        <button type="submit" className="btn btn-primary btn-full btn-lg" disabled={busy}>
          {busy && <span className="spinner spinner-sm" />}
          <span>{t('setup.submit')}</span>
        </button>
      </form>
    </CenteredLayout>
  );
}
