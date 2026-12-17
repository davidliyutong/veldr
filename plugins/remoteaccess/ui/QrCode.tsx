// A QR code drawn with the shared UI kit (@workspace/ui/QrCode) and encoded
// with uqr. A text longer than a QR code holds gets a note instead (copying
// it still works).
import { encode } from 'uqr';
import { t } from '@host/i18n';
import { QrCode as KitQrCode, qrPath } from '@workspace/ui/QrCode';

export { qrPath };

const encodeQr = (text: string) => encode(text, { ecc: 'M', border: 0 });

export function QrCode({ text, label, size = 196 }: { text: string; label: string; size?: number }) {
  return (
    <KitQrCode
      text={text}
      encode={encodeQr}
      label={label}
      size={size}
      className="qr-code"
      fallback={
        <p className="muted small" role="note" data-qr-too-long="">
          {t('remote.pair.qrTooLong')}
        </p>
      }
    />
  );
}
