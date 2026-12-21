import { manifest } from '../manifest.gen.ts';
import { purposes } from '../../providers/hub/contract.ts';
import { declareHub, declareValues } from '../../../backend/plugin-api/plugin.ts';
import { ERROR_CODES } from '../protocol.ts';
import { settings, AI_PURPOSES } from '../shared/settings.ts';
export const declarations = declareHub(manifest, {
  settings,
  errorCodes: ERROR_CODES,
  catalog: [declareValues(purposes, AI_PURPOSES)],
  routes: [
    { method: 'GET', path: '/api/p/ai/status' },
    { method: 'POST', path: '/api/p/ai/complete/warm' },
    { method: 'POST', path: '/api/p/ai/events' },
    { method: 'GET', path: '/api/p/ai/dictation/habits' },
    { method: 'POST', path: '/api/p/ai/dictation/habits' },
    { method: 'DELETE', path: '/api/p/ai/dictation/habits', events: ['ai.habits_clear'] },
    { method: 'DELETE', path: '/api/p/ai/dictation/habits/:id', events: ['ai.habits_delete'] },
    { method: 'GET', path: '/api/p/ai/stats' },
    { method: 'GET', path: '/api/p/ai/usage' },
    { method: 'POST', path: '/api/p/ai/run' },
    { method: 'GET', path: '/api/p/ai/cache' },
    { method: 'DELETE', path: '/api/p/ai/cache', events: ['ai.cache_clear'] },
    { method: 'GET', path: '/api/p/ai/models' },
    { method: 'POST', path: '/api/p/ai/models/:id/install', events: ['ai.model_install'] },
    { method: 'DELETE', path: '/api/p/ai/models/:id/install', events: ['ai.model_cancel'] },
    { method: 'DELETE', path: '/api/p/ai/models/:id', events: ['ai.model_remove'] },
    { method: 'POST', path: '/api/p/ai/runtime/install', events: ['ai.runtime_install'] },
    { method: 'DELETE', path: '/api/p/ai/runtime/install', events: ['ai.runtime_cancel'] },
    { method: 'DELETE', path: '/api/p/ai/runtime', events: ['ai.runtime_remove'] },
    { method: 'GET', path: '/api/ui/p/ai/speech/ws', kind: 'ws', owner: 'ui' },
  ],
});
