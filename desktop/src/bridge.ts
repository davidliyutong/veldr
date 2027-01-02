// The channels between the shell and its app windows; every desktopShell
// channel is derived from packages/desktop-contract/src/contract.ts (HOST_ENDPOINTS). The last
// two are every app frame's hub channel shim (frames.ts).
import { frameChannels } from '@workspace/desktop-contract/contract/channels';
import { HOST_ENDPOINTS } from '@workspace/desktop-contract';

export const channels = {
  pluginProcesses: HOST_ENDPOINTS['extensions.processes'].channel,
  openExtension: HOST_ENDPOINTS['extensions.open'].channel,
  extensionPort: HOST_ENDPOINTS['extensions.port'].channel,
  /** shell → page: the command of a menu item chosen. */
  command: HOST_ENDPOINTS['menu.command'].channel,
  /** shell → page: folders opened with the app (OpenedFolders). */
  openFolders: HOST_ENDPOINTS['folderQueue.open'].channel,
  /** page → shell: whether the page takes opened folders. */
  foldersWanted: HOST_ENDPOINTS['folderQueue.wanted'].channel,
  /** page → shell: the commands that cannot run now, whose menu items are
   * disabled. */
  menuState: HOST_ENDPOINTS['menu.setDisabled'].channel,
  /** page → shell (macOS): open System Settings at a permission's list, with
   * the programs to drag into it. */
  grantPrivacy: HOST_ENDPOINTS['privacy.grant'].channel,
  /** page → shell (macOS): quit and open the app again. */
  relaunch: HOST_ENDPOINTS['privacy.relaunch'].channel,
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
   * (ProcessUsage[] of packages/desktop-contract/src/contract.ts), for the settings' Performance page. */
  metrics: HOST_ENDPOINTS['metrics.sample'].channel,
  /** shell → page: Cmd or Alt let go in a browser view ('Meta' or 'Alt'),
   * whose keys the page does not get: the release a swipe/push-to-talk waits for. */
  browserKeyUp: HOST_ENDPOINTS['browser.keyUp'].channel,
  /** page → shell, answered: register a native browser WebContentsView. */
  browserCreate: HOST_ENDPOINTS['browser.create'].channel,
  /** page → shell: position/hide a native browser WebContentsView. */
  browserPlace: HOST_ENDPOINTS['browser.place'].channel,
  /** page → shell, answered: navigate an existing browser view. */
  browserNavigate: HOST_ENDPOINTS['browser.navigate'].channel,
  /** page → shell: navigate back in a browser view. */
  browserGoBack: HOST_ENDPOINTS['browser.goBack'].channel,
  /** page → shell: navigate forward in a browser view. */
  browserGoForward: HOST_ENDPOINTS['browser.goForward'].channel,
  /** page → shell: reload a browser view. */
  browserReload: HOST_ENDPOINTS['browser.reload'].channel,
  /** page → shell: stop loading a browser view. */
  browserStop: HOST_ENDPOINTS['browser.stop'].channel,
  /** page → shell, answered: open detached DevTools for an owned browser view. */
  browserDevtools: HOST_ENDPOINTS['browser.devtools'].channel,
  /** page → shell: register up to 64 app shortcuts intercepted from browser views. */
  browserSetShortcuts: HOST_ENDPOINTS['browser.setShortcuts'].channel,
  /** page → shell: immediately destroy a browser view. */
  browserDestroy: HOST_ENDPOINTS['browser.destroy'].channel,
  /** page → shell: close a popup browser view and refocus its opener. */
  browserClosePopup: HOST_ENDPOINTS['browser.closePopup'].channel,
  /** page → shell: move keyboard focus into a visible browser view. */
  browserFocus: HOST_ENDPOINTS['browser.focus'].channel,
  /** shell → page: navigation state update for a native browser view. */
  browserNavState: HOST_ENDPOINTS['browser.navState'].channel,
  /** shell → page: popup opened via window.open (inheriting opener's profile). */
  browserPopupOpen: HOST_ENDPOINTS['browser.popupOpen'].channel,
  /** shell → page: popup view closed itself via window.close(). */
  browserPopupClosed: HOST_ENDPOINTS['browser.popupClosed'].channel,
  /** shell → page: native browser view received keyboard focus. */
  browserViewFocus: HOST_ENDPOINTS['browser.viewFocus'].channel,
  /** shell → page: app shortcut intercepted inside a native browser view. */
  browserShortcut: HOST_ENDPOINTS['browser.shortcut'].channel,
  /** page → shell: run native findInPage inside a tracked browser view. */
  browserFindInPage: HOST_ENDPOINTS['browser.findInPage'].channel,
  /** page → shell: stop native findInPage inside a tracked browser view. */
  browserStopFindInPage: HOST_ENDPOINTS['browser.stopFindInPage'].channel,
  /** shell → page: match count update pushed from Electron's found-in-page event. */
  browserFoundInPage: HOST_ENDPOINTS['browser.foundInPage'].channel,
  /** page → shell, answered: the hosts reached through a node, and their changes. */
  browserProxyRules: HOST_ENDPOINTS['browser.proxyRules'].channel,
  browserSetProxyRule: HOST_ENDPOINTS['browser.setProxyRule'].channel,
  browserEnableProxyRule: HOST_ENDPOINTS['browser.enableProxyRule'].channel,
  browserRemoveProxyRule: HOST_ENDPOINTS['browser.removeProxyRule'].channel,
  /** shell → page: read the rules again. */
  browserProxyRulesChanged: HOST_ENDPOINTS['browser.proxyRulesChanged'].channel,
  /** page → shell (main only), answered: clear and remove a deleted profile's partition. */
  profilesDeletePartition: HOST_ENDPOINTS['profiles.deletePartition'].channel,
  /** main page → shell, answered: clear a profile's site data ('' the Default one). */
  profilesClearData: HOST_ENDPOINTS['profiles.clearData'].channel,
  /** page → shell, answered: this computer's Web Apps catalog. */
  profilesCatalog: HOST_ENDPOINTS['profiles.catalog'].channel,
  /** page → shell, answered: save a whole Web Apps document over the catalog read. */
  profilesSaveCatalog: HOST_ENDPOINTS['profiles.saveCatalog'].channel,
  /** shell → page: the Web Apps catalog changed (its revision). */
  profilesCatalogChanged: HOST_ENDPOINTS['profiles.catalogChanged'].channel,
  /** page → shell, answered: every Web App's detected icon. */
  profilesAppIcons: HOST_ENDPOINTS['profiles.appIcons'].channel,
  /** shell → page: a Web App's detected icon changed. */
  profilesAppIcon: HOST_ENDPOINTS['profiles.appIcon'].channel,
  /** page → shell, answered: register an isolated-origin VS Code view. */
  vscodeOpen: HOST_ENDPOINTS['vscode.open'].channel,
  /** page → shell: position/hide an isolated-origin VS Code view. */
  vscodePlace: HOST_ENDPOINTS['vscode.place'].channel,
  /** page → shell: immediately destroy an isolated-origin VS Code view. */
  vscodeDestroy: HOST_ENDPOINTS['vscode.destroy'].channel,
  /** page → shell: move keyboard focus into an isolated-origin VS Code view. */
  vscodeFocus: HOST_ENDPOINTS['vscode.focus'].channel,
  /** shell → page: isolated-origin VS Code view received keyboard focus. */
  vscodeViewFocus: HOST_ENDPOINTS['vscode.viewFocus'].channel,
  /** shell → page: isolated-origin VS Code view renderer crashed or failed to load. */
  vscodeViewCrash: HOST_ENDPOINTS['vscode.viewCrash'].channel,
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
  /** detached page → shell: move all native views back to the main window. */
  windowDock: HOST_ENDPOINTS['windows.dock'].channel,
  /** detached page → shell, answered: whether a screen point lies over the main window. */
  windowIsOverMain: HOST_ENDPOINTS['windows.isOverMain'].channel,
  /** page → shell: the window committed its first frame and is ready to reveal. */
  windowReady: HOST_ENDPOINTS['windows.ready'].channel,
  /** shell → page: desktop human presence snapshot (idleMs, focused, screenLocked). */
  presenceState: HOST_ENDPOINTS['presence.state'].channel,
  /** page → shell: asks the shell to push the current desktop presence snapshot. */
  presenceQuery: HOST_ENDPOINTS['presence.query'].channel,
  /** page → shell, answered: list paired remote hubs + active hub. */
  hubsList: HOST_ENDPOINTS['hubs.list'].channel,
  /** page → shell, answered: pair a remote hub via SSH (or submit P6 pair request). */
  hubsPairSsh: HOST_ENDPOINTS['hubs.pairSsh'].channel,
  /** page → shell, answered: pair a hub by a one-time code (its offer's link or QR text, or a bare code). */
  hubsCloud: HOST_ENDPOINTS['hubs.cloud'].channel,
  hubsPairOffer: HOST_ENDPOINTS['hubs.pairOffer'].channel,
  /** page → shell, answered: cancel the pairing by code under way. */
  hubsCancelPair: HOST_ENDPOINTS['hubs.cancelPair'].channel,
  /** shell → page: where the pairing by code is (HubPairProgress). */
  hubsPairProgress: HOST_ENDPOINTS['hubs.pairProgress'].channel,
  /** page → shell, answered: remove a paired remote hub (revoke, clear partition, delete entry). */
  hubsRemove: HOST_ENDPOINTS['hubs.remove'].channel,
  /** page → shell, answered: switch this window to local or a paired remote hub. */
  hubsSwitchWindowHub: HOST_ENDPOINTS['hubs.switchWindowHub'].channel,
  /** page → shell, answered: reconnect a paired remote hub. */
  hubsReconnect: HOST_ENDPOINTS['hubs.reconnect'].channel,
  /** page → shell, answered: toggle background notifications for a paired remote hub. */
  hubsSetNotifications: HOST_ENDPOINTS['hubs.setNotifications'].channel,
  /** shell → page: live connection state update for a paired remote hub. */
  hubsStatus: HOST_ENDPOINTS['hubs.status'].channel,
  /** remote page → shell, answered: open a local loopback port forward over hublink. */
  forwardsOpen: HOST_ENDPOINTS['forwards.open'].channel,
  /** remote page → shell, answered: update a local loopback port forward. */
  forwardsSet: HOST_ENDPOINTS['forwards.set'].channel,
  /** remote page → shell, answered: stop a local loopback port forward. */
  forwardsStop: HOST_ENDPOINTS['forwards.stop'].channel,
  /** remote page → shell, answered: disable a local loopback port forward, keeping it. */
  forwardsDisable: HOST_ENDPOINTS['forwards.disable'].channel,
  /** remote page → shell, answered: list local loopback port forwards for this remote hub. */
  forwardsList: HOST_ENDPOINTS['forwards.list'].channel,
  /** shell → remote page: live update when remote loopback forwards change. */
  forwardsChanged: HOST_ENDPOINTS['forwards.changed'].channel,
  /** page → shell, answered: which of these download ids the shell saw saved
   * (and where), for the windows of the hub they came from (downloads.ts). */
  downloadsSaved: HOST_ENDPOINTS['downloads.saved'].channel,
  /** page → shell, answered: show a recorded download in the file manager. */
  downloadsReveal: HOST_ENDPOINTS['downloads.reveal'].channel,
  /** page → shell, answered: open a recorded download (never a program). */
  downloadsOpen: HOST_ENDPOINTS['downloads.open'].channel,
  /** page → shell, answered: resume an interrupted download in place. */
  downloadsResume: HOST_ENDPOINTS['downloads.resume'].channel,
  /** page → shell, answered: snapshot of desktop shell diagnostic entries. */
  diagnosticsList: HOST_ENDPOINTS['diagnostics.list'].channel,
  /** main page → shell, answered: clear desktop shell diagnostic entries. */
  diagnosticsClear: HOST_ENDPOINTS['diagnostics.clear'].channel,
  /** shell → page: live desktop shell diagnostic entry. */
  diagnosticsCleared: HOST_ENDPOINTS['diagnostics.cleared'].channel,
  diagnosticsEntry: HOST_ENDPOINTS['diagnostics.entry'].channel,
  ...frameChannels,
} as const;
