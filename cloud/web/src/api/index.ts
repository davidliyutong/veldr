import { http, qs } from './client.ts';
import type {
  AdminCreateUserInput,
  AdminSettings,
  AdminSettingsPatch,
  AdminUpdateUserInput,
  AdminUsersResponse,
  CloudDevice,
  CloudHub,
  DeviceCodeInfo,
  LoginResponse,
  MeResponse,
  OidcTestResult,
  ServerInfo,
  SessionInfo,
  SetupInput,
  TotpSetupResponse,
  User,
} from './types.ts';

export { ApiError, onUnauthorized } from './client.ts';
export type * from './types.ts';

export const api = {
  info: () => http.get<ServerInfo>('/api/info', { quiet401: true }),
  setup: (body: SetupInput) => http.post<{ user: User }>('/api/setup', body, { quiet401: true }),

  auth: {
    login: (username: string, password: string) => http.post<LoginResponse>('/api/auth/login', { username, password }, { quiet401: true }),
    mfa: (code: string) => http.post<{ user: User }>('/api/auth/mfa', { code }, { quiet401: true }),
    logout: () => http.post<void>('/api/auth/logout', undefined, { quiet401: true }),
    me: () => http.get<MeResponse>('/api/auth/me', { quiet401: true }),
    changePassword: (body: { current_password?: string; new_password: string }) =>
      http.post<void>('/api/auth/password', body, { quiet401: true }),
    totpSetup: () => http.post<TotpSetupResponse>('/api/auth/totp/setup'),
    totpEnable: (code: string) => http.post<void>('/api/auth/totp/enable', { code }),
    totpDisable: (body: { code: string; current_password?: string }) => http.post<void>('/api/auth/totp/disable', body, { quiet401: true }),
    sessions: () => http.get<{ sessions: SessionInfo[] }>('/api/auth/sessions'),
    revokeSession: (id: string) => http.del<void>(`/api/auth/sessions/${encodeURIComponent(id)}`),
    revokeAllSessions: () => http.post<{ ok: true; revoked: number }>('/api/auth/sessions/revoke-all'),
    oidcStartUrl: (redirect: string) => `/api/auth/oidc/start?redirect=${encodeURIComponent(redirect)}`,
  },

  deviceCode: {
    get: (code: string) => http.get<DeviceCodeInfo>(`/api/device-code/${encodeURIComponent(code)}`),
    approve: (code: string) => http.post<void>(`/api/device-code/${encodeURIComponent(code)}/approve`),
    deny: (code: string) => http.post<void>(`/api/device-code/${encodeURIComponent(code)}/deny`),
  },

  devices: {
    list: () => http.get<{ devices: CloudDevice[] }>('/v1/devices'),
    revoke: (id: string) => http.post<unknown>(`/v1/devices/${encodeURIComponent(id)}/revoke`),
  },

  hubs: {
    unregister: (hubId: string, id: string) =>
      http.del<{ ok: true }>(`/v1/hubs/${encodeURIComponent(hubId)}/registration/${encodeURIComponent(id)}`),
    list: () => http.get<{ hubs: CloudHub[] }>('/v1/hubs'),
    setPublished: (hubId: string, published: boolean) =>
      http.post<{ hub: CloudHub }>(`/v1/hubs/${encodeURIComponent(hubId)}/publish`, { published }),
  },

  admin: {
    users: (params: { q?: string; limit?: number; offset?: number } = {}) => http.get<AdminUsersResponse>(`/api/admin/users${qs(params)}`),
    createUser: (body: AdminCreateUserInput) => http.post<{ user: User }>('/api/admin/users', body),
    updateUser: (id: string, body: AdminUpdateUserInput) => http.patch<{ user: User }>(`/api/admin/users/${encodeURIComponent(id)}`, body),
    resetMfa: (id: string) => http.post<void>(`/api/admin/users/${encodeURIComponent(id)}/reset-mfa`),
    deleteUser: (id: string) => http.del<void>(`/api/admin/users/${encodeURIComponent(id)}`),
    settings: () => http.get<AdminSettings>('/api/admin/settings'),
    saveSettings: (patch: AdminSettingsPatch) => http.put<AdminSettings>('/api/admin/settings', patch),
    testOidc: (issuer: string) => http.post<OidcTestResult>('/api/admin/oidc/test', { issuer }),
  },
};
