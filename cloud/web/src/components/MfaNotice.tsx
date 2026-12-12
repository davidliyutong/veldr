// An administrator without two-factor authentication is told so on the
// administration pages, with the way to turn it on: the kit's notice line.
import { useNavigate } from 'react-router';
import { NoticeBar } from '../../../../web/src/ui/NoticeBar.tsx';
import { useI18n } from '../i18n/index.tsx';
import { useUser } from '../lib/session.tsx';

export function MfaNotice() {
  const { t } = useI18n();
  const user = useUser();
  const navigate = useNavigate();
  if (user.totp_enabled) return null;
  return (
    <div className="portal-notice">
      <NoticeBar
        tone="warning"
        text={t('admin.mfaNotice')}
        actions={[{ label: t('admin.mfaNoticeAction'), primary: true, onPress: () => navigate('/settings/security') }]}
        data-mfa-notice=""
      />
    </div>
  );
}
