import { manifest } from '../manifest.gen.ts';
import { purposes } from '../../providers/hub/contract.ts';
import { declareHub, declareValues } from '../../../backend/plugin-api/plugin.ts';
import { ERROR_CODES } from '../protocol.ts';
import { settings, CHAT_PURPOSES } from './settings.ts';
import { chatPage } from '../shared/wire.ts';
export const declarations = declareHub(manifest, {
  protocols: { chat: chatPage },
  settings,
  errorCodes: ERROR_CODES,
  catalog: [declareValues(purposes, CHAT_PURPOSES)],
  routes: [
    { method: 'GET', path: '/api/p/chat/hosts', operation: 'machines', subOp: 'hosts' },
    { method: 'GET', path: '/api/p/chat/states' },
    { method: 'GET', path: chatPage.path, kind: 'ws' },
    { method: 'GET', path: '/api/m/:id/p/chat/agents', guard: true },
    { method: 'POST', path: '/api/m/:id/p/chat/agents', guard: true, events: ['chat.agents'] },
    { method: 'GET', path: '/api/m/:id/p/chat/chats', guard: true },
    { method: 'POST', path: '/api/m/:id/p/chat/sessions', guard: true, events: ['chat.sessions'] },
    { method: 'POST', path: '/api/m/:id/p/chat/sessions/hide', guard: true, events: ['chat.sessions_hide'] },
    { method: 'POST', path: '/api/m/:id/p/chat/new', guard: true, events: ['chat.new'] },
    { method: 'POST', path: '/api/m/:id/p/chat/close', guard: true, events: ['chat.close'] },
    { method: 'DELETE', path: '/api/m/:id/p/chat/chat', guard: true, events: ['chat.delete'] },
    { method: 'POST', path: '/api/m/:id/p/chat/archive', guard: true, events: ['chat.archive'] },
    { method: 'POST', path: '/api/m/:id/p/chat/unarchive', guard: true, events: ['chat.unarchive'] },
    { method: 'POST', path: '/api/m/:id/p/chat/seen', guard: true, events: ['chat.seen'] },
    { method: 'POST', path: '/api/m/:id/p/chat/handoff', guard: true, events: ['chat.handoff'] },
    { method: 'POST', path: '/api/m/:id/p/chat/trust', guard: true, events: ['chat.trust'] },
    { method: 'POST', path: '/api/m/:id/p/chat/untrust', guard: true, events: ['chat.untrust'] },
    { method: 'GET', path: '/api/m/:id/p/chat/trusted', guard: true },
    { method: 'POST', path: '/api/m/:id/p/chat/trusted', guard: true, events: ['chat.trusted'] },
    { method: 'POST', path: '/api/m/:id/p/chat/host/stop', operation: 'machines', subOp: 'host', guard: true, events: ['chat.host_stop'] },
    {
      method: 'POST',
      path: '/api/m/:id/p/chat/host/restart',
      operation: 'machines',
      subOp: 'host',
      guard: true,
      events: ['chat.host_restart'],
    },
    { method: 'GET', path: '/api/m/:id/p/chat/models', guard: true },
    { method: 'POST', path: '/api/m/:id/p/chat/models', guard: true, events: ['chat.models'] },
    { method: 'POST', path: '/api/m/:id/p/chat/fork', guard: true, events: ['chat.fork'] },
    { method: 'POST', path: '/api/m/:id/p/chat/switch', guard: true, events: ['chat.switch'] },
    { method: 'POST', path: '/api/m/:id/p/chat/collab', operation: 'collab', subOp: 'collab', guard: true, events: ['chat.collab'] },
    { method: 'GET', path: '/api/m/:id/p/chat/export', guard: true },
    { method: 'GET', path: '/api/m/:id/p/chat/events', guard: true },
  ],
});
