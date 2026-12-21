// Product brand constants for the Cloud Account & Admin Portal.
// Re-exported directly from backend/shared/lib/brand.ts so no product name
// or slug is ever hardcoded in cloud/web/.

import { preferences } from '@workspace/client-core/preferences';
import { DOMAIN, ENV_PREFIX, NAME, SLUG } from '../../../backend/shared/lib/brand.ts';

export const APP_NAME = NAME;
export const APP_SLUG = SLUG;
export const APP_DOMAIN = DOMAIN;
export const APP_ENV_PREFIX = ENV_PREFIX;

export const storage = preferences(`${APP_SLUG}.cloud.`);
