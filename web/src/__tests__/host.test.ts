// @vitest-environment jsdom
//
// Host adapter layer tests:
// - Desktop host is the sole runtime (safe empty desktop fallback when preload is absent in tests).
// - Desktop host adapts window.desktopShell cleanly for local main, remote main, and detached windows.
// - hostCaps() derives capability flags accurately across every host configuration.
// - Contract decoders & limits behave consistently on the web side.

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CONTRACT_LIMITS,
  createDesktopHost,
  decodeEndpointParams,
  decodeEndpointResult,
  endpointPermits,
  host,
  HOST_ENDPOINT_LIST,
  HOST_ENDPOINTS,
  hostCaps,
  hostMode,
  setHostForTest,
  SPEECH_WS_PATH,
} from '../host';
import type { DesktopShell, OpenedFolders } from '../host/contract';
import * as transport from '../lib/transport';

function fullShell(overrides: Partial<DesktopShell> = {}): DesktopShell {
  return {
    mode: 'local',
    onCommand: () => () => {},
    pathForFile: (f) => `/disk/${f.name}`,
    onOpenFolders: () => () => {},
    setDisabledCommands: () => {},
    setUnsaved: () => {},
    onCloseRequest: () => () => {},
    answerClose: () => {},
    materials: ['glass'],
    haptic: () => {},
    titlebar: {
      kind: 'mac',
      inset: 84,
      minHeight: 44,
      topSpace: 4,
      onFullScreen: () => () => {},
    },
    privacy: {
      openFullDiskAccess: () => {},
      revealTerminalCore: () => {},
      relaunch: () => {},
    },
    notifications: {
      supported: async () => true,
      show: async () => true,
      close: () => {},
      setBadgeCount: () => {},
      onClick: () => () => {},
    },
    windows: {
      openTab: async () => true,
      focusMain: () => {},
      isOverMain: async () => true,
    },
    browser: {
      onKeyUp: () => () => {},
      create: async () => ({ ok: true }),
      place: () => {},
      navigate: async () => ({ ok: true }),
      goBack: () => {},
      goForward: () => {},
      reload: () => {},
      stop: () => {},
      devtools: async () => true,
      setShortcuts: () => {},
      reparent: async () => true,
      destroy: () => {},
      closePopup: () => {},
      focus: () => {},
      onNavState: () => () => {},
      onPopupOpen: () => () => {},
      onPopupClosed: () => () => {},
      onViewFocus: () => () => {},
      onShortcut: () => () => {},
      findInPage: () => {},
      stopFindInPage: () => {},
      onFoundInPage: () => () => {},
    },
    profiles: {
      deletePartition: async () => true,
      sync: async () => ({ ok: true, profiles: ['work'] }),
    },
    hubs: {
      list: async () => ({ activeHubId: 'local', devicePubkey: 'aa'.repeat(32), hubs: [] }),
      pairSsh: async () => ({ ok: false, error: 'ssh_failed' }),
      remove: async () => true,
      switchWindowHub: async () => true,
      reconnect: async () => true,
      setNotifications: async () => true,
      onStatus: () => () => {},
    },
    vscode: {
      open: async () => true,
      place: () => {},
      destroy: () => {},
      focus: () => {},
      reparent: async () => true,
      onFocus: () => () => {},
    },
    verifyUser: {
      available: async () => 'touchid',
      canUnlock: async () => true,
      prove: async () => 'ab'.repeat(32),
      unlock: async () => ({ id: 'E'.repeat(22), relay: 'relay' }),
      enroll: async () => ({ mac: 'ab'.repeat(32), relay: 'relay' }),
    },
    metrics: async () => [{ type: 'Browser', name: '', cpu: 1, memory: 1024 }],
    ...overrides,
  };
}

