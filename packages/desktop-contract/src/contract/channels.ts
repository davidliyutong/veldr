/** The desktop app's channels to its hub (desktop/src/frames.ts), present
 * as desktopChannels in every frame of the app's origin in the desktop
 * app, whose hub does not listen: what a WebSocket to the hub is in a
 * browser (host/transport.ts). */
export interface DesktopChannels {
  /** Asks for a channel to the hub at path (with its query) offering the
   * WebSocket subprotocols; returns its id. Its MessagePort arrives as a
   * message to this window from its own origin, {[CHANNEL_PORT]: id} with
   * the port; the bridge's frames on it are
   * backend/shared/proto/hublink/bridgewire.ts's. */
  open(path: string, protocols: string[]): string;
}

/** The member of the window message that carries a channel's port. */
export const CHANNEL_PORT = 'desktopChannelPort';

export const frameChannels = {
  /** frame → shell, any frame of the app's, remote hub's, or VS Code's origin: a channel to
   * the hub (id, path, WebSocket subprotocols; frames.ts). */
  openChannel: 'desktop:open-channel',
  /** shell → frame: the channel's id, with its MessagePort. */
  channelPort: 'desktop:channel-port',
} as const;
