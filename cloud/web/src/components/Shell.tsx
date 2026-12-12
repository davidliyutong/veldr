// The signed-in portal's frame. Wide: a top bar (the site's name, the
// language, who is signed in with their menu) over the grouped navigation
// at the left and the page, as the desktop app's settings. Narrow: the page
// alone, each with its bar (Page.tsx), entered from the home list
// (pages/Home.tsx), as the phone's.
import type { ReactNode } from 'react';
import { Link, NavLink, Outlet } from 'react-router';
import { APP_NAME } from '../brand.ts';
import { useI18n } from '../i18n/index.tsx';
import { useLayout } from '../lib/layout.tsx';
import { useSession, useUser } from '../lib/session.tsx';
import { navFor } from './nav.ts';
import { LanguageSelect, ThemeButton, UserButton } from './Preferences.tsx';

/** The site's mark and name, home at a press. */
export function Brand() {
  const { info } = useSession();
  return (
    <Link to="/" className="portal-brand">
      <img src="/icon.svg" alt="" className="portal-brand-logo" />
      <span className="ellipsis">{info.name || APP_NAME}</span>
    </Link>
  );
}

export function Shell() {
  return useLayout() === 'wide' ? <WideShell /> : <NarrowShell />;
}

function WideShell() {
  const { t } = useI18n();
  const user = useUser();
  return (
    <div className="portal-app" data-shell="wide">
      <header className="portal-topbar">
        <Brand />
        <span className="spacer" />
        <LanguageSelect />
        <UserButton />
      </header>
      <div className="portal-body">
        <nav className="portal-nav" aria-label={t('nav.cloudPortal')}>
          {navFor(user.role === 'admin').map((group) => (
            <div key={group.id} className="portal-nav-group" role="group" aria-labelledby={`nav-${group.id}`}>
              <div id={`nav-${group.id}`} className="portal-nav-heading">
                {t(group.label)}
              </div>
              {group.items.map(({ path, label, icon: Icon }) => (
                <NavLink key={path} to={path} className="portal-nav-item">
                  <Icon aria-hidden />
                  <span className="ellipsis">{t(label)}</span>
                </NavLink>
              ))}
            </div>
          ))}
        </nav>
        <main className="portal-main">
          <Outlet />
        </main>
      </div>
    </div>
  );
}

function NarrowShell() {
  return (
    <div className="portal-app" data-shell="narrow">
      <main className="portal-main">
        <Outlet />
      </main>
    </div>
  );
}

/** A page of its own before or beside the account (sign-in, setup, a
 * device's code): the site's name, the language and the theme over one
 * column of content. */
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
  /** A column wide enough for a form of two fields to a row. */
  wide?: boolean;
  children: ReactNode;
}) {
  return (
    <div className="portal-app portal-centered" data-shell="centered">
      <header className="portal-topbar">
        <Brand />
        <span className="spacer" />
        <LanguageSelect />
        <ThemeButton />
      </header>
      <main className="portal-centered-main">
        <div className="portal-centered-column" data-wide={wide || undefined}>
          <div className="portal-centered-head">
            {icon && <div className="portal-centered-icon">{icon}</div>}
            <h1 className="portal-centered-title">{title}</h1>
            {subtitle && <p className="portal-centered-subtitle">{subtitle}</p>}
          </div>
          {children}
        </div>
      </main>
    </div>
  );
}
