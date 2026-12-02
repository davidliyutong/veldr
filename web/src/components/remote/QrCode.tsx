// A QR code drawn as an SVG from the modules uqr encodes: one path of the
// dark modules on a light square that is also the quiet zone. The text is
// only encoded, never put into markup. Scanners read dark on light, so
// the colors follow the theme without inverting it (remote.css): the
// theme's background and text colors, swapped in a dark theme. A text
// longer than a QR code holds gets a note instead (copying it still works).
import { useMemo } from 'react';
import { encode } from 'uqr';
import { t } from '../../i18n';

/** Modules of light margin around the code, as the standard asks. */
const QUIET_ZONE = 4;

/** The path of the dark modules of a QR code's matrix, shifted by the quiet zone. */
export function qrPath(data: readonly (readonly boolean[])[]): string {
  let d = '';
  data.forEach((row, y) => {
    row.forEach((dark, x) => {
      if (dark) d += `M${x + QUIET_ZONE} ${y + QUIET_ZONE}h1v1h-1z`;
    });
  });
  return d;
}

export function QrCode({ text, label, size = 196 }: { text: string; label: string; size?: number }) {
  const qr = useMemo(() => {
    try {
      return encode(text, { ecc: 'M', border: 0 });
    } catch {
      // More than the largest QR code holds (uqr: "Data too long").
      return null;
    }
  }, [text]);
  if (!qr) {
    return (
      <p className="muted small" role="note" data-qr-too-long="">
        {t('remote.pair.qrTooLong')}
      </p>
    );
  }
  const side = qr.size + QUIET_ZONE * 2;
  return (
    <svg
      className="qr-code"
      role="img"
      aria-label={label}
      width={size}
      height={size}
      viewBox={`0 0 ${side} ${side}`}
      shapeRendering="crispEdges"
      data-qr-size={qr.size}
    >
      <rect className="qr-code-light" width={side} height={side} />
      <path className="qr-code-dark" d={qrPath(qr.data)} />
    </svg>
  );
}
