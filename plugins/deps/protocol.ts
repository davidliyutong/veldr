// Declarative public API error codes for the managed dependencies feature.

export const ERROR_CODES = [
  'bad_request',
  'manifest_redirect_refused',
  'cancelled',
  'channel_pinned',
  'confirmation_required',
  'invalid_tarball',
  'manifest_fetch_failed',
  'manifest_too_large',
  'manifest_bad_signature',
  'manifest_cache_invalid',
  'manifest_untrusted',
  'manifest_invalid_json',
  'manifest_invalid_schema',
  'manifest_downgrade',
  'manifest_expired',
  'manifest_url_refused',
  'offline',
  'overrides_invalid',
  'overrides_changed',
  'registry_fetch_failed',
] as const;
