// Desktop IPC contract schema decoding, limits and endpoint permission rules (@workspace/desktop-contract).
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CHANNEL_PORT,
  CONTRACT_LIMITS,
  decodeEndpointParams,
  decodeEndpointResult,
  decodeNotificationTarget,
  decodeOpenTabOptions,
  decodeSpecParams,
  decodeViewPlace,
  endpointPermits,
  HOST_ENDPOINT_LIST,
  HOST_ENDPOINTS,
  inspectionRequest,
  type EndpointSpec,
} from '@workspace/desktop-contract';
import { viewPlaceSchema } from '@workspace/desktop-contract/contract/schema';
import { installPortSocket } from '@workspace/desktop-contract/portSocket';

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

  it('decodeViewPlace matches viewPlaceSchema.safeParse across edge cases and fuzz inputs', () => {
    expect(HOST_ENDPOINTS['browser.place'].decode).toBe(decodeViewPlace);
    expect(HOST_ENDPOINTS['vscode.place'].decode).toBe(decodeViewPlace);

    class PlaceBox {
      viewId = 'a|1';
      rect: null | { x: number; y: number; width: number; height: number } = null;
    }
    class RectBox {
      x = 1;
      y = 2;
      width = 3;
      height = 4;
    }

    const protoObj = JSON.parse('{"viewId":"v1","rect":null,"__proto__":{"polluted":1}}') as unknown;
    const protoRect = {
      viewId: 'v1',
      rect: JSON.parse('{"x":0,"y":0,"width":10,"height":10,"__proto__":{"polluted":1}}') as unknown,
    };
    const nonEnumTop = { viewId: 'v1', rect: null };
    Object.defineProperty(nonEnumTop, 'hidden', { value: 1, enumerable: false });
    const nonEnumRect = { x: 0, y: 0, width: 10, height: 10 };
    Object.defineProperty(nonEnumRect, 'hidden', { value: 1, enumerable: false });

    const cases: unknown[] = [
      null,
      undefined,
      0,
      'str',
      true,
      [],
      () => {},
      new Date(),
      new Map(),
      {},
      { viewId: 'v1' },
      { viewId: 'v1', rect: undefined },
      { viewId: '', rect: null },
      { viewId: 'bad id', rect: null },
      { viewId: 'a'.repeat(160), rect: null },
      { viewId: 'a'.repeat(161), rect: null },
      { viewId: 123, rect: null },
      { viewId: new String('v1'), rect: null },
      { viewId: 'a._:|/-09Z', rect: null },
      { viewId: 'v1', rect: null, extra: 1 },
      { viewId: 'v1', rect: null, extra: undefined },
      { viewId: '', rect: null, extra: 1 },
      protoObj,
      protoRect,
      nonEnumTop,
      { viewId: 'v1', rect: nonEnumRect },
      { viewId: 'v1', rect: null, [Symbol('s')]: 1 },
      Object.assign(Object.create(null), { viewId: 'v1', rect: null }),
      Object.assign(Object.create(null), {
        viewId: 'v1',
        rect: Object.assign(Object.create(null), { x: 1, y: 2, width: 3, height: 4 }),
      }),
      Object.create({ viewId: 'v1', rect: null }),
      Object.assign(Object.create({ extra: 1 }), { viewId: 'v1', rect: null }),
      { viewId: 'v1', rect: Object.create({ x: 0, y: 0, width: 1, height: 1 }) },
      { viewId: 'v1', rect: Object.assign(Object.create({ extra: 1 }), { x: 0, y: 0, width: 1, height: 1 }) },
      new PlaceBox(),
      { viewId: 'v1', rect: new RectBox() },
      Object.assign([], { viewId: 'v1', rect: null }),
      Object.assign(() => {}, { viewId: 'v1', rect: null }),
      Object.assign(new Date(), { viewId: 'v1', rect: null }),
      Object.assign(new Map(), { viewId: 'v1', rect: null }),
      { viewId: 'v1', rect: [] },
      { viewId: 'v1', rect: 'rect' },
      { viewId: 'v1', rect: { x: -0, y: -0, width: -0, height: 0 } },
      {
        viewId: 'v1',
        rect: {
          x: -CONTRACT_LIMITS.maxScreenCoord,
          y: CONTRACT_LIMITS.maxScreenCoord,
          width: 0,
          height: CONTRACT_LIMITS.maxViewDim,
        },
      },
      { viewId: 'v1', rect: { x: -CONTRACT_LIMITS.maxScreenCoord - 0.001, y: 0, width: 1, height: 1 } },
      { viewId: 'v1', rect: { x: CONTRACT_LIMITS.maxScreenCoord + 0.001, y: 0, width: 1, height: 1 } },
      { viewId: 'v1', rect: { x: 0, y: -CONTRACT_LIMITS.maxScreenCoord - 1, width: 1, height: 1 } },
      { viewId: 'v1', rect: { x: 0, y: CONTRACT_LIMITS.maxScreenCoord + 1, width: 1, height: 1 } },
      { viewId: 'v1', rect: { x: 0, y: 0, width: -Number.MIN_VALUE, height: 1 } },
      { viewId: 'v1', rect: { x: 0, y: 0, width: CONTRACT_LIMITS.maxViewDim + 0.001, height: 1 } },
      { viewId: 'v1', rect: { x: 0, y: 0, width: 1, height: -1 } },
      { viewId: 'v1', rect: { x: 0, y: 0, width: 1, height: CONTRACT_LIMITS.maxViewDim + 1 } },
      { viewId: 'v1', rect: { x: NaN, y: 0, width: 1, height: 1 } },
      { viewId: 'v1', rect: { x: Infinity, y: 0, width: 1, height: 1 } },
      { viewId: 'v1', rect: { x: -Infinity, y: 0, width: 1, height: 1 } },
      { viewId: 'v1', rect: { x: Number.MAX_VALUE, y: 0, width: 1, height: 1 } },
      { viewId: 'v1', rect: { x: new Number(0), y: 0, width: 1, height: 1 } },
      { viewId: 'v1', rect: { x: 0n, y: 0, width: 1, height: 1 } },
      { viewId: 'v1', rect: { x: 0, y: 0, width: 1, height: 1, extra: 1 } },
      { viewId: 'v1', rect: { x: 0, y: 0, width: 1, height: 1, extra: undefined } },
      { viewId: 'v1', rect: { x: 0, y: 0, width: -1, height: 1, extra: 1 }, topExtra: 1 },
    ];

    // Deterministic pseudo-random fuzz cases covering coordinates, dimensions, and stray keys.
    let seed = 0x12345678;
    const next = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 0x100000000;
    };
    const pool: unknown[] = [
      -1_500_000,
      -1_000_000,
      -0.5,
      -0,
      0,
      42.25,
      16_384,
      16_385,
      1_000_000,
      1_000_001,
      NaN,
      Infinity,
      -Infinity,
      '0',
      null,
      undefined,
    ];
    for (let i = 0; i < 200; i++) {
      const pick = () => pool[Math.floor(next() * pool.length)];
      const id = next() < 0.8 ? `view_${i}|p:1` : next() < 0.5 ? 'bad id!' : '';
      const rect = next() < 0.2 ? null : { x: pick(), y: pick(), width: pick(), height: pick(), ...(next() < 0.15 ? { z: 1 } : {}) };
      cases.push({ viewId: id, rect, ...(next() < 0.15 ? { extra: true } : {}) });
    }

    for (const input of cases) {
      const zod = viewPlaceSchema.safeParse(input);
      const fast = decodeViewPlace(input);
      expect(fast.ok).toBe(zod.success);
      if (zod.success && fast.ok) {
        expect(fast.value).toEqual(zod.data);
        expect(fast.value).not.toBe(input);
        if (zod.data.rect && fast.value.rect) {
          expect(fast.value.rect).not.toBe((input as { rect?: unknown }).rect);
          expect(Object.is(fast.value.rect.x, zod.data.rect.x)).toBe(true);
          expect(Object.is(fast.value.rect.width, zod.data.rect.width)).toBe(true);
        }
      } else if (!zod.success && !fast.ok) {
        expect(fast.reason).toBe(zod.error.issues[0]?.code ?? 'invalid');
      }
      expect(decodeEndpointParams('browser.place', input)).toEqual(fast);
      expect(decodeEndpointParams('vscode.place', input)).toEqual(fast);
      expect(decodeSpecParams(HOST_ENDPOINTS['browser.place'], input)).toEqual(fast);
    }

    // EndpointSpec.decode takes precedence over params.safeParse in decodeSpecParams.
    let customCalls = 0;
    const customSpec: EndpointSpec<string, void> = {
      name: 'test.fast',
      channel: 'desktop:test-fast',
      kind: 'send',
      windows: ['main'],
      modes: ['local'],
      params: HOST_ENDPOINTS['browser.goBack'].params,
      decode(raw) {
        customCalls++;
        return typeof raw === 'string' ? { ok: true, value: raw } : { ok: false, reason: 'custom' };
      },
    };
    expect(decodeSpecParams(customSpec, 'ok')).toEqual({ ok: true, value: 'ok' });
    expect(decodeSpecParams(customSpec, 42)).toEqual({ ok: false, reason: 'custom' });
    expect(customCalls).toBe(2);
  });
});

