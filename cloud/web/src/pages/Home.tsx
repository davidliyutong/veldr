// The narrow layout's home: the places in their groups (components/nav.ts,
// the wide layout's navigation), each a row with what it holds on its second
// line, entered level by level; then this browser's language and theme, and
// Sign Out.
import { useNavigate } from 'react-router';
import { LogOut } from 'lucide-react';
import { List, ListRow } from '../../../../web/src/ui/ListRow.tsx';
import { AppBar } from '../components/Page.tsx';
import { navFor, type NavItem } from '../components/nav.ts';
import { LanguageSelect, ThemeSegmented } from '../components/Preferences.tsx';
import { APP_NAME } from '../brand.ts';
import { useI18n } from '../i18n/index.tsx';
import { displayName } from '../lib/format.ts';
import { useSession, useUser } from '../lib/session.tsx';

export function HomePage() {
  const { t } = useI18n();
  const { info, logout } = useSession();
  const user = useUser();
  const navigate = useNavigate();

  /** A place's second line: what it holds, or how it stands. */
  const meta = (item: NavItem): string => {
    if (item.path === '/settings/profile') return [displayName(user), user.email ?? user.username].join(' · ');
    if (item.path === '/settings/security') return t(user.totp_enabled ? 'totp.on' : 'totp.off');
    return t(item.description);
  };

  return (
    <>
      <AppBar title={info.name || APP_NAME} />
      <div className="portal-page portal-home" data-page="home">
        {navFor(user.role === 'admin').map((group) => (
          <section key={group.id} className="portal-group" aria-labelledby={`home-${group.id}`}>
            <h2 id={`home-${group.id}`} className="portal-group-title">
              {t(group.label)}
            </h2>
            <List flush className="portal-list">
              {group.items.map((item) => (
                <ListRow
                  key={item.path}
                  icon={<item.icon aria-hidden />}
                  title={t(item.label)}
                  meta={meta(item)}
                  onOpen={() => navigate(item.path, { state: { fromHome: true } })}
                  data-place={item.path}
                />
              ))}
            </List>
          </section>
        ))}
        <section className="portal-group" aria-labelledby="home-preferences">
          <h2 id="home-preferences" className="portal-group-title">
            {t('nav.group.preferences')}
          </h2>
          <List flush className="portal-list">
            <ListRow title={t('nav.language')} actions={<LanguageSelect />} className="portal-control-row" />
            <ListRow title={t('nav.theme')} actions={<ThemeSegmented />} className="portal-control-row" />
            <ListRow
              icon={<LogOut aria-hidden />}
              title={t('nav.logout')}
              onOpen={() => {
                void logout().then(() => navigate('/login', { replace: true }));
              }}
              className="portal-danger-row"
              data-place="sign-out"
            />
          </List>
        </section>
      </div>
    </>
  );
}
