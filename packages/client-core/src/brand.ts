// Product names for the web UI. Mirrors backend/shared/lib/brand.ts
// (checked by its brand.test.ts); scripts/rename.sh updates both.

import { preferences } from './preferences.ts';

export const APP_NAME = 'veldr';
export const APP_SLUG = 'veldr';
/** The product's domain; reversed, it begins the desktop app's id. */
export const APP_DOMAIN = 'veldr.app';

export const PTY_HOLDER_BIN = `${APP_SLUG}-pty`;
export const storage = preferences(`${APP_SLUG}.`);
