import { manifest } from '../manifest.gen.ts';
import { declareHub } from '../../../backend/plugin-api/plugin.ts';

export const declarations = declareHub(manifest, {
  wsEvents: [{ type: 'webApps', direction: 'out', owner: 'ui' }],
  routes: [
    { method: 'GET', path: '/api/ui/web-apps' },
    { method: 'PUT', path: '/api/ui/web-apps', events: ['webapps.set'] },
  ],
});
