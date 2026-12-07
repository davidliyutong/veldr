// Scanning the Hub's pairing QR code with the camera: a chunk of its own
// (jsqr), loaded when the pairing page first scans.
//
// Uses the native Shape Detection API (`BarcodeDetector`) when available and
// falls back to pure-JS `jsqr` decoding over an offscreen canvas so camera QR
// scanning works across iOS/iPadOS Safari, macOS Safari, Firefox, and Chrome.
import { useEffect, useRef, useState } from 'react';
import jsQR from 'jsqr';
import { t } from '../i18n/index.ts';
import { qrScanSupported } from './qrSupport.ts';
import './qrScanner.css';

interface DetectedBarcode {
  readonly rawValue: string;
}

interface BarcodeDetectorLike {
  detect(source: HTMLVideoElement): Promise<readonly DetectedBarcode[]>;
}

interface BarcodeDetectorConstructor {
  new (opts?: { readonly formats?: readonly string[] }): BarcodeDetectorLike;
  getSupportedFormats?: () => Promise<readonly string[]>;
}

/** How often a video frame is inspected for a QR code. */
const SCAN_INTERVAL_MS = 200;
/** Cap offscreen decode canvas dimension so dense pairing QRs stay crisp while decoding fast on mobile. */
const MAX_SCAN_DIMENSION = 960;

const barcodeDetector = (): BarcodeDetectorConstructor | undefined =>
  (globalThis as { BarcodeDetector?: BarcodeDetectorConstructor }).BarcodeDetector;

export { qrScanSupported };

async function createNativeQrDetector(): Promise<BarcodeDetectorLike | null> {
  const Detector = barcodeDetector();
  if (typeof Detector !== 'function') return null;
  try {
    if (typeof Detector.getSupportedFormats === 'function') {
      const formats = await Detector.getSupportedFormats();
      if (!formats.includes('qr_code')) return null;
    }
    return new Detector({ formats: ['qr_code'] });
  } catch {
    return null;
  }
}

async function openCameraStream(): Promise<MediaStream> {
  try {
    return await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: 'environment' } },
      audio: false,
    });
  } catch (err) {
    if (err instanceof DOMException && (err.name === 'OverconstrainedError' || err.name === 'NotFoundError')) {
      return navigator.mediaDevices.getUserMedia({ video: true, audio: false });
    }
    throw err;
  }
}

/** Decodes a QR code from an RGBA image buffer using pure-JS `jsqr` (works on Safari/Firefox without BarcodeDetector). */
export function decodeQrFromImageData(data: Uint8ClampedArray, width: number, height: number): string | null {
  if (width <= 0 || height <= 0) return null;
  const decoded = jsQR(data, width, height, { inversionAttempts: 'attemptBoth' });
  return decoded?.data ? decoded.data : null;
}

function decodeQrFromCanvas(video: HTMLVideoElement, canvas: HTMLCanvasElement): string | null {
  if (video.readyState < 2 || video.videoWidth <= 0 || video.videoHeight <= 0) return null;
  const maxSide = Math.max(video.videoWidth, video.videoHeight);
  const scale = maxSide > MAX_SCAN_DIMENSION ? MAX_SCAN_DIMENSION / maxSide : 1;
  const width = Math.max(1, Math.round(video.videoWidth * scale));
  const height = Math.max(1, Math.round(video.videoHeight * scale));
  if (canvas.width !== width) canvas.width = width;
  if (canvas.height !== height) canvas.height = height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;
  ctx.drawImage(video, 0, 0, width, height);
  const frame = ctx.getImageData(0, 0, width, height);
  return decodeQrFromImageData(frame.data, width, height);
}

export interface QrScannerProps {
  /** The first QR code's text; the camera is stopped by then. */
  readonly onResult: (text: string) => void;
}

/** The camera's view while it looks for a QR code. The camera stops when a
 * code is found or the scanner is unmounted. */
export function QrScanner({ onResult }: QrScannerProps) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const resultRef = useRef(onResult);
  resultRef.current = onResult;
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let stopped = false;
    let inFlight = false;
    let stream: MediaStream | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let tickFn: (() => Promise<void>) | undefined;
    const isHidden = () => typeof document !== 'undefined' && document.visibilityState === 'hidden';
    const clearTimer = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    };
    const onVis = () => {
      if (stopped) return;
      if (isHidden()) {
        clearTimer();
      } else if (tickFn) {
        void videoRef.current?.play().catch(() => {});
        if (!inFlight && timer === undefined) {
          void tickFn();
        }
      }
    };
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVis);
    }
    const stop = () => {
      stopped = true;
      clearTimer();
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVis);
      }
      for (const track of stream?.getTracks() ?? []) track.stop();
      stream = null;
      const video = videoRef.current;
      if (video && video.srcObject) {
        video.srcObject = null;
      }
    };

    void (async () => {
      try {
        if (!qrScanSupported()) throw new Error('Camera API is unavailable');
        const [nativeDetector, mediaStream] = await Promise.all([createNativeQrDetector(), openCameraStream()]);
        stream = mediaStream;
        const video = videoRef.current;
        if (stopped || !video) {
          stop();
          return;
        }
        video.muted = true;
        video.playsInline = true;
        video.srcObject = stream;
        await video.play();

        const canvas = document.createElement('canvas');
        const tick = async () => {
          if (stopped || inFlight || isHidden()) {
            if (isHidden()) clearTimer();
            return;
          }
          inFlight = true;
          clearTimer();
          try {
            let value: string | null = null;
            if (nativeDetector) {
              try {
                const hit = (await nativeDetector.detect(video)).find((code) => code.rawValue);
                if (hit?.rawValue) value = hit.rawValue;
              } catch {
                // Fall back to canvas decoding below on transient native detector errors.
              }
            }
            if (!value && !stopped && !isHidden()) {
              value = decodeQrFromCanvas(video, canvas);
            }
            if (value && !stopped) {
              stop();
              resultRef.current(value);
              return;
            }
          } catch {
            // A frame that cannot be read yet; the next one may.
          } finally {
            inFlight = false;
          }
          if (!stopped && !isHidden()) {
            timer = setTimeout(() => {
              timer = undefined;
              void tick();
            }, SCAN_INTERVAL_MS);
          }
        };
        tickFn = tick;
        if (!isHidden()) {
          void tick();
        }
      } catch {
        stop();
        setError(t('pair.scanUnavailable'));
      }
    })();
    return stop;
  }, []);

  return (
    <div className="qr-scanner">
      {error ? (
        <p className="qr-scanner-note error" role="alert">
          {error}
        </p>
      ) : (
        <>
          <video ref={videoRef} className="qr-video" muted playsInline autoPlay />
          <p className="qr-scanner-note">{t('pair.scanHint')}</p>
        </>
      )}
    </div>
  );
}
