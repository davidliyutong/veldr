import { useState } from 'react';
import { Link, Outlet, useLocation, useNavigate } from 'react-router';
import { KeyRound, LogOut, Menu, Settings, SlidersHorizontal, UserCircle, Users, X } from 'lucide-react';
import { APP_NAME } from '../brand.ts';
import { useI18n } from '../i18n/index.tsx';
import { displayName } from '../lib/format.ts';
import { useSession, useUser } from '../lib/session.tsx';
import { PreferencesControls } from './Ui.tsx';

export function AppShell() {
  const { t } = useI18n();
  const { info, logout } = useSession();
  const user = useUser();
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const [drawerOpen, setDrawerOpen] = useState(false);

  const brandName = info.name || APP_NAME;
  const userLabel = displayName(user);
  const isActive = (prefix: string) => pathname === prefix || pathname.startsWith(`${prefix}/`);

  const handleSignOut = async () => {
    await logout();
    navigate('/login', { replace: true });
  };

  return (
    <div className="app-shell">
      <div className={`sidebar-backdrop${drawerOpen ? ' open' : ''}`} onClick={() => setDrawerOpen(false)} />

      <aside className={`sidebar${drawerOpen ? ' open' : ''}`}>
        <div className="sidebar-header">
          <Link to="/settings" className="brand-mark" onClick={() => setDrawerOpen(false)}>
            <img src="/icon.svg" alt="" className="brand-logo" />
            <span>{brandName}</span>
          </Link>
          <button type="button" className="btn-icon mobile-menu-btn" onClick={() => setDrawerOpen(false)} aria-label={t('common.close')}>
            <X size={16} />
          </button>
        </div>

        <nav className="sidebar-nav" aria-label={t('nav.cloudPortal')}>
          <div>
            <div className="nav-list">
              <Link to="/settings" className={`nav-item${isActive('/settings') ? ' active' : ''}`} onClick={() => setDrawerOpen(false)}>
                <UserCircle size={17} />
                <span>{t('nav.account')}</span>
              </Link>
              <Link to="/device" className={`nav-item${isActive('/device') ? ' active' : ''}`} onClick={() => setDrawerOpen(false)}>
                <KeyRound size={17} />
                <span>{t('nav.deviceAuthorize')}</span>
              </Link>
            </div>
          </div>

          {user.role === 'admin' && (
            <div>
              <div className="nav-group-label">{t('nav.admin')}</div>
              <div className="nav-list">
                <Link
                  to="/admin/users"
                  className={`nav-item${isActive('/admin/users') ? ' active' : ''}`}
                  onClick={() => setDrawerOpen(false)}
                >
                  <Users size={17} />
                  <span>{t('nav.users')}</span>
                </Link>
                <Link
                  to="/admin/settings"
                  className={`nav-item${isActive('/admin/settings') ? ' active' : ''}`}
                  onClick={() => setDrawerOpen(false)}
                >
                  <SlidersHorizontal size={17} />
                  <span>{t('nav.settings')}</span>
                </Link>
              </div>
            </div>
          )}
        </nav>

        <div className="sidebar-footer">
          <div className="user-chip">
            <div className="user-avatar" aria-hidden="true">
              {userLabel.slice(0, 1)}
            </div>
            <div className="user-meta">
              <div className="user-name">{userLabel}</div>
              <div className="user-sub">{user.email ?? user.username}</div>
            </div>
          </div>
          <button type="button" className="btn-icon" onClick={handleSignOut} aria-label={t('nav.logout')} title={t('nav.logout')}>
            <LogOut size={15} />
          </button>
        </div>
      </aside>

      <div className="shell-body">
        <header className="topbar">
          <div className="topbar-left">
            <button type="button" className="btn-icon mobile-menu-btn" onClick={() => setDrawerOpen(true)} aria-label={t('nav.menu')}>
              <Menu size={17} />
            </button>
            <span className="brand-sub">
              <Settings size={11} style={{ verticalAlign: '-1px', marginRight: 4 }} />
              {t('nav.cloudPortal')}
            </span>
          </div>

          <div className="topbar-right">
            <PreferencesControls />
            <button type="button" className="btn btn-secondary btn-sm" onClick={handleSignOut}>
              <LogOut size={14} />
              <span>{t('nav.logout')}</span>
            </button>
          </div>
        </header>

        <main className="shell-main">
          <Outlet />
        </main>
      </div>
    </div>
  );
}
