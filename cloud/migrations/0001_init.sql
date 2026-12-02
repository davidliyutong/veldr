-- Veldr Cloud: Account, Admin, OIDC, TOTP, Device-Code, Hub Directory, QR Pairing, Signaling, Leases, and Push Relay
-- Compatible with Cloudflare D1 (SQLite) and local bun:sqlite.

PRAGMA foreign_keys = ON;

-- Runtime settings edited by admins (site metadata, external OIDC IdP configuration).
-- Sensitive values (e.g. OIDC client_secret) are AES-GCM encrypted using APP_SECRET before storage.
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

-- Users (local password + optional TOTP MFA, and/or external OIDC subject linkage).
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL,
  email TEXT,
  display_name TEXT,
  password_hash TEXT,
  oidc_issuer TEXT,
  oidc_subject TEXT,
  role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('admin', 'user')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  totp_secret TEXT,
  totp_enabled INTEGER NOT NULL DEFAULT 0,
  totp_last_step INTEGER,
  created_at INTEGER NOT NULL,
  last_login_at INTEGER,
  updated_at INTEGER NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_users_username
  ON users (username COLLATE NOCASE);
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email
  ON users (email COLLATE NOCASE)
  WHERE email IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_oidc_subject
  ON users (oidc_issuer, oidc_subject)
  WHERE oidc_issuer IS NOT NULL AND oidc_subject IS NOT NULL;

-- Sessions backing HttpOnly cookie sessions ('web') and Hub/CLI bearer tokens ('cli').
-- `id` is the SHA-256 hex digest of the opaque random token; raw tokens are never stored.
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('web', 'cli')),
  name TEXT,
  device_id TEXT,
  mfa_pending INTEGER NOT NULL DEFAULT 0,
  mfa_failures INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  last_used_at INTEGER NOT NULL,
  revoked_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_sessions_user
  ON sessions (user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expires
  ON sessions (expires_at);
CREATE INDEX IF NOT EXISTS idx_sessions_device
  ON sessions (device_id)
  WHERE device_id IS NOT NULL;

-- Headless Hub/CLI device-code login flow (RFC 8628 semantics, short-lived, single-use).
CREATE TABLE IF NOT EXISTS device_codes (
  device_code_hash TEXT PRIMARY KEY,
  user_code TEXT NOT NULL UNIQUE,
  client_name TEXT NOT NULL,
  device_class TEXT NOT NULL DEFAULT 'desktop' CHECK (device_class IN ('desktop', 'mobile')),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'denied', 'consumed', 'expired')),
  user_id TEXT REFERENCES users (id) ON DELETE CASCADE,
  poll_interval_ms INTEGER NOT NULL DEFAULT 3000,
  last_polled_at INTEGER,
  poll_count INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER NOT NULL,
  approved_at INTEGER,
  consumed_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_device_codes_expires
  ON device_codes (expires_at);
CREATE INDEX IF NOT EXISTS idx_device_codes_user
  ON device_codes (user_id)
  WHERE user_id IS NOT NULL;

-- Registered client devices per user (desktop | mobile).
CREATE TABLE IF NOT EXISTS devices (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  pubkey TEXT NOT NULL,
  signing_pubkey TEXT NOT NULL,
  signing_alg TEXT NOT NULL DEFAULT 'Ed25519' CHECK (signing_alg IN ('Ed25519', 'ES256')),
  device_class TEXT NOT NULL CHECK (device_class IN ('desktop', 'mobile')),
  push_pubkey TEXT,
  revoked_at INTEGER,
  last_seen_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE (account_id, pubkey)
);

CREATE INDEX IF NOT EXISTS idx_devices_account
  ON devices (account_id);

