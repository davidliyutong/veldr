import { manifest } from '../manifest.gen.ts';
import { declareHub } from '../../../backend/plugin-api/plugin.ts';
import { ERROR_CODES } from '../protocol.ts';
export const declarations = declareHub(manifest, {
  errorCodes: ERROR_CODES,
  routes: [
    { method: 'GET', path: '/api/m/:id/p/agents/resolve', guard: true },
    { method: 'GET', path: '/api/m/:id/p/agents/candidates', guard: true },
    { method: 'POST', path: '/api/m/:id/p/agents/choose', guard: true, events: ['agents.choose'] },
    { method: 'GET', path: '/api/m/:id/p/agents/tail', guard: true },
  ],
});
