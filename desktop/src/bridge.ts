// The channels between the shell and its app windows; every desktopShell
// channel is derived from web/src/host/contract.ts (HOST_ENDPOINTS). The last
// two are every app frame's hub channel shim (frames.ts).
import { HOST_ENDPOINTS } from '../../web/src/host/contract';

export const channels = {
  /** shell → page: the command of a menu item chosen. */
  command: HOST_ENDPOINTS['menu.command'].channel,
  /** shell → page: folders opened with the app (OpenedFolders). */
  openFolders: HOST_ENDPOINTS['folderQueue.open'].channel,
  /** page → shell: whether the page takes opened folders. */
  foldersWanted: HOST_ENDPOINTS['folderQueue.wanted'].channel,
  /** page → shell: the commands that cannot run now, whose menu items are
   * disabled. */
  menuState: HOST_ENDPOINTS['menu.setDisabled'].channel,
  /** page → shell (macOS): open System Settings at Full Disk Access. */
  openFullDiskAccess: HOST_ENDPOINTS['fullDiskAccess.open'].channel,
  /** page → shell (macOS): show the local terminal core's executable in
   * Finder. */
  revealTerminalCore: HOST_ENDPOINTS['fullDiskAccess.revealTerminalCore'].channel,
  /** page → shell (macOS): quit and open the app again. */
  relaunch: HOST_ENDPOINTS['fullDiskAccess.relaunch'].channel,
  /** page → shell (macOS): one tick of the trackpad's haptic feedback, a
   * step of a swipe through the sidebar's tools or the tabs (haptics.ts). */
  haptic: HOST_ENDPOINTS['haptics.tick'].channel,
  /** page → shell: how many panes have unsaved changes (an integer). */
  unsaved: HOST_ENDPOINTS['closeConfirm.setUnsaved'].channel,
  /** shell → page: the main window is closing while panes have unsaved
   * changes; the page asks the user. */
  closeRequest: HOST_ENDPOINTS['closeConfirm.request'].channel,
  /** page → shell: the answer (closeGuard.ts CloseAnswer). */
  closeAnswer: HOST_ENDPOINTS['closeConfirm.answer'].channel,
  /** page → shell, answered: which system prompt proves the user is there
   * ('touchid', 'hello' or null). */
  verifyAvailable: HOST_ENDPOINTS['vault.available'].channel,
  /** page → shell, answered: a nonce (a string) to prove; the proof's MAC
   * or null. */
  verifyProve: HOST_ENDPOINTS['vault.prove'].channel,
  /** page → shell, answered: whether this install can keep a key that
   * unlocks the vault (a boolean). */
  verifyCanUnlock: HOST_ENDPOINTS['vault.canUnlock'].channel,
  /** page → shell, answered: a session nonce (a string) of a locked vault;
   * {id, relay} of this install's unlock entry, 'none' when this install
   * has none, or null. */
  verifyUnlock: HOST_ENDPOINTS['vault.unlock'].channel,
  /** page → shell, answered: a register nonce (a string); {mac, relay}
   * with this install's new unlock key, or null. */
  verifyEnroll: HOST_ENDPOINTS['vault.enroll'].channel,
  /** page → shell, answered: what the app's processes use now
   * (ProcessUsage[] of web/src/host/contract.ts), for the settings' Performance page. */
  metrics: HOST_ENDPOINTS['metrics.sample'].channel,
  /** shell → page: the address a page in a browser pane's webview opened in
   * a window of its own (a URL string); the page shows it in a new tab. */
  browserOpen: HOST_ENDPOINTS['browser.open'].channel,
  /** shell → page: Cmd or Alt let go in a browser pane's webview ('Meta' or
   * 'Alt'), whose keys the page does not get: the release a swipe waits for
   * (web/src/swipe.ts). */
  browserKeyUp: HOST_ENDPOINTS['browser.keyUp'].channel,
  /** shell → page (macOS): whether the main window is in native full screen,
   * where macOS hides the traffic lights from the window chrome. */
  fullScreen: HOST_ENDPOINTS['titlebar.fullScreen'].channel,
  /** page → shell (macOS): asks the shell to send the current full-screen state. */
  fullScreenQuery: HOST_ENDPOINTS['titlebar.fullScreenQuery'].channel,
  /** page → shell, answered: whether native OS notifications are supported. */
  notifySupported: HOST_ENDPOINTS['notifications.supported'].channel,
  /** page → shell, answered: shows a native OS notification; returns boolean. */
  notifyShow: HOST_ENDPOINTS['notifications.show'].channel,
  /** page → shell: closes an active native notification by tag. */
  notifyClose: HOST_ENDPOINTS['notifications.close'].channel,
  /** page → shell: sets the OS app/dock badge count (non-negative integer, 0 clears). */
  notifyBadge: HOST_ENDPOINTS['notifications.setBadgeCount'].channel,
  /** shell → page: target of a clicked native notification (NotificationTarget). */
  notifyClick: HOST_ENDPOINTS['notifications.click'].channel,
  /** page → shell: whether the page takes notification click events. */
  notifyClickWanted: HOST_ENDPOINTS['notifications.clickWanted'].channel,
  /** page → shell, answered: open (or focus) a standalone detached tab window. */
  windowOpenTab: HOST_ENDPOINTS['windows.openTab'].channel,
  /** detached page → shell: bring the main window forward (dock back). */
  windowFocusMain: HOST_ENDPOINTS['windows.focusMain'].channel,
  /** detached page → shell, answered: whether a screen point lies over the main window. */
  windowIsOverMain: HOST_ENDPOINTS['windows.isOverMain'].channel,
  /** frame → shell, any frame of the app's origin: a channel to the hub
   * (id, path, WebSocket subprotocols; frames.ts). */
  openChannel: 'desktop:open-channel',
  /** shell → frame: the channel's id, with its MessagePort. */
  channelPort: 'desktop:channel-port',
} as const;
