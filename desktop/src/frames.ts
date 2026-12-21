// What each frame of the app's origin and each isolated-origin VS Code view
// gets (the main window's preload and the other windows'/views' framePreload.ts):
// the channels to the hub (desktopChannels), which stand in for WebSockets
// since the hub does not listen, and in isolated VS Code views a WebSocket that
// opens one for the page's own host (packages/desktop-contract/src/portSocket.ts).
// A frame of another origin gets nothing.
// Each channel's MessagePort comes from the main process, which checks the
// frame's origin (and bound machine for isolated code views) and hands the
// other end to the hub; the preload passes it on to the page as a window
// message of the page's own origin.
import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import { installPortSocket } from '@workspace/desktop-contract/portSocket';
import { CHANNEL_PORT, frameChannels as channels, type DesktopChannels } from '@workspace/desktop-contract/contract/channels';
import { APP_ORIGIN, isCodeOrigin, isRemoteHubOrigin } from './origin';

/** A channel's id: random, so that the page's other scripts cannot take
 * another's port. */
const channelId = () => crypto.randomUUID().replaceAll('-', '');

export const desktopChannels: DesktopChannels = {
  open(path, protocols) {
    const id = channelId();
    const list = Array.isArray(protocols) ? protocols.slice(0, 16).map(String) : [];
    ipcRenderer.send(channels.openChannel, id, String(path), list);
    return id;
  },
};

/** Sets up a frame at where; false (and nothing) for another origin.
 * where.origin is the document's origin (self.origin), not its URL's: a
 * sandboxed document at a URL of the app's is of an opaque origin. */
export function setUpFrame(where: { origin: string; pathname: string }): boolean {
  const isApp = where.origin === APP_ORIGIN || isRemoteHubOrigin(where.origin);
  const isCode = isCodeOrigin(where.origin);
  if (!isApp && !isCode) return false;
  contextBridge.exposeInMainWorld('desktopChannels', desktopChannels);
  ipcRenderer.on(channels.channelPort, (event: IpcRendererEvent, id: unknown) => {
    const port = (event as { ports?: MessagePort[] }).ports?.[0];
    if (typeof id === 'string' && port) window.postMessage({ [CHANNEL_PORT]: id }, where.origin, [port]);
  });
  if (isCode) contextBridge.executeInMainWorld({ func: installPortSocket, args: [true] });
  return true;
}
