import { manifest } from '../manifest.gen.ts';
import { defineHubPlugin } from '../../../backend/plugin-api/plugin.ts';
import { besideSettings } from '../../../backend/plugin-api/store.ts';
import { declarations } from './declarations.ts';
import { routes } from './routes.ts';
import { WebApps } from './store.ts';

export const webappsPlugin = (catalog?: WebApps) =>
  defineHubPlugin(manifest, declarations, (ctx) => {
    const webApps = catalog ?? new WebApps(ctx.settings.path && besideSettings(ctx.settings.path, 'web-apps'));
    try {
      webApps.load();
    } catch (error) {
      // Keep the watcher alive so a repaired file can restore the catalog.
      ctx.logger('cannot load catalog: ' + String(error));
    }
    routes(ctx, webApps);
    const publish = (rev: number) => ctx.pages.broadcast({ t: 'webApps', rev }, (p) => p.client === 'desktop');
    ctx.dispose(webApps.onChange(publish));
    ctx.start((signal) => {
      // The shell may already be attached when this activation replaces its predecessor.
      publish(webApps.rev);
      return webApps.watch(signal);
    });
  });

export { MAX_WEB_APP_ICON_BYTES, WEB_APP_ICON_NAMES } from '../shared/contract.ts';
export { isWebAppIconDataUrl, MAX_WEB_APPS, MAX_WEB_PROFILES, WebApps } from './store.ts';
export { WEBAPPS_MAX_BODY } from './routes.ts';
export { isHubAddress, safeWebUrl } from './url.ts';
