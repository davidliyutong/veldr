-- P7b Cloud Account, Hub Directory, QR Pairing, Signaling, Leases, and Push Relay
-- Compatible with Cloudflare D1 (SQLite) and local bun:sqlite.

PRAGMA foreign_keys = ON;

-- Accounts, including external OIDC subject linkage.
CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  email_verified INTEGER NOT NULL DEFAULT 0,
  display_name TEXT,
  oidc_issuer TEXT,
  oidc_subject TEXT,
  disabled INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_accounts_oidc_subject
  ON accounts (oidc_issuer, oidc_subject)
  WHERE oidc_issuer IS NOT NULL AND oidc_subject IS NOT NULL;

-- Short-lived, single-use email OTPs (stored only as keyed hash).
CREATE TABLE IF NOT EXISTS email_otps (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  salt TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 5,
  expires_at INTEGER NOT NULL,
  consumed_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_email_otps_email_created
  ON email_otps (email, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_email_otps_expires
  ON email_otps (expires_at);

-- Headless CLI device-code login flow (short-lived, single-use).
CREATE TABLE IF NOT EXISTS device_codes (
  device_code_hash TEXT PRIMARY KEY,
  user_code TEXT NOT NULL UNIQUE,
  client_name TEXT NOT NULL,
  device_class TEXT NOT NULL DEFAULT 'desktop' CHECK (device_class IN ('desktop', 'mobile')),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'denied', 'consumed', 'expired')),
  account_id TEXT REFERENCES accounts (id) ON DELETE CASCADE,
  poll_interval_ms INTEGER NOT NULL DEFAULT 5000,
  last_polled_at INTEGER,
  poll_count INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER NOT NULL,
  approved_at INTEGER,
  consumed_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_device_codes_expires
  ON device_codes (expires_at);

-- OIDC authorization state & PKCE verifier storage (short-lived, single-use).
CREATE TABLE IF NOT EXISTS oidc_states (
  state TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  code_verifier TEXT NOT NULL,
  nonce TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  link_account_id TEXT REFERENCES accounts (id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL,
  consumed_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_oidc_states_expires
  ON oidc_states (expires_at);

-- Account sessions backing Secure, HttpOnly cookie sessions & CLI bearer tokens.
CREATE TABLE IF NOT EXISTS account_sessions (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  device_id TEXT,
  auth_method TEXT NOT NULL CHECK (auth_method IN ('email_otp', 'device_code', 'oidc')),
  user_agent TEXT,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER,
  last_seen_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_account_sessions_account
  ON account_sessions (account_id);
CREATE INDEX IF NOT EXISTS idx_account_sessions_expires
  ON account_sessions (expires_at);

-- Registered client devices per account (desktop | mobile).
CREATE TABLE IF NOT EXISTS devices (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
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
  account_id TEXT NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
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
  account_id TEXT NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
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
  account_id TEXT NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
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
  account_id TEXT NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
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
  account_id TEXT NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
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
  account_id TEXT NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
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

-- Fixed-window rate limit buckets (OTP send/verify, device-code poll, ticket issuance).
CREATE TABLE IF NOT EXISTS rate_limits (
  bucket_key TEXT PRIMARY KEY,
  count INTEGER NOT NULL,
  window_start INTEGER NOT NULL,
  window_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_rate_limits_window
  ON rate_limits (window_start);
