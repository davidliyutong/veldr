// A QR code drawn as an SVG path: dark modules on a light ground in either
// theme (a scanner reads the light ground as paper), from the tokens'
// neutrals (styles/portal.css).
import { useMemo } from 'react';
import { encode } from 'uqr';
import { useI18n } from '../i18n/index.tsx';

const QUIET_ZONE = 4;

export function qrPath(data: readonly (readonly boolean[])[]): string {
  let d = '';
  data.forEach((row, y) => {
    row.forEach((dark, x) => {
      if (dark) d += `M${x + QUIET_ZONE} ${y + QUIET_ZONE}h1v1h-1z`;
    });
  });
  return d;
}

export function QrCode({ text, label, size = 192 }: { text: string; label: string; size?: number }) {
  const { t } = useI18n();
  const qr = useMemo(() => {
    try {
      return encode(text, { ecc: 'M', border: 0 });
    } catch {
      return null;
    }
  }, [text]);

  if (!qr) {
    return (
      <p className="portal-note" role="note">
        {t('totp.qrTooLong')}
      </p>
    );
  }

  const side = qr.size + QUIET_ZONE * 2;
  return (
    <div className="portal-qr">
      <svg
        role="img"
        aria-label={label}
        width={size}
        height={size}
        viewBox={`0 0 ${side} ${side}`}
        shapeRendering="crispEdges"
        data-qr-size={qr.size}
      >
        <rect className="portal-qr-light" width={side} height={side} />
        <path className="portal-qr-dark" d={qrPath(qr.data)} />
      </svg>
    </div>
  );
}
