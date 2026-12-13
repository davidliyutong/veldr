// Declarative public API error codes for the managed dependencies feature.

export const ERROR_CODES = [
  'bad_request',
  'cancelled',
  'channel_pinned',
  'confirmation_required',
  'invalid_tarball',
  'manifest_fetch_failed',
  'manifest_url_refused',
  'offline',
  'registry_fetch_failed',
] as const;
