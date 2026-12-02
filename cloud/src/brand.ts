import { DOMAIN, ENV_PREFIX, NAME, SLUG } from '../../backend/shared/lib/brand';

export { DOMAIN, ENV_PREFIX, NAME, SLUG };

/** Cloud service version. */
export const CLOUD_VERSION = '0.2.0';

/** Default site display name for cloud deployments. */
export const DEFAULT_SITE_NAME = `${NAME.charAt(0).toUpperCase()}${NAME.slice(1)} Cloud`;

/** Canonical default cloud hostname (`cloud.<DOMAIN>`). */
export const CLOUD_HOST = `cloud.${DOMAIN}`;

/** Default cloud base URL. */
export const CLOUD_BASE_URL = `https://${CLOUD_HOST}`;

/** Session cookie name (HttpOnly, SameSite=Lax, Secure on HTTPS). */
export const SESSION_COOKIE_NAME = `${SLUG}_session`;

/** Short-lived host-only OIDC state cookie name. */
export const OIDC_STATE_COOKIE_NAME = `${SLUG}_oidc`;

/** Opaque session token prefix. */
export const SESSION_TOKEN_PREFIX = `${SLUG}_`;

/** Canonical domain-separation tag for QR pairing proof-of-possession signatures. */
export const PAIR_POP_DOMAIN = `${SLUG}-pair-pop-v1`;

/** Default VAPID contact subject for Web Push JWTs. */
export const DEFAULT_VAPID_SUBJECT = `mailto:push@${DOMAIN}`;
