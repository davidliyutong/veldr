// The Electron side of the app's updates (updates.ts).
import { app, dialog, net, shell } from 'electron';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { NAME } from '../../../backend/shared/lib/brand';
import { createOutboundFetch } from '../../../backend/shared/lib/outbound';
import { createUpdates, type Updates } from '../updates';
import { translateFor } from './prefs';
import { openExternal } from './protocol';
import type { MainState } from './state';

/** A fetch over Chromium's network, which uses the system's proxy, and one
 * that reports a redirect instead of following it: net.fetch refuses
 * redirect "manual", which the outbound policy follows hop by hop. */
export function electronFetch(url: string, init: RequestInit = {}): Promise<Response> {
  return new Promise((resolve, reject) => {
    const req = net.request({ url, method: init.method ?? 'GET', redirect: 'manual', credentials: 'omit' });
    new Headers(init.headers).forEach((value, name) => req.setHeader(name, value));
    const { signal } = init;
    const abort = () => {
      req.abort();
      reject(signal!.reason);
    };
    if (signal?.aborted) return abort();
    signal?.addEventListener('abort', abort, { once: true });
    req.on('redirect', (status, _method, location) => {
      resolve(new Response(null, { status, headers: { location } }));
      req.abort();
    });
    req.on('response', (res) => {
      const headers = new Headers();
      for (const [name, value] of Object.entries(res.headers)) for (const v of [value].flat()) headers.append(name, v);
      const empty = [204, 205, 304].includes(res.statusCode);
      const body = Readable.toWeb(res as unknown as Readable) as ReadableStream<Uint8Array>;
      resolve(new Response(empty ? null : body, { status: res.statusCode, headers }));
    });
    req.on('error', reject);
    req.end();
  });
}

/** The URL electron-builder.cjs gave a release's build. */
function releaseUrl(): string | undefined {
  if (!app.isPackaged) return undefined;
  const { releaseUrl } = JSON.parse(readFileSync(join(app.getAppPath(), 'package.json'), 'utf8')) as { releaseUrl?: string };
  return releaseUrl;
}

/** The app's updates; undefined for a build of no release. */
export function appUpdates(state: MainState): Updates | undefined {
  const release = releaseUrl();
  if (!release) return undefined;
  const window = () => (state.mainWindow && !state.mainWindow.isDestroyed() ? state.mainWindow : undefined);
  return createUpdates({
    version: app.getVersion(),
    release,
    platform: state.platform,
    arch: process.arch,
    appImage: process.env.APPIMAGE,
    dir: join(app.getPath('userData'), 'updates'),
    fetch: createOutboundFetch({ policy: { kind: 'artifact' }, transport: electronFetch }),
    text: (key, vars) => translateFor(state, key, { app: NAME, ...vars }),
    hubs: async () => (await state.remoteHubs?.listSnapshot(state.mainHubId))?.hubs.map((hub) => hub.name) ?? [],
    ask: async ({ message, detail, buttons, cancel }) => {
      if (state.quitting || state.reportingError) return cancel;
      const { response } = await dialog.showMessageBox({ title: NAME, message, detail, buttons, defaultId: 0, cancelId: cancel });
      return response;
    },
    progress: (done) => window()?.setProgressBar(done ?? -1),
    open: (path) => shell.openPath(path),
    show: (path) => shell.showItemInFolder(path),
    openPage: (url) => void openExternal(url),
    quit: () => app.quit(),
    failed: (error) =>
      state.diagnostics.record({
        channel: 'shell:updates',
        level: 'warn',
        code: 'update_failed',
        message: `update: ${error instanceof Error ? error.message : String(error)}`,
      }),
  });
}
