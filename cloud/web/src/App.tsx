import type { ReactNode } from 'react';
import { BrowserRouter, Navigate, Outlet, Route, Routes, useLocation, useParams, useSearchParams } from 'react-router';
import { deferredView } from '@workspace/ui/States';
import { UiProvider } from '@workspace/ui/UiProvider';
import { ACCOUNT_SECTIONS, FIRST_PLACE, type AccountSection } from './components/nav.ts';
import { Shell } from './components/Shell.tsx';
import { I18nProvider, useI18n, type Locale } from './i18n/index.tsx';
import { AppearanceProvider } from './lib/appearance.tsx';
import { ActionsProvider } from './lib/commands.tsx';
import { LayoutProvider, useLayout } from './lib/layout.tsx';
import { SessionProvider, useSession } from './lib/session.tsx';
import { PortalNotifications } from './lib/toast.tsx';
import { HomePage } from './pages/Home.tsx';
import { LoginPage } from './pages/Login.tsx';
import { NotFoundPage } from './pages/NotFound.tsx';

// A route element is created before its guards run. Loading starts
// only once the authorized page actually mounts.
const AdminSettingsPage = deferredView(() => import('./pages/admin/AdminSettings.tsx').then((m) => m.AdminSettingsPage));
const UsersPage = deferredView(() => import('./pages/admin/Users.tsx').then((m) => m.UsersPage));
const DeviceAuthorizePage = deferredView(() => import('./pages/DeviceAuthorize.tsx').then((m) => m.DeviceAuthorizePage));
const DevicesPage = deferredView(() => import('./pages/settings/Devices.tsx').then((m) => m.DevicesPage));
const HubsPage = deferredView(() => import('./pages/settings/Hubs.tsx').then((m) => m.HubsPage));
const ProfilePage = deferredView(() => import('./pages/settings/Profile.tsx').then((m) => m.ProfilePage));
const SecurityPage = deferredView(() => import('./pages/settings/Security.tsx').then((m) => m.SecurityPage));
const SessionsPage = deferredView(() => import('./pages/settings/Sessions.tsx').then((m) => m.SessionsPage));
const SetupPage = deferredView(() => import('./pages/Setup.tsx').then((m) => m.SetupPage));

function SetupGuard() {
  const { info } = useSession();
  const { pathname } = useLocation();
  if (info.setup_required && pathname !== '/setup') {
    return <Navigate to="/setup" replace />;
  }
  return <Outlet />;
}

function RequireAuth({ children }: { children: ReactNode }) {
  const { user, mfaPending } = useSession();
  const loc = useLocation();
  if (!user || mfaPending) {
    const redirect = encodeURIComponent(loc.pathname + loc.search);
    return <Navigate to={`/login?redirect=${redirect}${mfaPending ? '&mfa=1' : ''}`} replace />;
  }
  return <>{children}</>;
}

function RequireAdmin({ children }: { children: ReactNode }) {
  const { user } = useSession();
  if (user?.role !== 'admin') {
    return <Navigate to={FIRST_PLACE} replace />;
  }
  return <>{children}</>;
}

/** The home: the list of places in the narrow layout; in the wide one the
 * navigation is always at hand, so the first place. */
function HomeRoute() {
  return useLayout() === 'narrow' ? <HomePage /> : <Navigate to={FIRST_PLACE} replace />;
}

const isSection = (s: string | null | undefined): s is AccountSection => !!s && (ACCOUNT_SECTIONS as readonly string[]).includes(s);

/** The account's sections were tabs of /settings (?tab=security, #devices):
 * such links open the section's own page. */
function SettingsRedirect() {
  const [params] = useSearchParams();
  const { hash } = useLocation();
  const asked = params.get('tab') || hash.replace(/^#/, '');
  return <Navigate to={`/settings/${isSection(asked) ? asked : 'profile'}`} replace />;
}

const SECTIONS: Record<AccountSection, () => ReactNode> = {
  profile: () => <ProfilePage />,
  security: () => <SecurityPage />,
  sessions: () => <SessionsPage />,
  devices: () => <DevicesPage />,
  hubs: () => <HubsPage />,
};

function SettingsSection() {
  const { section } = useParams();
  return isSection(section) ? SECTIONS[section]() : <NotFoundPage />;
}

export function PortalRoutes() {
  return (
    <Routes>
      <Route element={<SetupGuard />}>
        <Route path="/setup" element={<SetupPage />} />
        <Route path="/login" element={<LoginPage />} />
        <Route
          path="/device"
          element={
            <RequireAuth>
              <DeviceAuthorizePage />
            </RequireAuth>
          }
        />
        <Route
          element={
            <RequireAuth>
              <Shell />
            </RequireAuth>
          }
        >
          <Route path="/" element={<HomeRoute />} />
          <Route path="/settings" element={<SettingsRedirect />} />
          <Route path="/settings/:section" element={<SettingsSection />} />
          <Route
            path="/admin"
            element={
              <RequireAdmin>
                <Navigate to="/admin/users" replace />
              </RequireAdmin>
            }
          />
          <Route
            path="/admin/users"
            element={
              <RequireAdmin>
                <UsersPage />
              </RequireAdmin>
            }
          />
          <Route
            path="/admin/settings"
            element={
              <RequireAdmin>
                <AdminSettingsPage />
              </RequireAdmin>
            }
          />
          <Route path="*" element={<NotFoundPage />} />
        </Route>
      </Route>
    </Routes>
  );
}

/** The kit's React Aria in the portal's language. */
function KitLanguage({ children }: { children: ReactNode }) {
  const { locale } = useI18n();
  return <UiProvider locale={locale}>{children}</UiProvider>;
}

export function PortalProviders({ children, initialLocale }: { children: ReactNode; initialLocale?: Locale }) {
  return (
    <I18nProvider initialLocale={initialLocale}>
      <KitLanguage>
        <AppearanceProvider>
          <LayoutProvider>
            <ActionsProvider>
              <SessionProvider>{children}</SessionProvider>
              <PortalNotifications />
            </ActionsProvider>
          </LayoutProvider>
        </AppearanceProvider>
      </KitLanguage>
    </I18nProvider>
  );
}

export function App({ bootLanguage }: { bootLanguage?: Locale } = {}) {
  return (
    <BrowserRouter>
      <PortalProviders initialLocale={bootLanguage}>
        <PortalRoutes />
      </PortalProviders>
    </BrowserRouter>
  );
}
