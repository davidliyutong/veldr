import { Link } from 'react-router';
import { useI18n } from '../i18n/index.tsx';
import { useUser } from '../lib/session.tsx';
import { Banner } from './Ui.tsx';

export function MfaBanner() {
  const { t } = useI18n();
  const user = useUser();
  if (user.totp_enabled) return null;
  return (
    <Banner
      variant="warning"
      title={t('admin.mfaBannerTitle')}
      description={t('admin.mfaBannerDesc')}
      action={
        <Link to="/settings?tab=security" className="btn btn-secondary btn-sm">
          {t('admin.mfaBannerAction')}
        </Link>
      }
    />
  );
}
