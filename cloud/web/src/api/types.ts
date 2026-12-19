export type UserRole = 'admin' | 'user';
export type UserStatus = 'active' | 'disabled';

export interface ServerInfo {
  name: string;
  version: string;
  setup_required: boolean;
  oidc_enabled: boolean;
  oidc_button_label: string;
  public_url: string;
  vapid_public_key: string | null;
}

export interface User {
  id: string;
  username: string;
  email: string | null;
  display_name: string | null;
  role: UserRole;
  status: UserStatus;
  totp_enabled: boolean;
  has_password: boolean;
  oidc_linked: boolean;
  created_at: number;
  last_login_at: number | null;
}

export interface MeResponse {
  user: User;
  mfa_pending: boolean;
}

export interface LoginResponse {
  user: User;
  mfa_required: boolean;
}

export interface SetupInput {
  secret: string;
  username: string;
  password: string;
  email?: string;
}

export interface TotpSetupResponse {
  secret: string;
  otpauth_url: string;
}

export interface SessionInfo {
  id: string;
  kind: string;
  name: string | null;
  created_at: number;
  last_used_at: number | null;
  expires_at: number | null;
  current: boolean;
}

export interface DeviceCodeInfo {
  user_code: string;
  client_name: string;
  device_class: string;
  status: string;
  created_at: number;
  expires_at: number;
}

export interface CloudDevice {
  id: string;
  name: string;
  deviceClass: string;
  pubkey: string;
  revokedAt: number | null;
  lastSeenAt: number | null;
  createdAt: number;
}

export interface CloudHub {
  registrationId?: string;
  hubId: string;
  name: string;
  hubPubkey: string;
  published: boolean;
  online: boolean;
  version: string | null;
  lastSeenAt: number | null;
}

export interface AdminUsersResponse {
  users: User[];
  total: number;
}

export interface AdminCreateUserInput {
  username: string;
  password: string;
  email?: string;
  display_name?: string;
  role?: UserRole;
}

export interface AdminUpdateUserInput {
  role?: UserRole;
  status?: UserStatus;
  display_name?: string | null;
  email?: string | null;
}

export interface AdminOidcSettings {
  enabled: boolean;
  issuer: string;
  client_id: string;
  client_secret_set: boolean;
  scopes: string;
  button_label: string;
  admin_group: string;
  auto_register: boolean;
  allow_email_link: boolean;
  redirect_uri: string;
}

export interface AdminSettings {
  site: {
    name: string;
  };
  oidc: AdminOidcSettings;
}

export interface AdminSettingsPatch {
  site?: {
    name?: string;
  };
  oidc?: {
    enabled?: boolean;
    issuer?: string;
    client_id?: string;
    client_secret?: string | null;
    scopes?: string;
    button_label?: string;
    admin_group?: string;
    auto_register?: boolean;
    allow_email_link?: boolean;
  };
}

export interface OidcTestResult {
  ok: boolean;
  discovery?: Record<string, unknown>;
  error?: string;
}
