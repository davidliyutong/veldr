// Session permissions, remote hub protocol routing, web-contents navigation guards,
// and renderer MessagePort channel dispatch for the desktop main process.
import { app, ipcMain, MessageChannelMain, session, shell, systemPreferences, type Session } from 'electron';
import { batchedElectronPort, electronPort, isPort, refuseChannel, type ElectronPort } from '../../../backend/shared/proto/hublink/bridge';
import { channels } from '../bridge';
import { channelHead, isChannelId } from '../hub';
import { parseRemoteHubOrigin, remoteHubOrigin, remoteHubPartition } from '../origin';
import type { Platform } from '../platform';
import { allowPermission, APP_PARTITION, appWindowPreferences, isExternal, isInternal } from '../policy';
import { serveRemoteHub, windowChannelHead } from '../protocol';
import { RemoteWindowRouter } from '../remoteRouter';
import { DEFAULT_LOCAL_HUB_ID } from '../vscodeHost';
import { appContextMenu } from './contextMenu';
import { channelSender, type MainState } from './state';

export function openExternal(url: string): void {
  if (isExternal(url)) void shell.openExternal(url).catch(console.error);
}

export function installWindowPermissions(ses: Session, winOrigin: string, platform: Platform): void {
  ses.setPermissionRequestHandler((contents, permission, callback, details) => {
    const ok = allowPermission(permission, details.requestingUrl, contents.getURL(), winOrigin, details);
    if (!ok) {
      callback(false);
      return;
    }
    if (permission === 'media' && platform === 'darwin') {
      void systemPreferences
        .askForMediaAccess('microphone')
        .then((granted) => callback(granted))
        .catch(() => callback(false));
      return;
    }
    callback(true);
  });
  ses.setPermissionCheckHandler((contents, permission, requestingOrigin, details) => {
    return allowPermission(permission, details.requestingUrl || requestingOrigin, contents?.getURL() || '', winOrigin, details);
  });
}

export function ensureRemoteHubRouter(state: MainState, hubId: string): RemoteWindowRouter | undefined {
  if (!state.hub || !state.assets || !state.remoteHubs?.store.connectionRecord(hubId)) return undefined;
  let router = state.remoteRouters.get(hubId);
  if (!router) {
    router = new RemoteWindowRouter({
      hubId,
      localHub: state.hub,
      remote: state.remoteHubs,
      portOf: (end) => (isPort(end) ? end : batchedElectronPort(end as ElectronPort)),
    });
    state.remoteRouters.set(hubId, router);
  }
  const part = remoteHubPartition(hubId);
  const ses = session.fromPartition(part);
  if (!state.configuredHubSessions.has(ses)) {
    state.configuredHubSessions.add(ses);
    const hubOrigin = remoteHubOrigin(hubId);
    state.sessionOrigins.set(ses, { origin: hubOrigin, partition: part });
    serveRemoteHub(ses, router, hubOrigin, { assets: state.assets });
    installWindowPermissions(ses, hubOrigin, state.platform);
    ses.on('will-download', (_ev, item) => state.downloads?.track(hubId, hubOrigin, item));
  }
  return router;
}

/** Installs navigation, redirect, and window.open guards on every app window
 * (program windows, standalone windows); native browser WebContentsViews and
 * isolated VS Code WebContentsViews install their own stricter handlers. */
export function installWebContentsGuard(state: MainState): void {
  app.on('web-contents-created', (_event, contents) => {
    if (state.adapters.isManagedGuestSession(contents.session)) return;
    // The app's own windows keep Electron's user agent (the fallback is the browser views').
    contents.setUserAgent(state.electronUserAgent);
    const info = state.sessionOrigins.get(contents.session) ?? { origin: state.origin, partition: APP_PARTITION };
    // Where the page drew no menu of its own (a text field, selected text,
    // an image), the shell's editing menu (main/contextMenu.ts).
    contents.on('context-menu', (_ev, params) => appContextMenu(state, contents, params));
    contents.on('will-navigate', (event, url) => {
      if (!isInternal(url, info.origin)) {
        event.preventDefault();
        openExternal(url);
      }
    });
    contents.on('will-redirect', (event, url, _inPlace, isMainFrame) => {
      if (isMainFrame && !isInternal(url, info.origin)) event.preventDefault();
    });
    contents.on('did-create-window', (win, { url, frameName }) => {
      if (url === 'about:blank') {
        state.auxiliary.finish(frameName, contents, state.mainHubId, win);
      } else if (isInternal(url, info.origin)) state.programs.set(win.webContents, info.origin);
      else win.destroy();
    });
    contents.setWindowOpenHandler(({ url, frameName }) => {
      if (url === 'about:blank') {
        const options = state.mainWindow?.webContents === contents && state.auxiliary.begin(frameName, contents, state.mainHubId);
        return options ? { action: 'allow', outlivesOpener: false, overrideBrowserWindowOptions: options } : { action: 'deny' };
      }
      // The app's other windows (program windows, standalone windows): its
      // session, and the channels to the hub in each frame.
      if (isInternal(url, info.origin)) {
        if (contents !== state.mainWindow?.webContents && !state.programs.has(contents)) return { action: 'deny' };
        const remote = parseRemoteHubOrigin(info.origin);
        if (remote && !state.remoteHubs?.store.connectionRecord(remote.hubId)) return { action: 'deny' };
        return {
          action: 'allow',
          overrideBrowserWindowOptions: { webPreferences: appWindowPreferences(state.framePreloadPath, info.partition) },
        };
      }
      openExternal(url);
      return { action: 'deny' };
    });
  });
}

/** Registers the MessagePort channel bridge (`channels.openChannel`) for local,
 * remote hub, and isolated VS Code frames. */
export function registerOpenChannelIpc(state: MainState): void {
  ipcMain.on(channels.openChannel, (event, id: unknown, path: unknown, protocols: unknown) => {
    const frame = event.senderFrame;
    if (!frame || !isChannelId(id)) return;
    const sender = channelSender(state, event.sender, frame);
    if (!sender) return;
    const code = sender === 'vscode';
    const { port1, port2 } = new MessageChannelMain();
    const appHead = !code && channelHead(frame.origin, path, protocols);
    if (appHead && state.hub) {
      void state.hub.connect(appHead, batchedElectronPort(port1));
    } else {
      const remoteParsed = !code && parseRemoteHubOrigin(frame.origin);
      if (remoteParsed) {
        const remoteOrigin = remoteHubOrigin(remoteParsed.hubId);
        const remoteHead = windowChannelHead(frame.origin, remoteOrigin, path, protocols);
        // The window already owns its session. An IPC message cannot create
        // a partition, and a stale catalog need not retire a live router.
        const router = state.remoteRouters.get(remoteParsed.hubId);
        if (remoteHead && router) void router.connectChannel(remoteHead, batchedElectronPort(port1));
        else refuseChannel(electronPort(port1), 'refused');
      } else {
        const codeResolved = code && state.vscodeHost?.resolveChannelHead(frame.origin, path, protocols);
        if (codeResolved && codeResolved.hubId === DEFAULT_LOCAL_HUB_ID && state.hub) {
          void state.hub.connect(codeResolved.head, batchedElectronPort(port1));
        } else if (codeResolved) {
          const router = state.remoteRouters.get(codeResolved.hubId);
          if (router) void router.dispatchBackendChannel(codeResolved.head, batchedElectronPort(port1));
          else refuseChannel(electronPort(port1), 'refused');
        } else {
          refuseChannel(electronPort(port1), 'refused');
        }
      }
    }
    frame.postMessage(channels.channelPort, id, [port2]);
  });
}