describe('host adapter layer', () => {
  const g = globalThis as { desktopShell?: DesktopShell };
  const origShell = g.desktopShell;

  afterEach(() => {
    setHostForTest(undefined);
    if (origShell === undefined) delete g.desktopShell;
    else g.desktopShell = origShell;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('falls back to a minimal desktop host when window.desktopShell is absent in tests', async () => {
    delete g.desktopShell;
    const h = host();
    expect(h.mode).toBe('local');
    expect(hostMode()).toBe('local');

    const caps = hostCaps();
    expect(caps).toEqual({
      mode: 'local',
      detached: false,
      menu: false,
      closeConfirm: false,
      windows: false,
      titlebar: false,
      zoom: true,
      metrics: false,
      notifications: false,
      badge: false,
      material: false,
      haptics: false,
      fileDrop: false,
      folderQueue: false,
      fullDiskAccess: false,
      vaultVerify: false,
      speech: true,
      browser: false,
      nativeBrowser: false,
      browserKeyUp: false,
      webApps: false,
      profiles: false,
      hubs: false,
      isolatedVscode: false,
      forwards: false,
      downloads: false,
      diagnostics: false,
    });

    // Missing preload bridges degrade safely with no-ops and empty/false answers.
    expect(h.window.canTrackPresence).toBe(false);
    expect(h.fileDrop.pathForFile(new File(['x'], 'a.txt'))).toBe('');
    expect(await h.window.openTab({ m: 'local', pane: 't1' })).toBe(false);
    expect(await h.window.isOverMain(10, 20)).toBe(false);
    expect(await h.window.metrics()).toBeUndefined();
    expect(await h.notifications.supported()).toBe(false);
    expect(await h.notifications.show({ title: 'hi' })).toBe(false);
    expect(h.vault.verifyUser).toBeUndefined();
    expect(h.speech.target).toBe('local-hub');
    expect(h.browser.nativeView).toBe(false);
    expect(await h.browser.create({ viewId: 'v1', url: 'https://example.com' })).toEqual({ ok: false, error: 'unavailable' });
    expect(await h.browser.open({ viewId: 'v1', url: 'https://example.com' })).toEqual({ ok: false, error: 'unavailable' });
    expect(await h.browser.navigate('v1', 'https://example.com')).toEqual({ ok: false, error: 'unavailable' });
    expect(await h.browser.devtools('v1')).toBe(false);
    expect(await h.browser.reparent({ viewId: 'v1', target: { window: 'main' } })).toBe(false);
    expect(h.profiles.available).toBe(false);
    expect(h.profiles.canDeletePartition).toBe(false);
    expect(await h.profiles.deletePartition('work')).toBe(false);
    expect(await h.profiles.syncProfiles()).toEqual({ ok: false, profiles: [] });
    expect(h.vscode.available).toBe(false);
    expect(await h.vscode.open({ viewId: 'c1', machineId: 'local' })).toBe(false);
    expect(await h.vscode.reparent({ viewId: 'c1', target: { window: 'main' } })).toBe(false);
    expect(h.forwards.available).toBe(false);
    expect(() => {
      h.menu.onCommand(() => {})();
      h.menu.setDisabledCommands(['tab.close']);
      h.closeConfirm.setUnsaved(1);
      h.closeConfirm.onCloseRequest(() => {})();
      h.closeConfirm.answerClose('stay');
      h.window.focusMain();
      h.window.onPresence(() => {})();
      h.notifications.close('tag');
      h.notifications.setBadgeCount(3);
      h.notifications.onClick(() => {})();
      h.haptics.tick();
      h.folderQueue.onOpenFolders(() => {})();
      h.fullDiskAccess.openFullDiskAccess();
      h.fullDiskAccess.revealTerminalCore('internal');
      h.fullDiskAccess.relaunch();
      h.browser.place('v1', null);
      h.browser.goBack('v1');
      h.browser.goForward('v1');
      h.browser.reload('v1');
      h.browser.stop('v1');
      h.browser.setShortcuts(['cmd+l']);
      h.browser.destroy('v1');
      h.browser.closePopup('v1');
      h.browser.focus('v1');
      h.browser.onKeyUp(() => {})();
      h.browser.onNavState(() => {})();
      h.browser.onPopupOpen(() => {})();
      h.browser.onPopupClosed(() => {})();
      h.browser.onViewFocus(() => {})();
      h.browser.onShortcut(() => {})();
      h.browser.findInPage({ viewId: 'v1', text: 'abc' });
      h.browser.stopFindInPage('v1');
      h.browser.onFoundInPage(() => {})();
      h.vscode.place('c1', null);
      h.vscode.destroy('c1');
      h.vscode.focus('c1');
      h.vscode.onFocus(() => {})();
    }).not.toThrow();
  });

  it('adapts a full local desktop shell and delegates every port cleanly', async () => {
    const calls: string[] = [];
    const opened: OpenedFolders[] = [];
    let folderCb: ((o: OpenedFolders) => void) | undefined;
    let cmdCb: ((c: string) => void) | undefined;
    let presenceCb: ((s: { idleMs: number; focused: boolean; screenLocked: boolean }) => void) | undefined;

    g.desktopShell = fullShell({
      onCommand: (fn) => ((cmdCb = fn), () => (cmdCb = undefined)),
      setDisabledCommands: (cmds) => void calls.push(`disabled:${cmds.join(',')}`),
      setUnsaved: (n) => void calls.push(`unsaved:${n}`),
      answerClose: (a) => void calls.push(`close:${a}`),
      haptic: () => void calls.push('haptic'),
      onOpenFolders: (fn) => ((folderCb = fn), () => (folderCb = undefined)),
      privacy: {
        openFullDiskAccess: () => calls.push('fda:open'),
        revealTerminalCore: () => calls.push('fda:reveal'),
        relaunch: () => calls.push('fda:relaunch'),
      },
      windows: {
        openTab: async (opts) => (calls.push(`openTab:${opts.m}:${opts.pane}`), true),
        focusMain: () => void calls.push('focusMain'),
        isOverMain: async (x, y) => (calls.push(`over:${x},${y}`), true),
        onPresence: (fn) => ((presenceCb = fn), () => (presenceCb = undefined)),
      },
    });

    const h = host();
    expect(h.mode).toBe('local');
    expect(hostMode()).toBe('local');
    expect(hostCaps()).toEqual({
      mode: 'local',
      detached: false,
      menu: true,
      closeConfirm: true,
      windows: true,
      titlebar: true,
      zoom: true,
      metrics: true,
      notifications: true,
      badge: true,
      material: true,
      haptics: true,
      fileDrop: true,
      folderQueue: true,
      fullDiskAccess: true,
      vaultVerify: true,
      speech: true,
      browser: true,
      nativeBrowser: true,
      browserKeyUp: true,
      webApps: true,
      profiles: true,
      hubs: true,
      isolatedVscode: true,
      forwards: false,
      downloads: false,
      diagnostics: false,
    });

    const seenCmds: string[] = [];
    const offCmd = h.menu.onCommand((c) => seenCmds.push(c));
    cmdCb?.('tab.new');
    offCmd();
    expect(seenCmds).toEqual(['tab.new']);

    const offFolders = h.folderQueue.onOpenFolders((o) => opened.push(o));
    folderCb?.({ folders: ['/proj'], skipped: 1 });
    offFolders();
    expect(opened).toEqual([{ folders: ['/proj'], skipped: 1 }]);

    h.menu.setDisabledCommands(['tab.close']);
    h.closeConfirm.setUnsaved(2);
    h.closeConfirm.answerClose('asking');
    h.haptics.tick();
    h.fullDiskAccess.openFullDiskAccess();
    h.fullDiskAccess.revealTerminalCore('internal');
    h.fullDiskAccess.relaunch();
    expect(h.fileDrop.pathForFile(new File(['x'], 'doc.md'))).toBe('/disk/doc.md');
    expect(h.window.canTrackPresence).toBe(true);
    const seenPresence: unknown[] = [];
    const offPresence = h.window.onPresence((s) => seenPresence.push(s));
    presenceCb?.({ idleMs: 0, focused: true, screenLocked: false });
    offPresence();
    expect(seenPresence).toEqual([{ idleMs: 0, focused: true, screenLocked: false }]);

    expect(await h.window.openTab({ m: 'local', pane: 't1' })).toBe(true);
    h.window.focusMain();
    expect(await h.window.isOverMain(10, 20)).toBe(true);
    expect(await h.window.metrics()).toEqual([{ type: 'Browser', name: '', cpu: 1, memory: 1024 }]);
    expect(await h.vault.verifyUser?.available()).toBe('touchid');
    expect(h.speech.target).toBe('local-hub');
    expect(await h.browser.create({ viewId: 'v1', url: 'https://example.com' })).toEqual({ ok: true });
    expect(await h.browser.devtools('v1')).toBe(true);
    expect(await h.profiles.syncProfiles()).toEqual({ ok: true, profiles: ['work'] });
    expect(await h.profiles.deletePartition('work')).toBe(true);
    expect(await h.vscode.open({ viewId: 'c1', machineId: 'local' })).toBe(true);

    expect(calls).toEqual([
      'disabled:tab.close',
      'unsaved:2',
      'close:asking',
      'haptic',
      'fda:open',
      'fda:reveal',
      'fda:relaunch',
      'openTab:local:t1',
      'focusMain',
      'over:10,20',
    ]);
  });

  it('disables local-only ports in remote mode while keeping vault verifyUser, hubs, remote forwards, and local-hub speech', async () => {
    const fdaSpy = vi.fn();
    g.desktopShell = fullShell({
      mode: 'remote',
      privacy: { openFullDiskAccess: fdaSpy, revealTerminalCore: fdaSpy, relaunch: fdaSpy },
      forwards: {
        open: async () => ({
          ok: true,
          forward: { hubId: 'lab', m: 'local', port: 3000, local: 3000, mode: 'auto', created: '2026-01-01T00:00:00Z', connections: 0 },
        }),
        set: async () => ({
          ok: true,
          forward: { hubId: 'lab', m: 'local', port: 3000, local: 3000, mode: 'manual', created: '2026-01-01T00:00:00Z', connections: 0 },
        }),
        stop: async () => true,
        list: async () => ({ ok: true, available: true, rev: 1, forwards: [] }),
        onChanged: () => () => {},
      },
    });

    const h = host();
    const caps = hostCaps();
    expect(caps.mode).toBe('remote');
    expect(caps.fileDrop).toBe(false);
    expect(caps.folderQueue).toBe(false);
    expect(caps.fullDiskAccess).toBe(false);
    expect(caps.hubs).toBe(true);
    expect(caps.forwards).toBe(true);
    expect(caps.vaultVerify).toBe(true);
    expect(caps.speech).toBe(true);
    expect(h.speech.target).toBe('local-hub');
    expect(h.forwards.available).toBe(true);
    expect(await h.forwards.open({ m: 'local', port: 3000 })).toEqual({
      ok: true,
      forward: { hubId: 'lab', m: 'local', port: 3000, local: 3000, mode: 'auto', created: '2026-01-01T00:00:00Z', connections: 0 },
    });

    expect(h.fileDrop.pathForFile(new File(['a'], 'a.txt'))).toBe('');
    h.fullDiskAccess.openFullDiskAccess();
    h.fullDiskAccess.revealTerminalCore('internal');
    h.fullDiskAccess.relaunch();
    expect(fdaSpy).not.toHaveBeenCalled();
  });

  it('reports narrow capabilities for detached desktop windows', () => {
    g.desktopShell = {
      detached: true,
      mode: 'local',
      onCommand: () => () => {},
      pathForFile: (f) => `/disk/${f.name}`,
      setUnsaved: () => {},
      onCloseRequest: () => () => {},
      answerClose: () => {},
      windows: { openTab: async () => true, focusMain: () => {}, isOverMain: async () => true },
      browser: {
        onKeyUp: () => () => {},
        create: async () => ({ ok: true }),
        place: () => {},
      },
      profiles: { sync: async () => ({ ok: true, profiles: [] }) },
      vscode: {
        open: async () => true,
        place: () => {},
        destroy: () => {},
        focus: () => {},
        reparent: async () => true,
        onFocus: () => () => {},
      },
      materials: ['glass'],
    };

    const caps = hostCaps();
    expect(caps.detached).toBe(true);
    expect(caps.menu).toBe(true);
    expect(caps.closeConfirm).toBe(true);
    expect(caps.windows).toBe(true);
    expect(caps.browser).toBe(true);
    expect(caps.nativeBrowser).toBe(true);
    expect(caps.webApps).toBe(true);
    expect(caps.isolatedVscode).toBe(true);
    expect(host().profiles.canDeletePartition).toBe(false);
    expect(caps.material).toBe(true);
    expect(caps.zoom).toBe(true);
    // Main-only ports are unavailable in detached windows.
    expect(caps.titlebar).toBe(false);
    expect(caps.notifications).toBe(false);
    expect(caps.badge).toBe(false);
    expect(caps.folderQueue).toBe(false);
    expect(caps.fullDiskAccess).toBe(false);
    expect(caps.vaultVerify).toBe(false);
    expect(caps.metrics).toBe(false);
    expect(caps.haptics).toBe(false);
  });

  it('speech port delegates to local built-in hub on desktop', () => {
    const opened = vi.spyOn(transport, 'openChannel').mockImplementation(() => ({}) as WebSocket);
    const desktop = createDesktopHost(fullShell());
    desktop.speech.openSocket();
    expect(opened).toHaveBeenCalledWith(SPEECH_WS_PATH);
    opened.mockRestore();
  });

  it('supports setHostForTest overrides and contract schema decoding', () => {
    const custom = createDesktopHost(fullShell({ materials: [] }));
    setHostForTest(custom);
    expect(host()).toBe(custom);
    expect(hostCaps().material).toBe(false);
    setHostForTest(undefined);
    expect(host().mode).toBe('local');

    expect(HOST_ENDPOINT_LIST.length).toBeGreaterThanOrEqual(30);
    expect(endpointPermits(HOST_ENDPOINTS['folderQueue.wanted'], 'main', 'local', 'darwin')).toBe(true);
    expect(endpointPermits(HOST_ENDPOINTS['folderQueue.wanted'], 'main', 'remote', 'darwin')).toBe(false);
    expect(decodeEndpointParams('closeConfirm.setUnsaved', CONTRACT_LIMITS.maxUnsavedCount).ok).toBe(true);
    expect(decodeEndpointParams('closeConfirm.setUnsaved', CONTRACT_LIMITS.maxUnsavedCount + 1).ok).toBe(false);
    expect(decodeEndpointResult('vault.available', 'touchid')).toEqual({ ok: true, value: 'touchid' });
    expect(decodeEndpointResult('vault.available', 'bogus').ok).toBe(false);
  });

  it('decodes Web App ids on browser views and detected Web App icons (raster data: URLs of at most 32 KiB only)', () => {
    const png = `data:image/png;base64,${btoa(String.fromCharCode(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a))}`;
    expect(decodeEndpointParams('browser.create', { viewId: 'v', url: 'https://a.example.com/', isApp: true, app: 'chat' })).toEqual({
      ok: true,
      value: { viewId: 'v', url: 'https://a.example.com/', isApp: true, app: 'chat' },
    });
    expect(decodeEndpointParams('browser.create', { viewId: 'v', url: 'https://a.example.com/', app: '../x' }).ok).toBe(false);

    expect(decodeEndpointParams('profiles.appIcon', { app: 'chat', icon: png })).toEqual({ ok: true, value: { app: 'chat', icon: png } });
    expect(decodeEndpointParams('profiles.appIcon', { app: 'chat', icon: '' }).ok).toBe(true);
    for (const icon of [
      `data:image/svg+xml;base64,${btoa('<svg/>')}`,
      'data:image/gif;base64,R0lGODlh',
      'https://a.example.com/icon.png',
      `data:image/png;base64,${'A'.repeat(CONTRACT_LIMITS.maxWebAppIconLen)}`,
      'data:image/png;base64,<script>',
    ]) {
      expect([icon.slice(0, 30), decodeEndpointParams('profiles.appIcon', { app: 'chat', icon }).ok]).toEqual([icon.slice(0, 30), false]);
    }
    expect(decodeEndpointParams('profiles.appIcon', { app: 'chat', icon: png, extra: 1 }).ok).toBe(false);
    expect(decodeEndpointResult('profiles.appIcons', { icons: [{ app: 'chat', icon: png }] }).ok).toBe(true);
    const tooMany = Array.from({ length: CONTRACT_LIMITS.maxWebApps + 1 }, (_, i) => ({ app: `a${i}`, icon: png }));
    expect(decodeEndpointResult('profiles.appIcons', { icons: tooMany }).ok).toBe(false);
    expect(HOST_ENDPOINTS['profiles.appIcons'].fallback).toEqual({ icons: [] });
  });

  it('validates browser.findInPage, browser.stopFindInPage, and browser.foundInPage contract schemas and delegates to preload', () => {
    expect(
      decodeEndpointParams('browser.findInPage', { viewId: 'a|p1', text: 'hello', forward: true, findNext: false, matchCase: true }),
    ).toEqual({
      ok: true,
      value: { viewId: 'a|p1', text: 'hello', forward: true, findNext: false, matchCase: true },
    });
    expect(decodeEndpointParams('browser.findInPage', { viewId: 'a|p1', text: '' }).ok).toBe(false);
    expect(decodeEndpointParams('browser.findInPage', { viewId: 'a|p1', text: 'a'.repeat(CONTRACT_LIMITS.maxFindTextLen + 1) }).ok).toBe(
      false,
    );
    expect(decodeEndpointParams('browser.findInPage', { viewId: 'a|p1', text: 'bad\ntext' }).ok).toBe(false);
    expect(decodeEndpointParams('browser.findInPage', { viewId: 'a|p1', text: 'ok', extra: 1 }).ok).toBe(false);

    expect(decodeEndpointParams('browser.stopFindInPage', { viewId: 'a|p1' })).toEqual({ ok: true, value: { viewId: 'a|p1' } });
    expect(decodeEndpointParams('browser.stopFindInPage', { viewId: 'a|p1', action: 'keepSelection' })).toEqual({
      ok: true,
      value: { viewId: 'a|p1', action: 'keepSelection' },
    });
    expect(decodeEndpointParams('browser.stopFindInPage', { viewId: 'a|p1', action: 'bogus' }).ok).toBe(false);

    expect(decodeEndpointParams('browser.foundInPage', { viewId: 'a|p1', activeMatchOrdinal: 1, matches: 3, finalUpdate: true })).toEqual({
      ok: true,
      value: { viewId: 'a|p1', activeMatchOrdinal: 1, matches: 3, finalUpdate: true },
    });
    expect(decodeEndpointParams('browser.foundInPage', { viewId: 'a|p1', activeMatchOrdinal: -1, matches: 3, finalUpdate: true }).ok).toBe(
      false,
    );

    const findSpy = vi.fn();
    const stopSpy = vi.fn();
    let foundCb: ((ev: { viewId: string; activeMatchOrdinal: number; matches: number; finalUpdate: boolean }) => void) | undefined;
    const h = createDesktopHost(
      fullShell({
        browser: {
          ...fullShell().browser!,
          findInPage: findSpy,
          stopFindInPage: stopSpy,
          onFoundInPage: (fn) => ((foundCb = fn), () => (foundCb = undefined)),
        },
      }),
    );
    const seen: unknown[] = [];
    const off = h.browser.onFoundInPage((ev) => seen.push(ev));
    h.browser.findInPage({ viewId: 'a|p1', text: 'abc', matchCase: true });
    h.browser.stopFindInPage('a|p1', 'clearSelection');
    foundCb?.({ viewId: 'a|p1', activeMatchOrdinal: 2, matches: 4, finalUpdate: true });
    off();
    expect(findSpy).toHaveBeenCalledWith({ viewId: 'a|p1', text: 'abc', matchCase: true });
    expect(stopSpy).toHaveBeenCalledWith({ viewId: 'a|p1', action: 'clearSelection' });
    expect(seen).toEqual([{ viewId: 'a|p1', activeMatchOrdinal: 2, matches: 4, finalUpdate: true }]);
  });
});
