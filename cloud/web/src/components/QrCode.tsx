// A QR code drawn with the shared UI kit (@workspace/ui/QrCode) and encoded
// with uqr.
import { encode } from 'uqr';
import { QrCode as KitQrCode, qrPath } from '@workspace/ui/QrCode';
import { useI18n } from '../i18n/index.tsx';

export { qrPath };

const encodeQr = (text: string) => encode(text, { ecc: 'M', border: 0 });

export function QrCode({ text, label, size = 192 }: { text: string; label: string; size?: number }) {
  const { t } = useI18n();
  return (
    <KitQrCode
      text={text}
      encode={encodeQr}
      label={label}
      size={size}
      className="portal-qr"
      fallback={
        <p className="portal-note" role="note">
          {t('totp.qrTooLong')}
        </p>
      }
    />
  );
}
