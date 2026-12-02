// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { decodeQrFromImageData, qrScanSupported } from '../ui/QrScanner.tsx';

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
});
