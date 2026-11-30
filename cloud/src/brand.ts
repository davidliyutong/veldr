import { DOMAIN, ENV_PREFIX, NAME, SLUG } from '../../backend/shared/lib/brand';

export { DOMAIN, ENV_PREFIX, NAME, SLUG };

/** Production cloud API hostname. */
export const API_HOST = `api.${DOMAIN}`;

/** Production cloud API base URL. */
export const API_BASE_URL = `https://${API_HOST}`;

/** Default app verification URL base for headless CLI device-code login. */
export const DEVICE_VERIFY_URL = `https://${DOMAIN}/device`;

/** Session cookie name (Secure, HttpOnly, SameSite=Lax). */
export const SESSION_COOKIE_NAME = `${SLUG}_session`;

/** Short-lived OIDC state binding cookie name. */
export const OIDC_STATE_COOKIE_NAME = `${SLUG}_oidc`;

/** Canonical domain-separation tag for QR pairing proof-of-possession signatures. */
export const PAIR_POP_DOMAIN = `${SLUG}-pair-pop-v1`;

/** Default VAPID contact subject for Web Push JWTs. */
export const DEFAULT_VAPID_SUBJECT = `mailto:push@${DOMAIN}`;
