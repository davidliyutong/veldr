// Declarative public API error codes for the AI providers feature.

export const ERROR_CODES = [
  'auth_failed',
  'auth_required',
  'bad_request',
  'exists',
  'invalid_response',
  'model_unavailable',
  'not_configured',
  'not_found',
  'provider_changed',
  'provider_disabled',
  'provider_missing',
  'quota_exceeded',
  'rate_limited',
  'upstream_error',
  'upstream_rejected',
  'upstream_unreachable',
] as const;