-- Published Hub directory (opt-in via published = 1).
CREATE TABLE IF NOT EXISTS hub_directory (
  hub_id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  hub_pubkey TEXT NOT NULL,
  published INTEGER NOT NULL DEFAULT 0,
  endpoints_json TEXT NOT NULL DEFAULT '[]',
  version TEXT,
  online INTEGER NOT NULL DEFAULT 0,
  last_seen_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_hub_directory_account_published
  ON hub_directory (account_id, published);

-- QR pairing sessions (5-minute max TTL, PoP verification, single-winner atomic confirmation).
CREATE TABLE IF NOT EXISTS pairing_sessions (
  id TEXT PRIMARY KEY,
  hub_id TEXT NOT NULL REFERENCES hub_directory (hub_id) ON DELETE CASCADE,
  account_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  hub_pubkey TEXT NOT NULL,
  credential_hash TEXT NOT NULL UNIQUE,
  challenge TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'claimed', 'confirmed', 'expired', 'cancelled')),
  claimed_device_id TEXT REFERENCES devices (id) ON DELETE SET NULL,
  claimed_device_pubkey TEXT,
  claimed_signing_pubkey TEXT,
  claimed_signing_alg TEXT,
  claimed_device_class TEXT CHECK (claimed_device_class IS NULL OR claimed_device_class IN ('desktop', 'mobile')),
  claimed_device_name TEXT,
  claimed_push_pubkey TEXT,
  claimed_pop_verified INTEGER NOT NULL DEFAULT 0,
  claimed_at INTEGER,
  confirmed_by TEXT,
  confirmed_device_id TEXT REFERENCES devices (id) ON DELETE SET NULL,
  confirmed_at INTEGER,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_pairing_sessions_hub
  ON pairing_sessions (hub_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_pairing_sessions_expires
  ON pairing_sessions (expires_at);

-- Confirmed cloud pairing index linking Hub <-> Device (tracks cloud-side revocation).
CREATE TABLE IF NOT EXISTS hub_device_pairings (
  hub_id TEXT NOT NULL REFERENCES hub_directory (hub_id) ON DELETE CASCADE,
  device_id TEXT NOT NULL REFERENCES devices (id) ON DELETE CASCADE,
  account_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  pairing_session_id TEXT REFERENCES pairing_sessions (id) ON DELETE SET NULL,
  device_pubkey TEXT NOT NULL,
  hub_pubkey TEXT NOT NULL,
  push_pubkey TEXT,
  revoked_at INTEGER,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (hub_id, device_id)
);

CREATE INDEX IF NOT EXISTS idx_hub_device_pairings_device
  ON hub_device_pairings (device_id);

-- Short-lived cloud discovery session authorization leases (strictly max 5 min TTL).
CREATE TABLE IF NOT EXISTS session_leases (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  hub_id TEXT NOT NULL REFERENCES hub_directory (hub_id) ON DELETE CASCADE,
  device_id TEXT NOT NULL REFERENCES devices (id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at INTEGER NOT NULL,
  renewed_count INTEGER NOT NULL DEFAULT 0,
  revoked_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_session_leases_device
  ON session_leases (device_id);
CREATE INDEX IF NOT EXISTS idx_session_leases_expires
  ON session_leases (expires_at);

-- One-time signaling connection tickets (redeemed atomically before WS upgrade).
CREATE TABLE IF NOT EXISTS signaling_tickets (
  id TEXT PRIMARY KEY,
  ticket_hash TEXT NOT NULL UNIQUE,
  account_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  hub_id TEXT NOT NULL REFERENCES hub_directory (hub_id) ON DELETE CASCADE,
  device_id TEXT REFERENCES devices (id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('client', 'hub')),
  lease_id TEXT REFERENCES session_leases (id) ON DELETE SET NULL,
  expires_at INTEGER NOT NULL,
  redeemed_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_signaling_tickets_device
  ON signaling_tickets (device_id);
CREATE INDEX IF NOT EXISTS idx_signaling_tickets_expires
  ON signaling_tickets (expires_at);

-- Web Push subscriptions keyed by opaque routing_id (Hub never sees raw endpoint).
CREATE TABLE IF NOT EXISTS push_subscriptions (
  routing_id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  device_id TEXT NOT NULL REFERENCES devices (id) ON DELETE CASCADE,
  hub_id TEXT REFERENCES hub_directory (hub_id) ON DELETE CASCADE,
  endpoint TEXT NOT NULL,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  disabled_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_push_subscriptions_device
  ON push_subscriptions (device_id);

-- Push relay delivery log & eventId deduplication table (bounded retention via expires_at).
CREATE TABLE IF NOT EXISTS push_deliveries (
  routing_id TEXT NOT NULL REFERENCES push_subscriptions (routing_id) ON DELETE CASCADE,
  event_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued', 'delivered', 'failed', 'rejected_revoked')),
  attempts INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  delivered_at INTEGER,
  PRIMARY KEY (routing_id, event_id)
);

CREATE INDEX IF NOT EXISTS idx_push_deliveries_expires
  ON push_deliveries (expires_at);

-- Fixed-window rate limit buckets (login, setup, device-code start/poll, ticket issuance, push relay).
CREATE TABLE IF NOT EXISTS rate_limits (
  bucket_key TEXT PRIMARY KEY,
  count INTEGER NOT NULL,
  window_start INTEGER NOT NULL,
  window_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_rate_limits_window
  ON rate_limits (window_start);
