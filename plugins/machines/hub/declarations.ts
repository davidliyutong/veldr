import { manifest } from '../manifest.gen.ts';
import { declareHub } from '../../../backend/plugin-api/plugin.ts';
import { ERROR_CODES, WS_EVENTS } from '../protocol.ts';
export const declarations = declareHub(manifest, {
  audit: 'machine',
  wsEvents: WS_EVENTS,
  errorCodes: ERROR_CODES,
  routes: [
    { method: 'GET', path: '/api/machines', operation: 'hub' },
    { method: 'GET', path: '/api/perf', operation: 'monitor' },
    { method: 'GET', path: '/api/ssh/hosts' },
    { method: 'POST', path: '/api/machines', events: ['machine.add'] },
    { method: 'GET', path: '/api/machines/known-hosts' },
    { method: 'DELETE', path: '/api/machines/known-hosts/:id', events: ['machine.known_host_remove'] },
    { method: 'PUT', path: '/api/machines/order', events: ['machine.order'] },
    { method: 'POST', path: '/api/machines/resume' },
    { method: 'DELETE', path: '/api/m/:id', guard: true, retiresMachine: true, events: ['machine.remove'] },
    { method: 'PUT', path: '/api/m/:id/label', guard: true, events: ['machine.rename'] },
    { method: 'PUT', path: '/api/m/:id/target', guard: true, retiresMachine: true, events: ['machine.replace'] },
    { method: 'PUT', path: '/api/m/:id/enabled', guard: true, events: ['machine.enable'] },
    { method: 'GET', path: '/api/m/:id/auth/secret', guard: true },
    { method: 'DELETE', path: '/api/m/:id/auth/secret', guard: true, events: ['machine.ssh.forget'] },
    { method: 'POST', path: '/api/m/:id/auth/login', guard: true, events: ['machine.ssh.login'] },
    { method: 'DELETE', path: '/api/m/:id/auth/login', guard: true },
    { method: 'GET', path: '/api/m/:id/auth', kind: 'ws', guard: true },
  ],
});
