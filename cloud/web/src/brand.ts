// Product brand constants for the Cloud Account & Admin Portal.
// Re-exported directly from backend/shared/lib/brand.ts so no product name
// or slug is ever hardcoded in cloud/web/.

import { DOMAIN, ENV_PREFIX, NAME, SLUG } from '../../../backend/shared/lib/brand.ts';

export const APP_NAME = NAME;
export const APP_SLUG = SLUG;
export const APP_DOMAIN = DOMAIN;
export const APP_ENV_PREFIX = ENV_PREFIX;

const storagePrefix = `${APP_SLUG}.cloud.`;

/** Per-browser preference storage (theme, language), namespaced by the product slug. */
export const storage = {
  get(key: string): string | null {
    try {
      return localStorage.getItem(storagePrefix + key);
    } catch {
      return null;
    }
  },
  set(key: string, value: string): void {
    try {
      localStorage.setItem(storagePrefix + key, value);
    } catch {
      /* storage unavailable */
    }
  },
  remove(key: string): void {
    try {
      localStorage.removeItem(storagePrefix + key);
    } catch {
      /* storage unavailable */
    }
  },
};
