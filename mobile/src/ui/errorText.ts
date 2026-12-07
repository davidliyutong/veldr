// What the app says about a failure: the Hub, the Cloud and the phone's own
// operations fail with codes, each known one its own words; any other says
// that the action failed and names its code, never a raw message.
import { BoundedQueueFullError } from '../ops/index.ts';
import { t, type MessageKey } from '../i18n/index.ts';

const ERROR_TEXT: Readonly<Record<string, MessageKey>> = {
  outcome_unknown: 'error.outcome_unknown',
  link_closed: 'error.not_connected',
  not_connected: 'error.not_connected',
  device_class_denied: 'error.device_class_denied',
  op_forbidden_on_mobile: 'error.device_class_denied',
  forbidden: 'error.forbidden',
  not_found: 'error.not_found',
  machine_offline: 'error.machine_offline',
  offline: 'error.machine_offline',
  too_large: 'error.too_large',
  timeout: 'error.timeout',
  invalid_credentials: 'error.invalid_credentials',
  invalid_code: 'error.invalid_code',
  mfa_attempts_exceeded: 'error.mfa_attempts_exceeded',
  account_disabled: 'error.account_disabled',
  rate_limited: 'error.rate_limited',
  login_rate_limited: 'error.rate_limited',
  unauthorized: 'error.unauthorized',
  terminal_attach_failed: 'error.terminal_attach_failed',
  approval_failed: 'error.approval_failed',
};

/** A failure's code: the error's own (HubOpError, CloudApiError, the
 * transports'), or a code given as text. */
export function errorCode(err: unknown): string | null {
  if (typeof err === 'string') return err || null;
  if (typeof err === 'object' && err !== null && 'code' in err && typeof err.code === 'string' && err.code) return err.code;
  return null;
}

/** The words for a failure. */
export function errorText(err: unknown): string {
  if (err instanceof BoundedQueueFullError) return t('error.queue_full');
  const code = errorCode(err);
  const key = code !== null ? ERROR_TEXT[code] : undefined;
  if (key) return t(key);
  return code !== null ? t('error.generic', { code }) : t('error.unknown');
}
