// A WebSocket over a MessagePort: what a channel of the desktop app to its
// hub (DesktopChannels in ../shell.ts) is to code that would open a
// WebSocket. transport.ts makes them for the web UI; the desktop app's
// preload installs the same into VS Code's frames in place of WebSocket
// for the hub's own address. The preload hands this function to
// contextBridge.executeInMainWorld, which runs its source in the page:
// it references nothing outside its body (its constants are written out;
// the tests check them against shell.ts and the bridge,
// backend/shared/proto/hublink/bridgewire.ts, whose frames it speaks).

/** Lightweight zero-allocation traffic counters exposed on internal PortSocket
 * instances (never on the `replace=true` VS Code WebSocket shim). */
export interface PortSocketStats {
  rawBatchesIn: number;
  dataFramesIn: number;
  dataBytesIn: number;
  ackFramesOut: number;
  ackImmediateCount: number;
  ackTimerCount: number;
  ackBytesOut: number;
  txFramesOut: number;
}

/** What installPortSocket gives the web UI: WebSocket's constructor. */
export type PortSocketClass = new (url: string | URL, protocols?: string | string[]) => WebSocket;

/** Installs the PortSocket of this window once desktopChannels is there
 * (undefined otherwise). replace puts it in place of WebSocket for
 * ws(s) URLs of the page's own host (VS Code's frames) and returns
 * nothing; otherwise it returns the class. */
