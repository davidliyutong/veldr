// Browser implementation of HostPorts: desktop-only capabilities report
// unavailable (`available: false`) with safe no-op stubs so UI code stays free
// of platform/bridge branching.
import { openChannel } from '../../lib/transport';
import { SPEECH_WS_PATH, type HostPorts } from '../ports';

const noop = () => {};
const noopOff = () => noop;
const EMPTY_MATERIALS: readonly string[] = Object.freeze([]);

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
      onOpen: noopOff,
      onKeyUp: noopOff,
    },

    profiles: { available: false },
    forwards: { available: false },
  };
}

export const browserHost: HostPorts = createBrowserHost();
