import { Link } from 'react-router';
import { useI18n } from '../i18n/index.tsx';

export function NotFoundPage() {
  const { t } = useI18n();
  return (
    <div className="empty-state" style={{ paddingTop: 72 }}>
      <h1 style={{ margin: 0, fontSize: 22 }}>{t('notFound.title')}</h1>
      <p className="muted" style={{ margin: 0 }}>
        {t('notFound.desc')}
      </p>
      <Link to="/settings" className="btn btn-primary" style={{ marginTop: 8 }}>
        {t('notFound.goHome')}
      </Link>
    </div>
  );
}
