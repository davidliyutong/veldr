// Channels to the hub: the desktop app's shell opens each one
// (DesktopChannels) and hands the page its MessagePort, which PortSocket
// wraps with a WebSocket's interface. Requests need nothing of this: the
// shell answers its windows' fetches itself.
import { installPortSocket, type PortSocketClass } from '@workspace/desktop-contract/portSocket';

let PortSocket: PortSocketClass | undefined;

/** The ws(s) URL of path (with its query) on the page's own host. */
export function wsURL(path: string): string {
  return `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}${path}`;
}

/** Opens a channel to the hub at path (with its query). */
export function openChannel(path: string): WebSocket {
  PortSocket ??= installPortSocket(false);
  if (!PortSocket) throw new Error('no channel to the hub: the UI runs in the desktop app');
  return new PortSocket(wsURL(path));
}
