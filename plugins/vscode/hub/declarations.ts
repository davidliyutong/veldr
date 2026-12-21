import { manifest } from '../manifest.gen.ts';
import { declareHub } from '../../../backend/plugin-api/plugin.ts';
import { ERROR_CODES, WS_EVENTS } from '../protocol.ts';
import { settings } from './settings.ts';
export const declarations = declareHub(manifest, {
  settings,
  wsEvents: WS_EVENTS,
  errorCodes: ERROR_CODES,
  agentOps: ['bridge'],
  routes: [
    { method: 'POST', path: '/api/m/:id/code/stop', guard: true, events: ['code_server.stop'] },
    { method: 'GET', path: '/api/m/:id/code/status', workbench: 'status', guard: true },
    { method: 'POST', path: '/api/m/:id/code/start', workbench: 'start', guard: true },
    { method: 'POST', path: '/api/m/:id/bridge', guard: true, events: ['bridge.command'] },
    { method: 'ALL', path: '/m/:id/code', kind: 'proxy', workbench: 'proxy', machineParam: 'id' },
    { method: 'ALL', path: '/m/:id/code/*', kind: 'proxy', workbench: 'proxy', machineParam: 'id' },
  ],
});
