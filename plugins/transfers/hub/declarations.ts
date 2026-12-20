import { manifest } from '../manifest.gen.ts';
import { declareHub } from '../../../backend/plugin-api/plugin.ts';
import { ERROR_CODES } from '../../files/protocol.ts';
import { WS_EVENTS } from '../protocol.ts';
export const declarations = declareHub(manifest, {
  audit: 'file',
  wsEvents: WS_EVENTS,
  errorCodes: ERROR_CODES,
  routes: [
    { method: 'GET', path: '/api/m/:id/file', guard: true },
    { method: 'GET', path: '/api/m/:id/list', guard: true },
    { method: 'POST', path: '/api/m/:id/upload', guard: true },
    { method: 'GET', path: '/api/m/:id/uploads/:uploadId', guard: true },
    { method: 'DELETE', path: '/api/m/:id/uploads/:uploadId', guard: true },
    { method: 'POST', path: '/api/m/:id/copy-from', guard: true },
    { method: 'GET', path: '/api/m/:id/download', machineParam: 'id' },
  ],
});
