import { useState, type InputHTMLAttributes, type ReactNode } from 'react';
import { AlertCircle, AlertTriangle, CheckCircle2, Eye, EyeOff, Globe, Info, Moon, Sun } from 'lucide-react';
import { LOCALES, useI18n } from '../i18n/index.tsx';
import { useTheme } from '../lib/theme.tsx';

export function Banner({
  variant = 'info',
  title,
  description,
  action,
}: {
  variant?: 'error' | 'success' | 'warning' | 'info';
  title: string;
  description?: string;
  action?: ReactNode;
}) {
  const Icon = variant === 'error' ? AlertCircle : variant === 'success' ? CheckCircle2 : variant === 'warning' ? AlertTriangle : Info;

  return (
    <div className={`banner banner-${variant}`} role={variant === 'error' ? 'alert' : 'status'}>
      <div className="banner-main">
        <Icon size={17} className="banner-icon" />
        <div>
          <div className="banner-title">{title}</div>
          {description && <div className="banner-desc">{description}</div>}
        </div>
      </div>
      {action}
    </div>
  );
}

export function Badge({
  variant = 'neutral',
  children,
}: {
  variant?: 'neutral' | 'accent' | 'success' | 'warning' | 'danger';
  children: ReactNode;
}) {
  return <span className={`badge${variant === 'neutral' ? '' : ` badge-${variant}`}`}>{children}</span>;
}

export function Switch({
  id,
  label,
  hint,
  checked,
  onChange,
  disabled,
}: {
  id: string;
  label: string;
  hint?: string;
  checked: boolean;
  onChange: (next: boolean) => void;
  disabled?: boolean;
}) {
  return (
    <div className="switch-row">
      <label htmlFor={id} className="switch-meta" style={{ cursor: disabled ? 'default' : 'pointer' }}>
        <span className="switch-label">{label}</span>
        {hint && <span className="field-hint">{hint}</span>}
      </label>
      <button
        id={id}
        type="button"
        role="switch"
        aria-checked={checked}
        disabled={disabled}
        className="switch-control"
        onClick={() => onChange(!checked)}
      >
        <span className="switch-thumb" />
      </button>
    </div>
  );
}

export function PasswordInput({ id, invalid, ...props }: Omit<InputHTMLAttributes<HTMLInputElement>, 'type'> & { invalid?: boolean }) {
  const { t } = useI18n();
  const [visible, setVisible] = useState(false);
  return (
    <div className="input-group">
      <input
        id={id}
        {...props}
        type={visible ? 'text' : 'password'}
        className={`input${invalid ? ' invalid' : ''}${props.className ? ` ${props.className}` : ''}`}
      />
      <button
        type="button"
        className="input-adorn"
        onClick={() => setVisible((v) => !v)}
        aria-label={visible ? t('common.hide') : t('common.show')}
      >
        {visible ? <EyeOff size={15} /> : <Eye size={15} />}
      </button>
    </div>
  );
}

export function Section({
  title,
  description,
  actions,
  flush = false,
  children,
}: {
  title: string;
  description?: string;
  actions?: ReactNode;
  flush?: boolean;
  children: ReactNode;
}) {
  return (
    <section className="section-card">
      <div className="section-head">
        <div>
          <h2>{title}</h2>
          {description && <p>{description}</p>}
        </div>
        {actions}
      </div>
      <div className={`section-body${flush ? ' flush' : ''}`}>{children}</div>
    </section>
  );
}

export function DetailRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="detail-row">
      <span className="detail-label">{label}</span>
      <span className="detail-value">{children}</span>
    </div>
  );
}

export function LoadingState() {
  const { t } = useI18n();
  return (
    <div className="loading-state" aria-busy="true">
      <span className="spinner" />
      <span className="small">{t('common.loading')}</span>
    </div>
  );
}

export function ErrorState({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  const { t, errMsg } = useI18n();
  return (
    <Banner
      variant="error"
      title={errMsg(error)}
      action={
        <button type="button" className="btn btn-secondary btn-sm" onClick={onRetry}>
          {t('common.retry')}
        </button>
      }
    />
  );
}

export function PreferencesControls() {
  const { locale, setLocale, t } = useI18n();
  const { theme, toggleTheme } = useTheme();
  const currentLang = LOCALES.find((l) => l.id === locale) ?? LOCALES[0];
  const nextLang = LOCALES.find((l) => l.id !== locale) ?? LOCALES[0];

  return (
    <div className="topbar-right">
      <button
        type="button"
        className="pref-btn"
        onClick={() => setLocale(nextLang.id)}
        aria-label={t('nav.language')}
        title={nextLang.label}
      >
        <Globe size={14} />
        <span>{currentLang.short}</span>
      </button>
      <button
        type="button"
        className="pref-btn"
        onClick={toggleTheme}
        aria-label={theme === 'dark' ? t('nav.theme.light') : t('nav.theme.dark')}
        title={theme === 'dark' ? t('nav.theme.light') : t('nav.theme.dark')}
      >
        {theme === 'dark' ? <Sun size={14} /> : <Moon size={14} />}
      </button>
    </div>
  );
}