export function installPortSocket(replace: boolean): PortSocketClass | undefined {
  /** CHANNEL_PORT of shell.ts. */
  const KEY = 'desktopChannelPort';
  /** The bridge's ACK_BYTES, ABNORMAL and AUX_* tags. */
  const ACK_BYTES = 65536;
  const ABNORMAL = 1006;
  const AUX_JSON = 0;
  const AUX_TEXT = 1;
  const AUX_BYTES = 2;
  const CONNECTING = 0;
  const OPEN = 1;
  const CLOSING = 2;
  const CLOSED = 3;
  const dec = new TextDecoder('utf-8', { ignoreBOM: true });

  type Channels = { open(path: string, protocols: string[]): string };
  const g = globalThis as unknown as typeof globalThis & { desktopChannels?: Channels };
  const channels = g.desktopChannels;
  if (!channels) return undefined;
  const Native = g.WebSocket;
  const pending = new Map<string, PortSocket>();

  g.addEventListener(
    'message',
    (ev: MessageEvent) => {
      const d = ev.data as Record<string, unknown> | null;
      if (ev.origin !== g.location.origin || typeof d !== 'object' || d === null || typeof d[KEY] !== 'string') return;
      const s = pending.get(d[KEY] as string);
      if (!s) return;
      ev.stopImmediatePropagation();
      pending.delete(d[KEY] as string);
      if (ev.ports[0]) s._attach(ev.ports[0]);
      else s._ended(ABNORMAL, '', false);
    },
    true,
  );

  type Handler = ((this: PortSocket, ev: Event) => unknown) | null;

  class PortSocket extends EventTarget {
    readonly url: string;
    readyState: number;
    binaryType: BinaryType;
    readonly bufferedAmount: number;
    readonly extensions: string;
    protocol: string;
    onopen: Handler;
    onmessage: Handler;
    onerror: Handler;
    onclose: Handler;
    _port: MessagePort | null;
    _unacked: number;
    _ackTimer: ReturnType<typeof setTimeout> | undefined;
    _closing: { code: number; reason: string } | null;
    _binaryViewMode: boolean;
    _stats: PortSocketStats;

    constructor(url: string | URL, protocols?: string | string[]) {
      super();
      const u = new URL(String(url), g.location.href);
      this.url = u.href;
      this.readyState = CONNECTING;
      this.binaryType = 'blob';
      this.bufferedAmount = 0;
      this.extensions = '';
      this.protocol = '';
      this.onopen = null;
      this.onmessage = null;
      this.onerror = null;
      this.onclose = null;
      this._port = null;
      this._unacked = 0;
      this._ackTimer = undefined;
      this._closing = null;
      this._binaryViewMode = false;
      this._stats = {
        rawBatchesIn: 0,
        dataFramesIn: 0,
        dataBytesIn: 0,
        ackFramesOut: 0,
        ackImmediateCount: 0,
        ackTimerCount: 0,
        ackBytesOut: 0,
        txFramesOut: 0,
      };
      const list = protocols === undefined ? [] : Array.isArray(protocols) ? protocols : [protocols];
      pending.set(channels!.open(u.pathname + u.search, list.map(String)), this);
    }

    get CONNECTING() {
      return CONNECTING;
    }
    get OPEN() {
      return OPEN;
    }
    get CLOSING() {
      return CLOSING;
    }
    get CLOSED() {
      return CLOSED;
    }

    _fire(ev: Event): void {
      const h = (this as unknown as Record<string, Handler>)['on' + ev.type];
      if (typeof h === 'function') {
        try {
          h.call(this, ev);
        } catch (e) {
          setTimeout(() => {
            throw e;
          });
        }
      }
      this.dispatchEvent(ev);
    }

    _attach(port: MessagePort): void {
      this._port = port;
      port.addEventListener('close', () => this._ended(ABNORMAL, '', false));
      port.onmessage = (e) => this._receive(e.data);
      if (this._closing) port.postMessage({ t: 'close', code: this._closing.code, reason: this._closing.reason });
    }

    _control(m: { t?: unknown; code?: unknown; reason?: unknown; protocol?: unknown } | null): void {
      if (m?.t === 'open' && this.readyState === CONNECTING) {
        this.readyState = OPEN;
        this.protocol = typeof m.protocol === 'string' ? m.protocol : '';
        this._fire(new Event('open'));
      } else if (m?.t === 'close') {
        const code = typeof m.code === 'number' ? m.code : 1005;
        this._ended(code, typeof m.reason === 'string' ? m.reason : '', code !== ABNORMAL);
      }
    }

    _receive(d: unknown): void {
      if (this.readyState === CLOSED) return;
      if (typeof d === 'string' || d instanceof ArrayBuffer || ArrayBuffer.isView(d)) {
        let data: string | ArrayBuffer | Uint8Array | Blob;
        if (typeof d === 'string') {
          data = d;
        } else if (this._binaryViewMode) {
          data =
            d instanceof Uint8Array
              ? d
              : d instanceof ArrayBuffer
                ? new Uint8Array(d)
                : new Uint8Array(d.buffer, d.byteOffset, d.byteLength);
        } else if (this.binaryType === 'arraybuffer') {
          const v = d instanceof ArrayBuffer ? new Uint8Array(d) : new Uint8Array(d.buffer, d.byteOffset, d.byteLength);
          data = v.byteOffset === 0 && v.byteLength === v.buffer.byteLength ? (v.buffer as ArrayBuffer) : v.slice().buffer;
        } else {
          data = new Blob([d instanceof ArrayBuffer ? d : new Uint8Array(d.buffer as ArrayBuffer, d.byteOffset, d.byteLength)]);
        }
        const size = typeof d === 'string' ? d.length : d.byteLength;
        this._stats.dataFramesIn++;
        this._stats.dataBytesIn += size;
        this._unacked += size;
        if (this._unacked >= ACK_BYTES) this._ack(true);
        else if (this._ackTimer === undefined) this._ackTimer = setTimeout(() => this._ack(false), 0);
        this._fire(new MessageEvent('message', { data, origin: g.location.origin }));
        return;
      }
      const m = d as { t?: unknown; b?: unknown; code?: unknown; reason?: unknown; protocol?: unknown } | null;
      if (m?.t === 'raw') {
        const raw = m.b;
        const b =
          raw instanceof ArrayBuffer
            ? new Uint8Array(raw)
            : ArrayBuffer.isView(raw)
              ? new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
              : null;
        if (!b) return;
        this._stats.rawBatchesIn++;
        const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
        let off = 0;
        const end = b.byteLength;
        while (off + 5 <= end) {
          if (this.readyState === CLOSED) break;
          const aux = b[off]!;
          const len = view.getUint32(off + 1, true);
          off += 5;
          if (off + len > end) break;
          if (aux === AUX_TEXT) {
            const str = dec.decode(b.subarray(off, off + len));
            off += len;
            this._stats.dataFramesIn++;
            this._stats.dataBytesIn += str.length;
            this._unacked += str.length;
            if (this._unacked >= ACK_BYTES) this._ack(true);
            this._fire(new MessageEvent('message', { data: str, origin: g.location.origin }));
          } else if (aux === AUX_BYTES) {
            let data: ArrayBuffer | Uint8Array | Blob;
            if (this._binaryViewMode) {
              data = b.subarray(off, off + len);
            } else if (this.binaryType === 'arraybuffer') {
              data = (b.buffer as ArrayBuffer).slice(b.byteOffset + off, b.byteOffset + off + len);
            } else {
              data = new Blob([new Uint8Array(b.buffer as ArrayBuffer, b.byteOffset + off, len)]);
            }
            off += len;
            this._stats.dataFramesIn++;
            this._stats.dataBytesIn += len;
            this._unacked += len;
            if (this._unacked >= ACK_BYTES) this._ack(true);
            this._fire(new MessageEvent('message', { data, origin: g.location.origin }));
          } else if (aux === AUX_JSON) {
            let ctrl: { t?: unknown; code?: unknown; reason?: unknown; protocol?: unknown } | null = null;
            try {
              ctrl = JSON.parse(dec.decode(b.subarray(off, off + len))) as {
                t?: unknown;
                code?: unknown;
                reason?: unknown;
                protocol?: unknown;
              } | null;
            } catch {
              ctrl = null;
            }
            off += len;
            this._control(ctrl);
          } else {
            off += len;
          }
        }
        if (this.readyState !== CLOSED && this._unacked > 0) {
          if (this._unacked >= ACK_BYTES) this._ack(true);
          else if (this._ackTimer === undefined) this._ackTimer = setTimeout(() => this._ack(false), 0);
        }
        return;
      }
      this._control(m);
    }

    _ack(immediate: boolean): void {
      clearTimeout(this._ackTimer);
      this._ackTimer = undefined;
      if (this._unacked > 0 && this._port && this.readyState !== CLOSED) {
        const n = this._unacked;
        this._stats.ackFramesOut++;
        if (immediate) this._stats.ackImmediateCount++;
        else this._stats.ackTimerCount++;
        this._stats.ackBytesOut += n;
        this._port.postMessage({ t: 'ack', n });
      }
      this._unacked = 0;
    }

    _ended(code: number, reason: string, clean: boolean): void {
      if (this.readyState === CLOSED) return;
      this.readyState = CLOSED;
      clearTimeout(this._ackTimer);
      if (!clean) this._fire(new Event('error'));
      this._fire(new CloseEvent('close', { code, reason, wasClean: clean }));
      this._port?.close();
    }

    send(data: string | ArrayBufferLike | Blob | ArrayBufferView): void {
      if (this.readyState === CONNECTING)
        throw new DOMException("Failed to execute 'send' on 'WebSocket': Still in CONNECTING state.", 'InvalidStateError');
      const port = this._port;
      if (this.readyState !== OPEN || !port) return;
      // Electron's MessagePortMain only transfers MessagePorts, not ArrayBuffers:
      // passing an ArrayBuffer in the transfer list delivers `null` in Main.
      if (typeof data === 'string' || data instanceof ArrayBuffer) {
        this._stats.txFramesOut++;
        port.postMessage(data);
      } else if (ArrayBuffer.isView(data)) {
        const u8 = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
        const ab =
          u8.buffer instanceof ArrayBuffer && u8.byteOffset === 0 && u8.byteLength === u8.buffer.byteLength ? u8.buffer : u8.slice().buffer;
        this._stats.txFramesOut++;
        port.postMessage(ab);
      } else if (data instanceof Blob) {
        void data.arrayBuffer().then((ab) => {
          if (this.readyState !== OPEN) return;
          this._stats.txFramesOut++;
          port.postMessage(ab);
        });
      } else {
        this._stats.txFramesOut++;
        port.postMessage(String(data));
      }
    }

    close(code?: number, reason?: string): void {
      if (this.readyState === CLOSING || this.readyState === CLOSED) return;
      this.readyState = CLOSING;
      this._closing = { code: code ?? 1000, reason: reason ?? '' };
      this._port?.postMessage({ t: 'close', code: this._closing.code, reason: this._closing.reason });
    }
  }
  for (const [k, v] of [
    ['CONNECTING', CONNECTING],
    ['OPEN', OPEN],
    ['CLOSING', CLOSING],
    ['CLOSED', CLOSED],
  ] as const)
    Object.defineProperty(PortSocket, k, { value: v });

  if (!replace) {
    // Internal opt-ins for first-party consumers (e.g. TermConnection zero-slice
    // Uint8Array subview delivery & ACK measurement): never exposed to VS Code's
    // `replace=true` WebSocket shim.
    Object.defineProperty(PortSocket.prototype, 'setBinaryViewMode', {
      value(this: PortSocket, enabled: boolean) {
        this._binaryViewMode = Boolean(enabled);
      },
      configurable: true,
    });
    Object.defineProperty(PortSocket.prototype, 'getStats', {
      value(this: PortSocket): PortSocketStats {
        return { ...this._stats };
      },
      configurable: true,
    });
    return PortSocket as unknown as PortSocketClass;
  }

  // VS Code's frames: WebSockets to the page's own host are channels; any
  // other address is a WebSocket of the network.
  function WebSocket(this: unknown, url: string | URL, protocols?: string | string[]): unknown {
    if (!new.target) throw new TypeError("Failed to construct 'WebSocket': Please use the 'new' operator");
    let u: URL;
    try {
      u = new URL(String(url), g.location.href);
    } catch {
      return new Native(url, protocols);
    }
    if ((u.protocol === 'ws:' || u.protocol === 'wss:') && u.host === g.location.host) return new PortSocket(u.href, protocols);
    return protocols === undefined ? new Native(url) : new Native(url, protocols);
  }
  WebSocket.prototype = PortSocket.prototype;
  for (const [k, v] of [
    ['CONNECTING', CONNECTING],
    ['OPEN', OPEN],
    ['CLOSING', CLOSING],
    ['CLOSED', CLOSED],
  ] as const)
    Object.defineProperty(WebSocket, k, { value: v });
  g.WebSocket = WebSocket as unknown as typeof Native;
  return undefined;
}
