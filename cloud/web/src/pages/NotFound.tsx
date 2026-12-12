import { useNavigate } from 'react-router';
import { EmptyState } from '../../../../web/src/ui/States.tsx';
import { Page } from '../components/Page.tsx';
import { HOME } from '../components/nav.ts';
import { useI18n } from '../i18n/index.tsx';

export function NotFoundPage() {
  const { t } = useI18n();
  const navigate = useNavigate();
  return (
    <Page title={t('notFound.title')}>
      <EmptyState title={t('notFound.title')} action={{ label: t('notFound.goHome'), onPress: () => navigate(HOME) }}>
        {t('notFound.desc')}
      </EmptyState>
    </Page>
  );
}
