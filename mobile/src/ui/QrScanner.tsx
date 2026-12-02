// Scanning the Hub's pairing QR code with the camera, where the browser has
// the Shape Detection API's BarcodeDetector; elsewhere the Hubs view offers
// only pasting the pairing text.
import { useEffect, useRef, useState } from 'react';
import { t } from '../i18n/index.ts';

interface DetectedBarcode {
  readonly rawValue: string;
}

interface BarcodeDetectorLike {
  detect(source: HTMLVideoElement): Promise<readonly DetectedBarcode[]>;
}

type BarcodeDetectorConstructor = new (opts?: { readonly formats?: readonly string[] }) => BarcodeDetectorLike;

/** How often a video frame is looked at for a QR code. */
const SCAN_INTERVAL_MS = 250;

const barcodeDetector = (): BarcodeDetectorConstructor | undefined =>
  (globalThis as { BarcodeDetector?: BarcodeDetectorConstructor }).BarcodeDetector;

/** Whether this browser can scan a QR code with the camera. */
export function qrScanSupported(): boolean {
  return typeof barcodeDetector() === 'function' && typeof navigator !== 'undefined' && !!navigator.mediaDevices?.getUserMedia;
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
    const Detector = barcodeDetector();
    let stopped = false;
    let stream: MediaStream | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stop = () => {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
      for (const track of stream?.getTracks() ?? []) track.stop();
    };

    void (async () => {
      try {
        if (!Detector) throw new Error('BarcodeDetector is unavailable');
        const detector = new Detector({ formats: ['qr_code'] });
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false });
        const video = videoRef.current;
        if (stopped || !video) {
          stop();
          return;
        }
        video.srcObject = stream;
        await video.play();
        const tick = async () => {
          if (stopped) return;
          try {
            const hit = (await detector.detect(video)).find((code) => code.rawValue);
            if (hit && !stopped) {
              stop();
              resultRef.current(hit.rawValue);
              return;
            }
          } catch {
            // A frame that cannot be read yet; the next one may.
          }
          timer = setTimeout(() => void tick(), SCAN_INTERVAL_MS);
        };
        void tick();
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
        <div className="error-text">{error}</div>
      ) : (
        <>
          <video ref={videoRef} className="qr-video" muted playsInline />
          <div className="card-subtitle">{t('pair.scanHint')}</div>
        </>
      )}
    </div>
  );
}
