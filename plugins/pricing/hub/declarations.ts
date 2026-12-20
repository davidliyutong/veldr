import { manifest } from '../manifest.gen.ts';
import { declareHub } from '../../../backend/plugin-api/plugin.ts';
import { settings } from './settings.ts';

const PRICING_ERROR_CODES = [
  'offline',
  'pricing_invalid',
  'cancelled',
  'manifest_fetch_failed',
  'manifest_too_large',
  'manifest_redirect_refused',
  'manifest_url_refused',
  'bad_request',
] as const;

export const declarations = declareHub(manifest, {
  settings,
  errorCodes: PRICING_ERROR_CODES,
  routes: [
    { method: 'GET', path: '/api/p/pricing' },
    { method: 'POST', path: '/api/p/pricing/check', events: ['pricing.check'] },
  ],
});