function packRawRecords(records: Array<{ aux: number; data: Uint8Array }>): Uint8Array {
  const total = records.reduce((n, r) => n + 5 + r.data.byteLength, 0);
  const b = new Uint8Array(total);
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let off = 0;
  for (const r of records) {
    b[off] = r.aux;
    view.setUint32(off + 1, r.data.byteLength, true);
    off += 5;
    b.set(r.data, off);
    off += r.data.byteLength;
  }
  return b;
}

describe('PortSocket raw batching and binary send', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  function setupPortSocket() {
    const ORIGIN = 'https://app.localhost';
    vi.stubGlobal(
      'CloseEvent',
      class extends Event {
        code: number;
        reason: string;
        wasClean: boolean;
        constructor(type: string, init: CloseEventInit = {}) {
          super(type, init);
          this.code = init.code ?? 1005;
          this.reason = init.reason ?? '';
          this.wasClean = init.wasClean ?? false;
        }
      },
    );
    const win = new EventTarget();
    vi.stubGlobal('location', { origin: ORIGIN, href: `${ORIGIN}/`, host: 'app.localhost', protocol: 'https:' });
    vi.stubGlobal('addEventListener', win.addEventListener.bind(win));

    const sent: Array<{ msg: unknown; transfer?: unknown[] }> = [];
    let closedCount = 0;
    const mockPort = Object.assign(new EventTarget(), {
      onmessage: null as ((ev: MessageEvent) => void) | null,
      postMessage(msg: unknown, transfer?: unknown[]) {
        sent.push({ msg, transfer });
      },
      close() {
        closedCount++;
      },
    });

    vi.stubGlobal('desktopChannels', {
      open() {
        queueMicrotask(() => {
          const ev = Object.assign(new Event('message'), {
            data: { [CHANNEL_PORT]: 'ch-1' },
            origin: ORIGIN,
            ports: [mockPort],
          });
          win.dispatchEvent(ev);
        });
        return 'ch-1';
      },
    });

    // Execute from serialized source alone to assert zero external closures/imports.
    const standalone = new Function(`return (${installPortSocket.toString()})`)() as typeof installPortSocket;
    const PortSocket = standalone(false)!;
    const ws = new PortSocket('wss://app.localhost/ws');
    return {
      ws,
      mockPort,
      sent,
      get closedCount() {
        return closedCount;
      },
      deliver(data: unknown) {
        mockPort.onmessage?.(new MessageEvent('message', { data }));
      },
    };
  }

  it('unpacks { t: "raw", b }, counts UTF-16 str.length for multibyte AUX_TEXT, and coalesces _ack()', async () => {
    vi.useFakeTimers();
    const enc = new TextEncoder();
    const { ws, sent, deliver } = setupPortSocket();
    ws.binaryType = 'arraybuffer';
    const events: string[] = [];
    const received: unknown[] = [];
    ws.onopen = () => events.push(`open:${ws.protocol}`);
    ws.onmessage = (e) => received.push(e.data);
    await Promise.resolve();

    const multibyte = '你好🚀'; // 10 UTF-8 bytes, 4 UTF-16 code units!
    const withBom = '\uFEFFhi'; // 5 UTF-8 bytes, 3 UTF-16 code units!
    const bin = new Uint8Array([9, 8, 7]);
    const batch = packRawRecords([
      { aux: 0, data: enc.encode(JSON.stringify({ t: 'open', protocol: 'p1' })) },
      { aux: 1, data: enc.encode(multibyte) },
      { aux: 1, data: enc.encode(withBom) },
      { aux: 1, data: new Uint8Array(0) },
      { aux: 2, data: bin },
    ]);

    deliver({ t: 'raw', b: batch });
    expect(events).toEqual(['open:p1']);
    expect(received.length).toBe(4);
    expect(received[0]).toBe(multibyte);
    expect(received[1]).toBe(withBom);
    expect(received[2]).toBe('');
    expect([...new Uint8Array(received[3] as ArrayBuffer)]).toEqual([9, 8, 7]);

    // Under ACK_BYTES: coalesced into one ACK on next turn with UTF-16 length (4 + 3 + 0 + 3 = 10, NOT 10 + 5 + 0 + 3 = 18!).
    expect(sent).toEqual([]);
    vi.advanceTimersByTime(0);
    expect(sent).toEqual([{ msg: { t: 'ack', n: multibyte.length + withBom.length + bin.byteLength }, transfer: undefined }]);

    // Over ACK_BYTES inside a raw batch: acks immediately mid-batch and coalesces trailing small frames.
    sent.length = 0;
    const big = new Uint8Array(65_536).fill(0xab);
    deliver({
      t: 'raw',
      b: packRawRecords([
        { aux: 2, data: big },
        { aux: 1, data: enc.encode('ok') },
      ]),
    });
    expect(sent).toEqual([{ msg: { t: 'ack', n: 65_536 }, transfer: undefined }]);
    vi.advanceTimersByTime(0);
    expect(sent).toEqual([
      { msg: { t: 'ack', n: 65_536 }, transfer: undefined },
      { msg: { t: 'ack', n: 2 }, transfer: undefined },
    ]);
  });

  it('stops unpacking remaining raw records after a mid-batch close without scheduling an ACK', async () => {
    vi.useFakeTimers();
    const enc = new TextEncoder();
    const { ws, sent, deliver } = setupPortSocket();
    const received: unknown[] = [];
    const closes: Array<[number, string, boolean]> = [];
    ws.onmessage = (e) => received.push(e.data);
    ws.onclose = (e) => closes.push([e.code, e.reason, e.wasClean]);
    await Promise.resolve();

    deliver({
      t: 'raw',
      b: packRawRecords([
        { aux: 0, data: enc.encode(JSON.stringify({ t: 'open', protocol: '' })) },
        { aux: 1, data: enc.encode('before-close') },
        { aux: 0, data: enc.encode(JSON.stringify({ t: 'close', code: 1000, reason: 'done' })) },
        { aux: 1, data: enc.encode('after-close-must-not-fire') },
      ]),
    });

    expect(received).toEqual(['before-close']);
    expect(closes).toEqual([[1000, 'done', true]]);
    expect(ws.readyState).toBe(ws.CLOSED);
    vi.runAllTimers();
    expect(sent).toEqual([]);
  });

  it('sends tight ArrayBuffers for views and Blobs without transfer lists (Electron MessagePortMain drops transferred ArrayBuffers to null)', async () => {
    const { ws, sent, deliver } = setupPortSocket();
    await Promise.resolve();
    deliver({ t: 'open', protocol: '' });

    // 1. Subarray view: slices to a tight ArrayBuffer without transferring it.
    const backing = new Uint8Array([1, 2, 3, 4, 5]);
    const sub = backing.subarray(1, 4);
    ws.send(sub);
    expect(sent.length).toBe(1);
    const viewCall = sent[0]!;
    expect(viewCall.msg).toBeInstanceOf(ArrayBuffer);
    expect(viewCall.msg).not.toBe(backing.buffer);
    expect([...new Uint8Array(viewCall.msg as ArrayBuffer)]).toEqual([2, 3, 4]);
    expect(viewCall.transfer).toBeUndefined();

    // 2. Full-buffer view: passes backing ArrayBuffer directly without extra slice or transfer list.
    const full = new Uint8Array([10, 20, 30]);
    ws.send(full);
    expect(sent.length).toBe(2);
    expect(sent[1]!.msg).toBe(full.buffer);
    expect(sent[1]!.transfer).toBeUndefined();

    // 3. Caller-owned ArrayBuffer: passed directly without transfer list.
    const owned = new Uint8Array([9, 8]).buffer;
    ws.send(owned);
    expect(sent.length).toBe(3);
    expect(sent[2]!.msg).toBe(owned);
    expect(sent[2]!.transfer).toBeUndefined();

    // 4. Blob: reads ArrayBuffer and posts without transfer list.
    ws.send(new Blob([new Uint8Array([6, 7])]));
    await vi.waitFor(() => expect(sent.length).toBe(4));
    expect(sent[3]!.msg).toBeInstanceOf(ArrayBuffer);
    expect([...new Uint8Array(sent[3]!.msg as ArrayBuffer)]).toEqual([6, 7]);
    expect(sent[3]!.transfer).toBeUndefined();
  });

  it('delivers zero-slice Uint8Array views in binaryViewMode, keeps Blob/ArrayBuffer exact, hides internals on replace=true, and tracks PortSocketStats', async () => {
    vi.useFakeTimers();
    const enc = new TextEncoder();
    const { ws, sent, deliver } = setupPortSocket();
    await Promise.resolve();

    type InternalSocket = WebSocket & {
      setBinaryViewMode?(enabled: boolean): void;
      getStats?(): {
        rawBatchesIn: number;
        dataFramesIn: number;
        dataBytesIn: number;
        ackFramesOut: number;
        ackImmediateCount: number;
        ackTimerCount: number;
        ackBytesOut: number;
        txFramesOut: number;
      };
    };
    const internal = ws as InternalSocket;
    expect(typeof internal.setBinaryViewMode).toBe('function');
    expect(typeof internal.getStats).toBe('function');

    const received: unknown[] = [];
    ws.onmessage = (e) => received.push(e.data);
    deliver({ t: 'open', protocol: '' });

    // 1. Default binaryType='blob' in raw batch delivers exact Blob without intermediate ArrayBuffer.slice.
    const batch1 = packRawRecords([{ aux: 2, data: new Uint8Array([11, 22, 33]) }]);
    deliver({ t: 'raw', b: batch1 });
    expect(received[0]).toBeInstanceOf(Blob);
    expect([...new Uint8Array(await (received[0] as Blob).arrayBuffer())]).toEqual([11, 22, 33]);

    // 2. Opt-in binaryViewMode delivers zero-slice Uint8Array subviews backed by the raw batch buffer!
    internal.setBinaryViewMode!(true);
    const batch2 = packRawRecords([
      { aux: 2, data: new Uint8Array([1, 2, 3, 4]) },
      { aux: 2, data: new Uint8Array([5, 6]) },
    ]);
    deliver({ t: 'raw', b: batch2 });
    const v1 = received[1] as Uint8Array;
    const v2 = received[2] as Uint8Array;
    expect(v1).toBeInstanceOf(Uint8Array);
    expect(v2).toBeInstanceOf(Uint8Array);
    expect(v1.buffer).toBe(batch2.buffer);
    expect(v2.buffer).toBe(batch2.buffer);
    expect([...v1]).toEqual([1, 2, 3, 4]);
    expect([...v2]).toEqual([5, 6]);

    // Also works for single-frame binary delivery without copying.
    const single = new Uint8Array([77, 88, 99]);
    deliver(single);
    expect(received[3]).toBe(single);

    // 3. Disabling binaryViewMode restores exact-sized ArrayBuffer delivery for binaryType='arraybuffer'.
    internal.setBinaryViewMode!(false);
    ws.binaryType = 'arraybuffer';
    deliver({ t: 'raw', b: packRawRecords([{ aux: 2, data: new Uint8Array([42, 43]) }]) });
    expect(received[4]).toBeInstanceOf(ArrayBuffer);
    expect([...new Uint8Array(received[4] as ArrayBuffer)]).toEqual([42, 43]);

    // 4. Stats counters reflect raw batches, frames, bytes, timer ACK, immediate ACK, and tx frames.
    vi.advanceTimersByTime(0); // flushes timer ACK for 3 + 4 + 2 + 3 + 2 = 14 bytes
    const big = new Uint8Array(65_536).fill(0xcd);
    deliver({
      t: 'raw',
      b: packRawRecords([
        { aux: 2, data: big },
        { aux: 1, data: enc.encode('hi') },
      ]),
    });
    vi.advanceTimersByTime(0); // flushes timer ACK for 'hi' (2 bytes)
    ws.send('tx-1');
    ws.send(new Uint8Array([1, 2]));
    const stats = internal.getStats!();
    expect(stats).toEqual({
      rawBatchesIn: 4,
      dataFramesIn: 7,
      dataBytesIn: 14 + 65_536 + 2,
      ackFramesOut: 3,
      ackImmediateCount: 1,
      ackTimerCount: 2,
      ackBytesOut: 14 + 65_536 + 2,
      txFramesOut: 2,
    });
    expect(sent.length).toBe(5); // 3 ACKs + 2 tx frames

    // 5. replace=true (VS Code shim) MUST NOT expose setBinaryViewMode or getStats!
    class NativeWs {
      constructor(public url: string) {}
    }
    vi.stubGlobal('WebSocket', NativeWs);
    const standalone = new Function(`return (${installPortSocket.toString()})`)() as typeof installPortSocket;
    expect(standalone(true)).toBeUndefined();
    const vsWs = new globalThis.WebSocket('wss://app.localhost/code') as unknown as Record<string, unknown>;
    expect('setBinaryViewMode' in vsWs).toBe(false);
    expect('getStats' in vsWs).toBe(false);
  });
});
