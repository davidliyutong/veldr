import { createMiddleware } from '../../../backend/shared/vendor/honoFactory.ts';
import { Fail } from '../../../backend/plugin-api/errors.ts';
import { readBody } from '../../../backend/plugin-api/http.ts';
import type { Ctx, Env } from '../../../backend/plugin-api/http.ts';
import type { PluginContext } from '../../../backend/plugin-api/plugin.ts';
import type { manifest } from '../manifest.gen.ts';
import type { WebApps } from './store.ts';

/** The largest PUT /api/ui/web-apps body: 64 apps, each with an icon image of
 * up to 32 KiB as base64, and the rest. */
export const WEBAPPS_MAX_BODY = 4 << 20;

const desktopOnly = createMiddleware<Env>(async (c, next) => {
  if (c.var.client !== 'desktop') throw new Fail('not_found', 404, 'web apps are available in the desktop app only');
  await next();
});

const json = (c: Ctx, v: object) => {
  c.header('Cache-Control', 'no-store');
  return c.json(v);
};

export function routes(ctx: PluginContext<typeof manifest>, webApps: WebApps) {
  const app = ctx.http.group('/api/ui');
  app.get('/web-apps', desktopOnly, (c) => {
    const catalog = webApps.snapshot();
    // Older shells sweep unlisted partitions on every successful startup
    // sync, even for a valid empty catalog. Negotiate only after desktopOnly.
    if (c.req.query('cleanup') !== 'explicit') throw new Fail('web_apps_conflict', 409);
    return json(c, catalog);
  });

  app.put('/web-apps', desktopOnly, async (c) => {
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
}
