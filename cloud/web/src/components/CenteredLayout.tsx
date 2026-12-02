import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { APP_NAME } from '../brand.ts';
import { useSession } from '../lib/session.tsx';
import { PreferencesControls } from './Ui.tsx';

export function CenteredLayout({
  icon,
  title,
  subtitle,
  wide = false,
  children,
}: {
  icon?: ReactNode;
  title: string;
  subtitle?: string;
  wide?: boolean;
  children: ReactNode;
}) {
  const { info } = useSession();
  const brandName = info.name || APP_NAME;

  return (
    <div className="centered-page">
      <header className="centered-topbar">
        <Link to="/" className="brand-mark">
          <img src="/icon.svg" alt="" className="brand-logo" />
          <span>{brandName}</span>
        </Link>
        <PreferencesControls />
      </header>
      <main className="centered-main">
        <div className={`centered-card${wide ? ' wide' : ''}`}>
          <div className="centered-header">
            {icon && <div className="centered-icon">{icon}</div>}
            <h1>{title}</h1>
            {subtitle && <p>{subtitle}</p>}
          </div>
          {children}
        </div>
      </main>
    </div>
  );
}
