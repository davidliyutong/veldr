import { manifest } from '../manifest.gen.ts';
import { declareHub } from '../../../backend/plugin-api/plugin.ts';
import { ERROR_CODES } from '../protocol.ts';
import { settings } from './settings.ts';
export const declarations = declareHub(manifest, {
  settings,
  errorCodes: ERROR_CODES,
  routes: [
    { method: 'GET', path: '/api/p/deps/status' },
    { method: 'POST', path: '/api/p/deps/check', events: ['deps.check'] },
    { method: 'POST', path: '/api/p/deps/sdk/check' },
    {
      method: 'POST',
      path: '/api/p/deps/sdk/update',
      events: ['deps.override'],
    },
    { method: 'PUT', path: '/api/p/deps/override', events: ['deps.override'] },
    { method: 'DELETE', path: '/api/p/deps/override/:id', events: ['deps.rollback'] },
    { method: 'GET', path: '/api/p/deps/doctor' },
  ],
});
