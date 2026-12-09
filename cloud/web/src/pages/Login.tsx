import { useRef, useState, type FormEvent } from 'react';
import { Navigate, useNavigate, useSearchParams } from 'react-router';
import { LogIn, ShieldCheck } from 'lucide-react';
import { api, ApiError } from '../api/index.ts';
import { APP_NAME } from '../brand.ts';
import { CenteredLayout } from '../components/CenteredLayout.tsx';
import { Banner, PasswordInput } from '../components/Ui.tsx';
import { useI18n } from '../i18n/index.tsx';
import { digitsOnly } from '../lib/format.ts';
import { useSession } from '../lib/session.tsx';

export interface RedirectTarget {
  kind: 'internal' | 'external';
  target: string;
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

export function resolveSafeRedirect(raw: string | null): RedirectTarget {
  const fallback: RedirectTarget = { kind: 'internal', target: '/settings' };
  if (!raw) return fallback;
  const trimmed = raw.trim();
  if (trimmed.startsWith('/') && !trimmed.startsWith('//') && !trimmed.startsWith('/\\')) {
    return { kind: 'internal', target: trimmed };
  }
  if (typeof window === 'undefined') return fallback;
  try {
    const parsed = new URL(trimmed);
    if (parsed.origin === window.location.origin) {
      return { kind: 'internal', target: parsed.pathname + parsed.search + parsed.hash };
    }
    if (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      LOOPBACK_HOSTS.has(parsed.hostname) &&
      LOOPBACK_HOSTS.has(window.location.hostname)
    ) {
      return { kind: 'external', target: parsed.toString() };
    }
  } catch {
    return fallback;
  }
  return fallback;
}

export function LoginPage() {
  const { t, errMsg, errCode } = useI18n();
  const { info, user, mfaPending, setUser, logout } = useSession();
  const [params] = useSearchParams();
  const navigate = useNavigate();

  const rawRedirect = params.get('redirect');
  const redirectTarget = resolveSafeRedirect(rawRedirect);
  const urlError = params.get('error');

  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [mfaCode, setMfaCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [urlErrorDismissed, setUrlErrorDismissed] = useState(false);
  const verifyingRef = useRef(false);

  if (user && !mfaPending) {
    if (redirectTarget.kind === 'external') {
      window.location.assign(redirectTarget.target);
      return null;
    }
    return <Navigate to={redirectTarget.target} replace />;
  }

  const mfaStep = mfaPending || params.get('mfa') === '1';

  const completeRedirect = () => {
    if (redirectTarget.kind === 'external') {
      window.location.assign(redirectTarget.target);
    } else {
      navigate(redirectTarget.target, { replace: true });
    }
  };

  const handleLogin = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setUrlErrorDismissed(true);
    try {
      const res = await api.auth.login(username.trim(), password);
      if (res.mfa_required) {
        setUser(null, true);
        setMfaCode('');
      } else {
        setUser(res.user, false);
        completeRedirect();
      }
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  const submitMfa = async (rawCode: string) => {
    if (verifyingRef.current) return;
    const code = digitsOnly(rawCode);
    if (!code) return;
    verifyingRef.current = true;
    setBusy(true);
    setError(null);
    setUrlErrorDismissed(true);
    try {
      const res = await api.auth.mfa(code);
      setUser(res.user, false);
      completeRedirect();
    } catch (err) {
      setError(err);
      if (err instanceof ApiError && err.status === 401) {
        setUser(null, false);
      }
    } finally {
      setBusy(false);
      verifyingRef.current = false;
    }
  };

  const handleMfaSubmit = (e: FormEvent) => {
    e.preventDefault();
    void submitMfa(mfaCode);
  };

  const errorBannerText = error != null ? errMsg(error) : urlError && !urlErrorDismissed ? errCode(urlError) : null;

  if (mfaStep) {
    return (
      <CenteredLayout icon={<ShieldCheck size={24} />} title={t('login.mfaTitle')} subtitle={t('login.mfaSubtitle')}>
        <form className="form-stack" onSubmit={handleMfaSubmit}>
          {errorBannerText && <Banner variant="error" title={errorBannerText} />}

          <div className="field">
            <label htmlFor="login-mfa-code" className="field-label">
              {t('login.mfaCode')}
            </label>
            <input
              id="login-mfa-code"
              name="code"
              className="input code-input"
              inputMode="numeric"
              autoComplete="one-time-code"
              placeholder="000000"
              maxLength={8}
              value={mfaCode}
              autoFocus
              required
              onChange={(e) => {
                const next = e.target.value;
                setMfaCode(next);
                if (digitsOnly(next).length === 6) {
                  void submitMfa(next);
                }
              }}
            />
          </div>

          <button type="submit" className="btn btn-primary btn-full btn-lg" disabled={busy}>
            {busy && <span className="spinner spinner-sm" />}
            <span>{t('login.verify')}</span>
          </button>
        </form>

        <button
          type="button"
          className="btn btn-ghost btn-full"
          style={{ marginTop: 10 }}
          onClick={async () => {
            await logout();
            setError(null);
            setMfaCode('');
            navigate(rawRedirect ? `/login?redirect=${encodeURIComponent(rawRedirect)}` : '/login', { replace: true });
          }}
        >
          {t('login.useOther')}
        </button>
      </CenteredLayout>
    );
  }

  const brandName = info.name || APP_NAME;
  const oidcRedirect = redirectTarget.target;

  return (
    <CenteredLayout title={t('login.title', { name: brandName })} subtitle={t('login.subtitle')}>
      <div className="form-stack">
        {errorBannerText && <Banner variant="error" title={errorBannerText} />}

        {info.oidc_enabled && (
          <>
            <a href={api.auth.oidcStartUrl(oidcRedirect)} className="btn btn-primary btn-full btn-lg">
              <LogIn size={16} />
              <span>{t('login.sso', { label: info.oidc_button_label || 'SSO' })}</span>
            </a>
            <div className="divider">{t('login.orLocal')}</div>
          </>
        )}

        <form className="form-stack" onSubmit={handleLogin}>
          <div className="field">
            <label htmlFor="login-username" className="field-label">
              {t('login.usernameOrEmail')}
            </label>
            <input
              id="login-username"
              name="username"
              className="input"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              autoComplete="username"
              autoFocus={!info.oidc_enabled}
              required
            />
          </div>

          <div className="field">
            <label htmlFor="login-password" className="field-label">
              {t('common.password')}
            </label>
            <PasswordInput
              id="login-password"
              name="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoComplete="current-password"
              required
            />
          </div>

          <button type="submit" className={`btn ${info.oidc_enabled ? 'btn-secondary' : 'btn-primary'} btn-full btn-lg`} disabled={busy}>
            {busy && <span className="spinner spinner-sm" />}
            <span>{t('login.submit')}</span>
          </button>
        </form>
      </div>
    </CenteredLayout>
  );
}
