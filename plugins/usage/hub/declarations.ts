import { manifest } from '../manifest.gen.ts';
import { declareHub } from '../../../backend/plugin-api/plugin.ts';
import { ERROR_CODES } from '../protocol.ts';
import { settings } from './settings.ts';
export const declarations = declareHub(manifest, {
  settings,
  errorCodes: ERROR_CODES,
  routes: [
    { method: 'GET', path: '/api/p/usage' },
    { method: 'GET', path: '/api/p/usage/cost' },
    { method: 'POST', path: '/api/p/usage/refresh', events: ['usage.refresh'] },
    { method: 'POST', path: '/api/m/:id/p/usage/agy-read', guard: true, events: ['usage.agy_read'] },
    { method: 'GET', path: '/api/m/:id/p/usage/deepseek-key', guard: true },
    { method: 'PUT', path: '/api/m/:id/p/usage/deepseek-key', guard: true, events: ['usage.deepseek_key'] },
    { method: 'GET', path: '/api/m/:id/p/usage/session', guard: true },
  ],
});
