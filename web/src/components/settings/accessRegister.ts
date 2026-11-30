// Registers the Access management core page in Settings.
import { t } from '../../i18n';
import { registerCorePage } from './pages';
import { ACCESS_PAGE, AccessPage } from './AccessPage';

registerCorePage({
  id: ACCESS_PAGE,
  order: 80,
  label: () => t('settings.section.access'),
  component: AccessPage,
});
