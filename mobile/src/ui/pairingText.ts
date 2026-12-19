// What the pairing page says about a failed pairing: each code the Hub, the
// pairing offer, the handshake or the phone's direct pairing fails with has
// its own text; any other code is named in a generic text.
import { PairingErrorCode } from '../../../backend/shared/proto/pairing/request.ts';
import { PairingOfferErrorCode } from '../../../backend/shared/proto/pairing/offer.ts';
import { DirectPairingErrorCode } from '../auth/index.ts';
import { t, type MessageKey } from '../i18n/index.ts';

const ERROR_TEXT: Readonly<Record<string, MessageKey>> = {
  [PairingErrorCode.CodeInvalid]: 'pair.error.pairing_code_invalid',
  [PairingErrorCode.CodeExpired]: 'pair.error.pairing_code_expired',
  [PairingErrorCode.CodeAttempts]: 'pair.error.pairing_code_attempts',
  [PairingErrorCode.CodeDisabled]: 'pair.error.pairing_code_disabled',
  [PairingErrorCode.CodeRequired]: 'pair.error.pairing_code_required',
  [PairingErrorCode.RequestsDisabled]: 'pair.error.pair_requests_disabled',
  [PairingErrorCode.CodesFull]: 'pair.error.pairing_codes_full',
  [PairingErrorCode.CodeNotClaimed]: 'pair.error.pairing_code_not_claimed',
  [PairingErrorCode.Rejected]: 'pair.error.pairing_rejected',
  [PairingErrorCode.DeviceClassMismatch]: 'pair.error.device_class_mismatch',
  [PairingErrorCode.RemoteNotPublished]: 'pair.error.remote_not_published',
  [PairingErrorCode.CodeUnsupported]: 'pair.error.pairing_code_unsupported',
  [PairingOfferErrorCode.Expired]: 'pair.error.offer_expired',
  [PairingOfferErrorCode.Invalid]: 'pair.error.invalid_offer',
  [PairingOfferErrorCode.UnsupportedVersion]: 'pair.error.unsupported_offer_version',
  [DirectPairingErrorCode.UntrustedCertificate]: 'pair.error.untrusted_certificate',
  [DirectPairingErrorCode.NoEndpoint]: 'pair.error.no_direct_endpoint',
  [DirectPairingErrorCode.Unreachable]: 'pair.error.hub_unreachable',
  [DirectPairingErrorCode.Timeout]: 'pair.error.pairing_timeout',
  [DirectPairingErrorCode.NotConfirmed]: 'pair.error.pairing_not_confirmed',
  [DirectPairingErrorCode.HubMismatch]: 'pair.error.hub_id_mismatch',
  [DirectPairingErrorCode.BadReply]: 'pair.error.bad_reply',
  [DirectPairingErrorCode.SignInRequired]: 'pair.error.sign_in_required',
  [DirectPairingErrorCode.CloudUnavailable]: 'pair.error.cloud_unavailable',
  device_revoked: 'pair.error.device_revoked',
  device_unknown: 'pair.error.device_unknown',
  [DirectPairingErrorCode.HubKeyMismatch]: 'pair.error.hub_pubkey_mismatch',
  handshake_closed: 'pair.error.handshake_closed',
  handshake_timeout: 'pair.error.handshake_timeout',
  proto_mismatch: 'pair.error.version_mismatch',
  api_mismatch: 'pair.error.version_mismatch',
  pairing_window_closed: 'pair.windowClosed',
  pairing_cancelled: 'pair.cancelled',
  pairing_changed: 'pair.error.changed',
  pairing_expired: 'pair.invalidQr',
  invalid_qr: 'pair.invalidQr',
};

const codeOf = (err: unknown): string | null =>
  typeof err === 'object' && err !== null && 'code' in err && typeof err.code === 'string' ? err.code : null;

/** The text for a pairing that failed with err. */
export function pairingErrorText(err: unknown): string {
  const code = codeOf(err);
  const key = code !== null ? ERROR_TEXT[code] : undefined;
  if (key) return t(key);
  return code !== null ? t('pair.error.generic', { message: code }) : t('pair.error.unknown');
}

/** Whether err ends a pairing the person cancelled (either flow). */
export const isPairingAborted = (err: unknown): boolean =>
  codeOf(err) === DirectPairingErrorCode.Aborted || (err instanceof DOMException && err.name === 'AbortError');
