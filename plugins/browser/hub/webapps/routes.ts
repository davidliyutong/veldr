// UI-side HTTP routes for Web Apps and Profile definitions:
//   - GET /api/web-apps?cleanup=explicit  (owner: 'ui', desktop client only; 404 for browsers)
//   - PUT /api/web-apps  (owner: 'ui', desktop client only; 404 for browsers,
//                         audited as webapps.set without logging URLs,
//                         broadcasts {t:'webApps', rev} to desktop windows)
import { createMiddleware } from '../../../../backend/shared/vendor/honoFactory.ts';
import { Fail } from '../../../../backend/kernel/fail.ts';
import { readBody, routeMeta, type Http } from '../../../../backend/kernel/http/app.ts';
import type { Ctx, Env } from '../../../../backend/kernel/http/env.ts';
import type { Pages } from '../../../../backend/kernel/pages.ts';
import type { WebApps } from './store.ts';

/** Route and /ws event ownership for Hub UI vs Backend split. */
export const WEBAPPS_ROUTE_OWNER = 'ui' as const;

/** The largest PUT /api/web-apps body: 64 apps, each with an icon image of
 * up to 32 KiB as base64, and the rest. */
export const WEBAPPS_MAX_BODY = 4 << 20;

export interface WebAppsRoutesDeps {
  webApps: WebApps;
  pages: Pages;
  /** Optional UI-side event channel (/api/ui/ws). */
  uiPages?: Pages;
}

const desktopOnly = createMiddleware<Env>(async (c, next) => {
  if (c.var.client !== 'desktop') throw new Fail('not_found', 404, 'web apps are available in the desktop app only');
  await next();
});

const json = (c: Ctx, v: object) => {
  c.header('Cache-Control', 'no-store');
  return c.json(v);
};

/** Registers GET/PUT /api/web-apps on http and broadcasts {t:'webApps', rev}
 * to connected desktop windows when definitions change. Returns a cleanup
 * function that stops the broadcast subscription. */
export function webAppsRoutes(http: Http, { webApps, pages, uiPages }: WebAppsRoutesDeps): () => void {
  const { app } = http;
  const meta = routeMeta({ owner: WEBAPPS_ROUTE_OWNER, operation: 'settings' });

  app.get('/api/web-apps', meta, desktopOnly, (c) => {
    const catalog = webApps.snapshot();
    // Older shells sweep unlisted partitions on every successful startup
    // sync, even for a valid empty catalog. Negotiate only after desktopOnly.
    if (c.req.query('cleanup') !== 'explicit') throw new Fail('web_apps_conflict', 409);
    return json(c, catalog);
  });

  app.put('/api/web-apps', meta, desktopOnly, http.mutating('webapps.set'), async (c) => {
    const bytes = await readBody(c.req.raw, WEBAPPS_MAX_BODY);
    let raw: unknown;
    try {
      raw = JSON.parse(Buffer.from(bytes).toString('utf8'));
    } catch (e) {
      throw new Fail('bad_request', 400, `invalid JSON: ${(e as Error).message}`);
    }
    const next = webApps.set(
      raw,
      {
        host: c.req.header('Host') ?? new URL(c.req.url).host,
        origins: [c.var.trustedOrigin, c.req.header('Origin')],
      },
      true,
    );
    // Audit counts only; never log URLs.
    c.var.audit.apps = next.apps.length;
    c.var.audit.profiles = next.profiles.length;
    return json(c, webApps.snapshot());
  });

  pages.declareOutbound('webApps', WEBAPPS_ROUTE_OWNER);
  uiPages?.declareOutbound('webApps', WEBAPPS_ROUTE_OWNER);
  const stop = webApps.onChange((rev) => {
    const msg = { t: 'webApps', rev };
    const desktopOnlyPage = (p: { client: string }) => p.client === 'desktop';
    pages.broadcast(msg, desktopOnlyPage);
    uiPages?.broadcast(msg, desktopOnlyPage);
  });
  return stop;
}
