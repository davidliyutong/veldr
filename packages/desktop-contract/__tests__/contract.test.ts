// Desktop IPC contract schema decoding, limits and endpoint permission rules (@workspace/desktop-contract).
import { describe, expect, it } from 'vitest';
import {
  CONTRACT_LIMITS,
  decodeEndpointParams,
  decodeEndpointResult,
  decodeNotificationTarget,
  decodeOpenTabOptions,
  endpointPermits,
  HOST_ENDPOINT_LIST,
  HOST_ENDPOINTS,
  inspectionRequest,
} from '@workspace/desktop-contract';

describe('@workspace/desktop-contract', () => {
  it('accepts only valid close answers and integer unsaved counts', () => {
    for (const answer of ['asking', 'close', 'stay']) expect(decodeEndpointParams('closeConfirm.answer', answer).ok).toBe(true);
    for (const bad of ['', 'quit', 1, null, undefined, {}]) expect(decodeEndpointParams('closeConfirm.answer', bad).ok).toBe(false);
    for (const bad of [-1, 1.5, '3', NaN, null]) expect(decodeEndpointParams('closeConfirm.setUnsaved', bad).ok).toBe(false);
    expect(decodeEndpointParams('closeConfirm.setUnsaved', 0)).toEqual({ ok: true, value: 0 });
  });

  it('clamps detached window requests in non-strict mode without accepting malformed identifiers', () => {
    for (const bad of [null, { m: '', pane: 't1' }, { m: 'local', pane: 'bad pane' }, { m: 'local?x=1', pane: 't1' }]) {
      expect(decodeOpenTabOptions(bad, false)).toBeUndefined();
    }
    const view = { m: 'local', pane: 'view:abc-123' };
    expect(decodeOpenTabOptions(view, false)).toEqual(view);
    expect(
      decodeOpenTabOptions({ m: 'ssh-1', pane: 'code:c1', x: 120.4, y: -50.6, width: 100, height: 9999, title: '  README.md  ' }, false),
    ).toEqual({ m: 'ssh-1', pane: 'code:c1', x: 120, y: -51, width: CONTRACT_LIMITS.minTabWidth, height: 2160, title: 'README.md' });
  });

  it('copies valid notification targets and rejects unexpected keys for each kind', () => {
    for (const target of [
      { kind: 'pane', machine: 'm1', pane: 't1' },
      { kind: 'chat', machine: 'm1', chat: 'c123', agent: 'claude' },
      { kind: 'chat', machine: 'm1', chat: 'c123' },
      { kind: 'panel', panel: 'usage' },
    ]) {
      const decoded = decodeNotificationTarget(target);
      expect(decoded).toEqual(target);
      expect(decoded).not.toBe(target);
    }
    for (const bad of [
      null,
      'pane',
      { kind: 'pane', machine: '', pane: 't1' },
      { kind: 'pane', machine: 'm1', pane: 't1', extra: 1 },
      { kind: 'pane', machine: 'm\n1', pane: 't1' },
      { kind: 'chat', machine: 'm1', chat: '' },
      { kind: 'chat', machine: 'm1', chat: 'c1', extra: 1 },
      { kind: 'chat', machine: 'm1', chat: 'c1', agent: '   ' },
      { kind: 'panel', panel: '' },
      { kind: 'panel', panel: 'usage', extra: 1 },
    ]) {
      expect(decodeNotificationTarget(bad)).toBeUndefined();
    }
  });

  it('validates endpoint permissions, limits and result schemas', () => {
    expect(HOST_ENDPOINT_LIST.length).toBeGreaterThanOrEqual(30);
    expect(endpointPermits(HOST_ENDPOINTS['folderQueue.wanted'], 'main', 'local', 'darwin')).toBe(true);
    expect(endpointPermits(HOST_ENDPOINTS['folderQueue.wanted'], 'main', 'remote', 'darwin')).toBe(false);
    expect(decodeEndpointParams('closeConfirm.setUnsaved', CONTRACT_LIMITS.maxUnsavedCount).ok).toBe(true);
    expect(decodeEndpointParams('closeConfirm.setUnsaved', CONTRACT_LIMITS.maxUnsavedCount + 1).ok).toBe(false);
    expect(decodeEndpointResult('vault.available', 'touchid')).toEqual({
      ok: true,
      value: 'touchid',
    });
    expect(decodeEndpointResult('vault.available', 'bogus').ok).toBe(false);
  });

  it('decodes Web App ids on browser views and detected Web App icons (raster data: URLs of at most 32 KiB only)', () => {
    const png = `data:image/png;base64,${btoa(String.fromCharCode(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a))}`;
    expect(
      decodeEndpointParams('browser.create', {
        viewId: 'v',
        url: 'https://a.example.com/',
        isApp: true,
        app: 'chat',
      }),
    ).toEqual({
      ok: true,
      value: {
        viewId: 'v',
        url: 'https://a.example.com/',
        isApp: true,
        app: 'chat',
      },
    });
    expect(
      decodeEndpointParams('browser.create', {
        viewId: 'v',
        url: 'https://a.example.com/',
        app: '../x',
      }).ok,
    ).toBe(false);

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
    expect(
      decodeEndpointParams('profiles.appIcon', {
        app: 'chat',
        icon: png,
        extra: 1,
      }).ok,
    ).toBe(false);
    expect(
      decodeEndpointResult('profiles.appIcons', {
        icons: [{ app: 'chat', icon: png }],
      }).ok,
    ).toBe(true);
    const tooMany = Array.from({ length: CONTRACT_LIMITS.maxWebApps + 1 }, (_, i) => ({ app: `a${i}`, icon: png }));
    expect(decodeEndpointResult('profiles.appIcons', { icons: tooMany }).ok).toBe(false);
    expect(HOST_ENDPOINTS['profiles.appIcons'].fallback).toEqual({ icons: [] });
  });

  it('validates browser.findInPage, browser.stopFindInPage, and browser.foundInPage contract schemas', () => {
    expect(
      decodeEndpointParams('browser.findInPage', {
        viewId: 'a|p1',
        text: 'hello',
        forward: true,
        findNext: false,
        matchCase: true,
      }),
    ).toEqual({
      ok: true,
      value: {
        viewId: 'a|p1',
        text: 'hello',
        forward: true,
        findNext: false,
        matchCase: true,
      },
    });
    expect(decodeEndpointParams('browser.findInPage', { viewId: 'a|p1', text: '' }).ok).toBe(false);
    expect(
      decodeEndpointParams('browser.findInPage', {
        viewId: 'a|p1',
        text: 'a'.repeat(CONTRACT_LIMITS.maxFindTextLen + 1),
      }).ok,
    ).toBe(false);
    expect(
      decodeEndpointParams('browser.findInPage', {
        viewId: 'a|p1',
        text: 'bad\ntext',
      }).ok,
    ).toBe(false);
    expect(
      decodeEndpointParams('browser.findInPage', {
        viewId: 'a|p1',
        text: 'ok',
        extra: 1,
      }).ok,
    ).toBe(false);

    expect(decodeEndpointParams('browser.stopFindInPage', { viewId: 'a|p1' })).toEqual({ ok: true, value: { viewId: 'a|p1' } });
    expect(
      decodeEndpointParams('browser.stopFindInPage', {
        viewId: 'a|p1',
        action: 'keepSelection',
      }),
    ).toEqual({
      ok: true,
      value: { viewId: 'a|p1', action: 'keepSelection' },
    });
    expect(
      decodeEndpointParams('browser.stopFindInPage', {
        viewId: 'a|p1',
        action: 'bogus',
      }).ok,
    ).toBe(false);

    expect(
      decodeEndpointParams('browser.foundInPage', {
        viewId: 'a|p1',
        activeMatchOrdinal: 1,
        matches: 3,
        finalUpdate: true,
      }),
    ).toEqual({
      ok: true,
      value: {
        viewId: 'a|p1',
        activeMatchOrdinal: 1,
        matches: 3,
        finalUpdate: true,
      },
    });
    expect(
      decodeEndpointParams('browser.foundInPage', {
        viewId: 'a|p1',
        activeMatchOrdinal: -1,
        matches: 3,
        finalUpdate: true,
      }).ok,
    ).toBe(false);
  });

  it('keeps plugin inspection endpoints out of core HOST_ENDPOINTS and validates strict plugins.apply payload', () => {
    expect('inspection.allow' in HOST_ENDPOINTS).toBe(false);
    expect('inspection.offer' in HOST_ENDPOINTS).toBe(false);
    expect('inspection.next' in HOST_ENDPOINTS).toBe(false);
    expect('inspection.stop' in HOST_ENDPOINTS).toBe(false);
    expect('inspection.claimAction' in HOST_ENDPOINTS).toBe(false);
    const target = {
      window: '01234567-89ab-4def-a123-456789abcdef',
      revision: 1,
    };
    expect(
      inspectionRequest({
        op: 'plugins.apply',
        ...target,
        plugin: { id: 'files', enabled: false },
      }),
    ).toBe(true);
    expect(
      inspectionRequest({
        op: 'plugins.apply',
        ...target,
        plugin: { id: 'gui', enabled: null, scope: 'machine' },
      }),
    ).toBe(true);
    expect(inspectionRequest({ op: 'plugins.apply', ...target })).toBe(false);
    expect(
      inspectionRequest({
        op: 'plugins.apply',
        ...target,
        plugin: { id: 'gui', enabled: null },
      }),
    ).toBe(false);
  });
});
