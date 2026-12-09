import type { ReactNode } from 'react';
import { BrowserRouter, Navigate, Outlet, Route, Routes, useLocation } from 'react-router';
import { AppShell } from './components/AppShell.tsx';
import { I18nProvider, type Locale } from './i18n/index.tsx';
import { SessionProvider, useSession } from './lib/session.tsx';
import { ThemeProvider } from './lib/theme.tsx';
import { ToastProvider } from './lib/toast.tsx';
import { AdminSettingsPage } from './pages/admin/AdminSettings.tsx';
import { UsersPage } from './pages/admin/Users.tsx';
import { DeviceAuthorizePage } from './pages/DeviceAuthorize.tsx';
import { LoginPage } from './pages/Login.tsx';
import { NotFoundPage } from './pages/NotFound.tsx';
import { SettingsPage } from './pages/Settings.tsx';
import { SetupPage } from './pages/Setup.tsx';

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
    return <Navigate to="/settings" replace />;
  }
  return <>{children}</>;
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
              <AppShell />
            </RequireAuth>
          }
        >
          <Route path="/" element={<Navigate to="/settings" replace />} />
          <Route path="/settings" element={<SettingsPage />} />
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

export function PortalProviders({ children, initialLocale }: { children: ReactNode; initialLocale?: Locale }) {
  return (
    <I18nProvider initialLocale={initialLocale}>
      <ThemeProvider>
        <ToastProvider>
          <SessionProvider>{children}</SessionProvider>
        </ToastProvider>
      </ThemeProvider>
    </I18nProvider>
  );
}

export function App() {
  return (
    <BrowserRouter>
      <PortalProviders>
        <PortalRoutes />
      </PortalProviders>
    </BrowserRouter>
  );
}
