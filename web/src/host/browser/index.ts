// Browser implementation of HostPorts: desktop-only capabilities report
// unavailable (`available: false`) with safe no-op stubs so UI code stays free
// of platform/bridge branching.
import { openChannel } from '../../lib/transport';
import type { BrowserViewResult, HubListSnapshot, PairSshResult, RemoteForwardListResult, RemoteForwardResult } from '../contract';
import { SPEECH_WS_PATH, type HostPorts } from '../ports';

const noop = () => {};
const noopOff = () => noop;
const EMPTY_MATERIALS: readonly string[] = Object.freeze([]);
const UNAVAILABLE_BROWSER: BrowserViewResult = { ok: false, error: 'unavailable' };
const EMPTY_HUBS: HubListSnapshot = { activeHubId: 'local', devicePubkey: '', hubs: [] };
const UNAVAILABLE_PAIR: PairSshResult = { ok: false, error: 'unavailable' };
const UNAVAILABLE_FORWARD: RemoteForwardResult = { ok: false, error: 'unavailable' };
const UNAVAILABLE_FORWARD_LIST: RemoteForwardListResult = {
  ok: false,
  available: false,
  rev: 0,
  forwards: [],
  error: 'unavailable',
};

/** Creates a browser HostPorts instance where desktop-only ports report
 * unavailable. */
export function createBrowserHost(): HostPorts {
  return {
    kind: 'browser',
    mode: 'local',

    menu: {
      available: false,
      canSetDisabled: false,
      onCommand: noopOff,
      setDisabledCommands: noop,
    },

    closeConfirm: {
      available: false,
      setUnsaved: noop,
      onCloseRequest: noopOff,
      answerClose: noop,
    },

    window: {
      detached: false,
      canOpenTab: false,
      canZoom: false,
      canSampleMetrics: false,
      titlebar: undefined,
      openTab: () => Promise.resolve(false),
      focusMain: noop,
      isOverMain: () => Promise.resolve(false),
      metrics: () => Promise.resolve(undefined),
    },

    notifications: {
      available: false,
      canSetBadge: false,
      supported: () => Promise.resolve(false),
      show: () => Promise.resolve(false),
      close: noop,
      setBadgeCount: noop,
      onClick: noopOff,
    },

    material: {
      available: false,
      materials: EMPTY_MATERIALS,
    },

    haptics: {
      available: false,
      tick: noop,
    },

    fileDrop: {
      available: false,
      pathForFile: () => '',
    },

    folderQueue: {
      available: false,
      onOpenFolders: noopOff,
    },

    fullDiskAccess: {
      available: false,
      openFullDiskAccess: noop,
      revealTerminalCore: noop,
      relaunch: noop,
    },

    vault: {
      available: false,
      verifyUser: undefined,
    },

    speech: {
      get available() {
        return typeof WebSocket !== 'undefined';
      },
      target: 'connected-hub',
      openSocket(path = SPEECH_WS_PATH) {
        return openChannel(path);
      },
    },

    browser: {
      available: false,
      nativeView: false,
      canTrackKeyUp: false,
      create: () => Promise.resolve(UNAVAILABLE_BROWSER),
      open: () => Promise.resolve(UNAVAILABLE_BROWSER),
      place: noop,
      navigate: () => Promise.resolve(UNAVAILABLE_BROWSER),
      goBack: noop,
      goForward: noop,
      reload: noop,
      stop: noop,
      devtools: () => Promise.resolve(false),
      setShortcuts: noop,
      reparent: () => Promise.resolve(false),
      destroy: noop,
      closePopup: noop,
      focus: noop,
      onOpen: noopOff,
      onKeyUp: noopOff,
      onNavState: noopOff,
      onPopupOpen: noopOff,
      onPopupClosed: noopOff,
      onViewFocus: noopOff,
      onShortcut: noopOff,
    },

    profiles: {
      available: false,
      canDeletePartition: false,
      deletePartition: () => Promise.resolve(false),
      syncProfiles: () => Promise.resolve({ ok: false, profiles: [] }),
    },

    vscode: {
      available: false,
      open: () => Promise.resolve(false),
      place: noop,
      destroy: noop,
      focus: noop,
      reparent: () => Promise.resolve(false),
      onFocus: noopOff,
    },

    hubs: {
      available: false,
      list: () => Promise.resolve(EMPTY_HUBS),
      pairSsh: () => Promise.resolve(UNAVAILABLE_PAIR),
      remove: () => Promise.resolve(false),
      switchWindowHub: () => Promise.resolve(false),
      reconnect: () => Promise.resolve(false),
      setNotifications: () => Promise.resolve(false),
      onStatus: noopOff,
    },

    forwards: {
      available: false,
      open: () => Promise.resolve(UNAVAILABLE_FORWARD),
      set: () => Promise.resolve(UNAVAILABLE_FORWARD),
      stop: () => Promise.resolve(false),
      list: () => Promise.resolve(UNAVAILABLE_FORWARD_LIST),
      onChanged: noopOff,
    },
  };
}

export const browserHost: HostPorts = createBrowserHost();
