// Registers Settings › Remote Access, a core page (components/settings/pages.ts)
// that shows the hub's remote.* settings itself (their search still finds them).
import { t } from '../../i18n';
import { registerCorePage } from '../settings/pages';
import { REMOTE_PAGE, RemotePage } from './RemotePage';

/** The hub's settings section of remote publishing. */
export const REMOTE_SECTION = 'remote';

registerCorePage({
  id: REMOTE_PAGE,
  order: 80,
  label: () => t('settings.section.remote'),
  component: RemotePage,
  sections: [REMOTE_SECTION],
});
