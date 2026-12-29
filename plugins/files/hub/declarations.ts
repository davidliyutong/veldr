import { manifest } from '../manifest.gen.ts';
import { declareHub, SAVE_PRECONDITIONS_CAPABILITY, SAVE_RECREATE_CAPABILITY } from '../../../backend/plugin-api/plugin.ts';
import { ERROR_CODES, WS_EVENTS } from '../protocol.ts';
import { settings } from '../shared/settings.ts';
export const declarations = declareHub(manifest, {
  capabilities: [SAVE_PRECONDITIONS_CAPABILITY, SAVE_RECREATE_CAPABILITY],
  settings,
  wsEvents: WS_EVENTS,
  errorCodes: ERROR_CODES,
  routes: [
    { method: 'POST', path: '/api/m/:id/p/files/stat', guard: true },
    { method: 'GET', path: '/api/m/:id/p/files/find', guard: true },
    { method: 'GET', path: '/api/m/:id/p/files/filter', guard: true },
    { method: 'POST', path: '/api/m/:id/p/files/usage', guard: true },
    { method: 'POST', path: '/api/m/:id/p/files/mkdir', guard: true, events: ['files.mkdir'] },
    { method: 'POST', path: '/api/m/:id/p/files/mkdirs', guard: true, events: ['files.mkdirs'] },
    { method: 'POST', path: '/api/m/:id/p/files/create', guard: true, events: ['files.create'] },
    { method: 'POST', path: '/api/m/:id/p/files/rename', guard: true, events: ['files.rename'] },
    { method: 'POST', path: '/api/m/:id/p/files/move', guard: true, events: ['files.move'] },
    { method: 'POST', path: '/api/m/:id/p/files/copy', guard: true, events: ['files.copy'] },
    { method: 'POST', path: '/api/m/:id/p/files/trash', guard: true, events: ['files.trash'] },
    { method: 'POST', path: '/api/m/:id/p/files/untrash', guard: true, events: ['files.untrash'] },
    { method: 'POST', path: '/api/m/:id/p/files/remove', guard: true, events: ['files.remove'] },
    { method: 'POST', path: '/api/m/:id/p/files/write', guard: true, events: ['files.write'] },
    { method: 'POST', path: '/api/m/:id/p/files/copy-from', guard: true, events: ['files.copy_from'] },
    { method: 'POST', path: '/api/m/:id/p/files/upload', guard: true, events: ['files.upload'] },
    { method: 'GET', path: '/api/m/:id/p/files/uploads/:uploadId', guard: true },
    { method: 'DELETE', path: '/api/m/:id/p/files/uploads/:uploadId', guard: true, events: ['files.upload_abort'] },
    { method: 'GET', path: '/api/m/:id/p/files/reveal', guard: true },
    { method: 'POST', path: '/api/m/:id/p/files/reveal', guard: true, events: ['files.reveal'] },
  ],
});
