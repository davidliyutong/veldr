// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { QrScanner, decodeQrFromImageData, qrScanSupported } from '../ui/QrScanner.tsx';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('QrScanner Safari/WebKit compatibility', () => {
  const origMediaDevices = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices');
  const origBarcodeDetector = Object.getOwnPropertyDescriptor(globalThis, 'BarcodeDetector');

  afterEach(() => {
    if (origMediaDevices) Object.defineProperty(navigator, 'mediaDevices', origMediaDevices);
    else delete (navigator as { mediaDevices?: unknown }).mediaDevices;

    if (origBarcodeDetector) Object.defineProperty(globalThis, 'BarcodeDetector', origBarcodeDetector);
    else delete (globalThis as { BarcodeDetector?: unknown }).BarcodeDetector;
  });

  it('reports camera QR scanning supported whenever getUserMedia is available, even without BarcodeDetector (iOS Safari / Firefox)', () => {
    delete (globalThis as { BarcodeDetector?: unknown }).BarcodeDetector;
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia: async () => ({ getTracks: () => [] }) },
    });
    expect(qrScanSupported()).toBe(true);
  });

  it('reports unsupported when mediaDevices.getUserMedia is absent', () => {
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: undefined,
    });
    expect(qrScanSupported()).toBe(false);
  });

  it('decodeQrFromImageData returns null gracefully on blank or empty frames', () => {
    expect(decodeQrFromImageData(new Uint8ClampedArray(0), 0, 0)).toBeNull();
    expect(decodeQrFromImageData(new Uint8ClampedArray(64 * 64 * 4).fill(255), 64, 64)).toBeNull();
  });

  it('pauses 200ms frame scanning while document is hidden and wakes immediately on visibilitychange', async () => {
    vi.useFakeTimers();
    const origVis = Object.getOwnPropertyDescriptor(document, 'visibilityState');
    const origPlay = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'play');
    let vis: DocumentVisibilityState = 'visible';
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => vis });
    Object.defineProperty(HTMLMediaElement.prototype, 'play', { configurable: true, value: async () => {} });

    let detectCalls = 0;
    let nextValue = '';
    let trackStopped = false;
    (globalThis as { BarcodeDetector?: unknown }).BarcodeDetector = class {
      static async getSupportedFormats() {
        return ['qr_code'];
      }
      async detect() {
        detectCalls++;
        return nextValue ? [{ rawValue: nextValue }] : [];
      }
    };
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: async () => ({
          getTracks: () => [{ stop: () => void (trackStopped = true) }],
        }),
      },
    });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    const results: string[] = [];
    try {
      await act(async () => {
        root.render(createElement(QrScanner, { onResult: (v) => results.push(v) }));
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(detectCalls).toBe(1);

      // Hide document -> zero scans fire across 2 seconds (10 intervals).
      vis = 'hidden';
      act(() => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
      });
      expect(detectCalls).toBe(1);

      // Show document -> wakes immediately without waiting 200ms and delivers QR result.
      nextValue = 'veldr-pair:test-code';
      vis = 'visible';
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'));
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(detectCalls).toBe(2);
      expect(results).toEqual(['veldr-pair:test-code']);
      expect(trackStopped).toBe(true);
    } finally {
      act(() => root.unmount());
      host.remove();
      if (origVis) Object.defineProperty(document, 'visibilityState', origVis);
      else delete (document as { visibilityState?: unknown }).visibilityState;
      if (origPlay) Object.defineProperty(HTMLMediaElement.prototype, 'play', origPlay);
      else delete (HTMLMediaElement.prototype as { play?: unknown }).play;
      vi.useRealTimers();
    }
  });
});
