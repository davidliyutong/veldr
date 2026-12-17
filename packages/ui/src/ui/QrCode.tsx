// A QR code drawn as one SVG path of dark modules on a light square that
// includes the quiet zone. Scanners read dark modules on a light ground in
// either theme, so light and dark swap with the theme (ui.css .ui-qr). The
// caller supplies the encoder (e.g. uqr) so clients that only scan QR codes
// do not bundle an encoder.
import { useMemo, type ReactNode } from 'react';

/** Modules of light margin around the code, as the standard asks. */
export const QUIET_ZONE = 4;

/** The encoded matrix of a QR code: square boolean grid and its side in modules. */
export interface QrMatrix {
  readonly size: number;
  readonly data: readonly (readonly boolean[])[];
}

/** The SVG path of the dark modules of a QR code's matrix, shifted by the quiet zone. */
export function qrPath(data: readonly (readonly boolean[])[], quietZone = QUIET_ZONE): string {
  let d = '';
  data.forEach((row, y) => {
    row.forEach((dark, x) => {
      if (dark) d += `M${x + quietZone} ${y + quietZone}h1v1h-1z`;
    });
  });
  return d;
}

export interface QrCodeProps {
  readonly text: string;
  readonly encode: (text: string) => QrMatrix;
  readonly label: string;
  readonly size?: number;
  readonly quietZone?: number;
  /** Shown when the encoder refuses text (e.g. more than the largest QR code holds). */
  readonly fallback: ReactNode;
  readonly className?: string;
}

export function QrCode({ text, encode, label, size = 196, quietZone = QUIET_ZONE, fallback, className }: QrCodeProps) {
  const qr = useMemo(() => {
    try {
      return encode(text);
    } catch {
      return null;
    }
  }, [text, encode]);

  if (!qr) return <>{fallback}</>;

  const side = qr.size + quietZone * 2;
  return (
    <svg
      className={className ? `ui-qr ${className}` : 'ui-qr'}
      role="img"
      aria-label={label}
      width={size}
      height={size}
      viewBox={`0 0 ${side} ${side}`}
      shapeRendering="crispEdges"
      data-qr-size={qr.size}
    >
      <rect className="ui-qr-light" width={side} height={side} />
      <path className="ui-qr-dark" d={qrPath(qr.data, quietZone)} />
    </svg>
  );
}
