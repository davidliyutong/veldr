import { manifest } from '../manifest.gen.ts';
import { declareHub } from '../../../backend/plugin-api/plugin.ts';
import { ERROR_CODES } from '../protocol.ts';
import { settings } from './settings.ts';
export const declarations = declareHub(manifest, {
  settings,
  errorCodes: ERROR_CODES,
  routes: [
    { method: 'GET', path: '/api/m/:id/p/history', guard: true },
    { method: 'GET', path: '/api/m/:id/p/history/read', guard: true },
    { method: 'DELETE', path: '/api/m/:id/p/history', guard: true, events: ['history.clear'] },
    { method: 'POST', path: '/api/m/:id/p/history/adopt', guard: true, events: ['history.adopt'] },
  ],
});
