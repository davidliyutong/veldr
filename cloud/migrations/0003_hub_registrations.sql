-- A publisher can outlive the interactive sign-in that enrolled it.
CREATE TABLE hub_registrations (
  hub_id TEXT PRIMARY KEY REFERENCES hub_directory(hub_id) ON DELETE CASCADE,
  account_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  hub_pubkey TEXT NOT NULL,
  id TEXT NOT NULL UNIQUE,
  secret_hash TEXT NOT NULL UNIQUE,
  window_id TEXT,
  window_expires INTEGER,
  created_at INTEGER NOT NULL
);

CREATE TABLE hub_sessions (
  token_hash TEXT PRIMARY KEY,
  registration_id TEXT NOT NULL REFERENCES hub_registrations(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);
CREATE INDEX idx_hub_sessions_registration ON hub_sessions(registration_id);
CREATE INDEX idx_hub_sessions_expires ON hub_sessions(expires_at);

ALTER TABLE pairing_sessions ADD COLUMN directory_window TEXT;
