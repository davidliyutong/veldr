import { manifest } from '../manifest.gen.ts';
import { declareHub } from '../../../backend/plugin-api/plugin.ts';
import { defineModule } from '../../../backend/plugin-api/settings.ts';
import { PURPOSES_SECTION } from '../shared/purpose.ts';
import { ERROR_CODES } from '../protocol.ts';
const settings = defineModule({ sections: [PURPOSES_SECTION], settings: {} });
export const declarations = declareHub(manifest, {
  settings,
  errorCodes: ERROR_CODES,
  routes: [
    { method: 'GET', path: '/api/p/providers' },
    { method: 'POST', path: '/api/p/providers', events: ['providers.create'] },
    { method: 'PATCH', path: '/api/p/providers/:pid', events: ['providers.update'] },
    { method: 'DELETE', path: '/api/p/providers/:pid', events: ['providers.delete'] },
    { method: 'PUT', path: '/api/p/providers/:pid/key', events: ['providers.key_set'] },
    { method: 'DELETE', path: '/api/p/providers/:pid/key', events: ['providers.key_delete'] },
    { method: 'GET', path: '/api/p/providers/:pid/models' },
    { method: 'POST', path: '/api/p/providers/:pid/models', events: ['providers.models_refresh'] },
    { method: 'POST', path: '/api/p/providers/:pid/test', events: ['providers.test'] },
  ],
});
