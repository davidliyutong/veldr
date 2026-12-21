import { manifest } from '../manifest.gen.ts';
import { declareHub } from '../../../backend/plugin-api/plugin.ts';
import { ERROR_CODES, WS_EVENTS } from '../protocol.ts';
import { settings } from './settings.ts';
import { gui } from '../shared/wire.ts';
export const declarations = declareHub(manifest, {
  protocols: { gui },
  settings,
  wsEvents: WS_EVENTS,
  errorCodes: ERROR_CODES,
  routes: [
    { method: 'GET', path: gui.path, kind: 'ws', guard: true },
    { method: 'POST', path: '/m/:id/gui/:win/close', guard: true },
    { method: 'POST', path: '/api/m/:id/gui/override', guard: true, events: ['gui.override'] },
    { method: 'POST', path: '/api/m/:id/gui/restart', guard: true, events: ['gui.restart'] },
    { method: 'POST', path: '/api/m/:id/gui/enable', guard: true },
    { method: 'GET', path: '/api/gui' },
  ],
});
