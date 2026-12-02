// The hub's remote publishing over HTTP (backend-owned; docs/reference.md,
// docs/features/46-remote-mode.md):
//
//   GET /api/remote    RemoteStatus: SSH, the WSS endpoint, pairing (admin)
//
// Its settings are the `remote.*` ones (/api/backend/settings, admin only);
// a change is pushed on /ws as {t: 'access', kind: 'remote'}.
import { atLeast } from '../access/types.ts';
import { Fail, forbidden } from '../fail.ts';
import type { Http } from '../http/app.ts';
import type { RemoteStatus } from './remote-types.ts';

export interface RemoteRoutesDeps {
  /** The publisher's status; a hub that publishes nothing has none. */
  status?: () => RemoteStatus;
}

/** Registers /api/remote on http. */
export function remoteRoutes(http: Http, deps: RemoteRoutesDeps): void {
  http.app.get('/api/remote', (c) => {
    if (!atLeast(c.var.hubLevel, 'admin')) throw forbidden();
    if (!deps.status) throw new Fail('not_found', 404, 'this hub publishes no remote endpoints');
    return c.json(deps.status());
  });
}
