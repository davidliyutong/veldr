import { manifest } from '../manifest.gen.ts';
import { declareHub } from '../../../backend/plugin-api/plugin.ts';
import { ERROR_CODES } from '../protocol.ts';
import { settings } from './settings.ts';
import { term } from '../shared/messages.ts';
export const declarations = declareHub(manifest, {
  protocols: { term },
  capabilities: ['terminal.snapshot'],
  audit: 'term',
  settings,
  errorCodes: ERROR_CODES,
  agentOps: ['term.open'],
  routes: [
    { method: 'GET', path: '/api/m/:id/p/terminals/history', guard: true },
    { method: 'GET', path: '/api/m/:id/p/terminals/history/read', guard: true },
    { method: 'DELETE', path: '/api/m/:id/p/terminals/history', guard: true, events: ['history.clear'] },
    { method: 'POST', path: '/api/m/:id/p/terminals/history/adopt', guard: true, events: ['history.adopt'] },

    { method: 'GET', path: term.path, kind: 'ws' },
    { method: 'GET', path: '/api/m/:id/hc', operation: 'machines', guard: true },
    { method: 'POST', path: '/api/m/:id/hc/:action', operation: 'machines', guard: true },
    { method: 'GET', path: '/api/m/:id/privacy', operation: 'machines', guard: true },
  ],
});
