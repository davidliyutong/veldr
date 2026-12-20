import { manifest } from '../manifest.gen.ts';
import { declareHub, VAULT_PROOF_CAPABILITY } from '../../../backend/plugin-api/plugin.ts';
import { ERROR_CODES } from '../protocol.ts';
import { settings } from './settings.ts';
export const declarations = declareHub(manifest, {
  capabilities: [VAULT_PROOF_CAPABILITY],
  settings,
  errorCodes: ERROR_CODES,
  agentOps: ['vault'],
  routes: [
    { method: 'GET', path: '/api/p/vault' },
    { method: 'PUT', path: '/api/p/vault/vars/:name', events: ['vault.set'] },
    { method: 'DELETE', path: '/api/p/vault/vars/:name', events: ['vault.delete'] },
    { method: 'POST', path: '/api/p/vault/vars/delete', events: ['vault.delete'] },
    { method: 'POST', path: '/api/p/vault/groups', events: ['vault.group_add'] },
    { method: 'PUT', path: '/api/p/vault/groups/:id', events: ['vault.group_set'] },
    { method: 'DELETE', path: '/api/p/vault/groups/:id', events: ['vault.group_delete'] },
    { method: 'POST', path: '/api/p/vault/groups/assign', events: ['vault.group_assign'] },
    { method: 'POST', path: '/api/p/vault/presets', events: ['vault.preset_add'] },
    { method: 'PUT', path: '/api/p/vault/presets/:id', events: ['vault.preset_set'] },
    { method: 'DELETE', path: '/api/p/vault/presets/:id', events: ['vault.preset_delete'] },
    { method: 'PUT', path: '/api/p/vault/workspaces/:machine/:workspace', events: ['vault.workspace_link'] },
    { method: 'POST', path: '/api/p/vault/vars/:name/reveal', events: ['vault.reveal'] },
    { method: 'POST', path: '/api/p/vault/unlock', events: ['vault.unlock'] },
    { method: 'POST', path: '/api/p/vault/passphrase', events: ['vault.passphrase'] },
    { method: 'POST', path: '/api/p/vault/lock', events: ['vault.lock'] },
    { method: 'POST', path: '/api/p/vault/proof', events: ['vault.proof'] },
    { method: 'GET', path: '/api/p/vault/proof/:nonce' },
    { method: 'POST', path: '/api/p/vault/authenticators', events: ['vault.authenticator_add'] },
    { method: 'DELETE', path: '/api/p/vault/authenticators/:id', events: ['vault.authenticator_delete'] },
    { method: 'GET', path: '/api/p/vault/log' },
    { method: 'POST', path: '/api/p/vault/export', events: ['vault.export'] },
    { method: 'POST', path: '/api/p/vault/import/preview', events: ['vault.import_preview'] },
    { method: 'POST', path: '/api/p/vault/import', events: ['vault.import'] },
  ],
});
