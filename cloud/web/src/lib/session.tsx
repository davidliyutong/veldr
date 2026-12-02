import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { CloudOff } from 'lucide-react';
import { api, ApiError, onUnauthorized, type ServerInfo, type User } from '../api/index.ts';
import { APP_NAME } from '../brand.ts';
import { useI18n } from '../i18n/index.tsx';

export interface SessionContextValue {
  info: ServerInfo;
  user: User | null;
  mfaPending: boolean;
  refresh: () => Promise<void>;
  setUser: (u: User | null, mfaPending?: boolean) => void;
  logout: () => Promise<void>;
}

const SessionContext = createContext<SessionContextValue | null>(null);

export function SessionProvider({ children }: { children: ReactNode }) {
  const { t, errMsg } = useI18n();
  const [info, setInfo] = useState<ServerInfo | null>(null);
  const [user, setUserState] = useState<User | null>(null);
  const [mfaPending, setMfaPending] = useState(false);
  const [bootError, setBootError] = useState<unknown>(null);

  const refresh = useCallback(async () => {
    const [infoRes, meRes] = await Promise.all([
      api.info(),
      api.auth.me().catch((err) => {
        if (err instanceof ApiError && err.status === 401) {
          return err.code === 'mfa_required' ? ('mfa' as const) : null;
        }
        throw err;
      }),
    ]);
    setInfo(infoRes);
    if (meRes === 'mfa') {
      setUserState(null);
      setMfaPending(true);
    } else if (meRes) {
      setUserState(meRes.mfa_pending ? null : meRes.user);
      setMfaPending(meRes.mfa_pending);
    } else {
      setUserState(null);
      setMfaPending(false);
    }
  }, []);

  useEffect(() => {
    refresh().catch(setBootError);
  }, [refresh]);

  useEffect(() => {
    return onUnauthorized((err) => {
      setUserState(null);
      setMfaPending(err.code === 'mfa_required');
    });
  }, []);

  useEffect(() => {
    if (info && typeof document !== 'undefined') {
      document.title = `${info.name || APP_NAME} Cloud`;
    }
  }, [info]);

  const setUser = useCallback((u: User | null, pending = false) => {
    setUserState(u);
    setMfaPending(pending);
  }, []);

  const logout = useCallback(async () => {
    await api.auth.logout().catch(() => undefined);
    setUserState(null);
    setMfaPending(false);
  }, []);

  const value = useMemo<SessionContextValue | null>(() => {
    if (!info) return null;
    return { info, user, mfaPending, refresh, setUser, logout };
  }, [info, user, mfaPending, refresh, setUser, logout]);

  if (bootError) {
    return (
      <div className="boot-screen">
        <CloudOff size={40} className="muted-icon" />
        <p className="boot-error">{errMsg(bootError)}</p>
        <button
          type="button"
          className="btn btn-secondary"
          onClick={() => {
            setBootError(null);
            refresh().catch(setBootError);
          }}
        >
          {t('common.retry')}
        </button>
      </div>
    );
  }

  if (!value) {
    return (
      <div className="boot-screen" aria-busy="true">
        <span className="spinner" />
        <span className="muted">{t('common.loading')}</span>
      </div>
    );
  }

  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

export function useSession(): SessionContextValue {
  const ctx = useContext(SessionContext);
  if (!ctx) throw new Error('useSession must be used within SessionProvider');
  return ctx;
}

export function useUser(): User {
  const { user } = useSession();
  if (!user) throw new Error('useUser requires an authenticated user');
  return user;
}
