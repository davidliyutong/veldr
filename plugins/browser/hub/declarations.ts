import { manifest } from '../manifest.gen.ts';
import { declareHub } from '../../../backend/plugin-api/plugin.ts';
import { ERROR_CODES } from '../protocol.ts';
import { settings } from './settings.ts';
export const declarations = declareHub(manifest, {
  settings,
  errorCodes: ERROR_CODES,
  forward: true,
  routes: [
    { method: 'GET', path: '/api/p/browser/forwards' },
    { method: 'POST', path: '/api/m/:id/p/browser/forwards', guard: true, events: ['browser.forward'] },
    { method: 'PUT', path: '/api/m/:id/p/browser/forwards/:port', guard: true, events: ['browser.forward_set'] },
    { method: 'DELETE', path: '/api/m/:id/p/browser/forwards/:port', guard: true, events: ['browser.forward_stop'] },
    { method: 'POST', path: '/api/m/:id/p/browser/forwards/:port/disable', guard: true, events: ['browser.forward_disable'] },
    { method: 'GET', path: '/api/m/:id/p/browser/connect', kind: 'ws', guard: true },
    { method: 'GET', path: '/api/m/:id/p/browser/listening', guard: true },
    { method: 'POST', path: '/api/m/:id/p/browser/listening/:port/stop', guard: true, events: ['browser.listener_stop'] },
  ],
});
