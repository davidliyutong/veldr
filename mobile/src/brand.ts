// Product brand constants for the Mobile HTTPS PWA.
// Re-exported directly from backend/shared/lib/brand.ts so no product name
// is ever hardcoded in mobile/.

import { DOMAIN, ENV_PREFIX, NAME, SLUG } from '../../backend/shared/lib/brand.ts';

export const APP_NAME = NAME;
export const APP_SLUG = SLUG;
export const APP_DOMAIN = DOMAIN;
export const APP_ENV_PREFIX = ENV_PREFIX;

/** Production Cloud API base URL (`https://api.<domain>`). */
export const CLOUD_API_BASE_URL = `https://api.${DOMAIN}`;

/** Canonical domain-separation tag for QR pairing proof-of-possession signatures (matches cloud/src/brand.ts). */
export const PAIR_POP_DOMAIN = `${SLUG}-pair-pop-v1`;

/** IndexedDB database name for non-extractable device keys & isolated (accountId, hubId) state. */
export const MOBILE_IDB_NAME = `${SLUG}-mobile-v1`;

/** Mobile build string advertised in hublink Hello payload. */
export const MOBILE_BUILD_ID = `${SLUG}-mobile-pwa/1.0`;
