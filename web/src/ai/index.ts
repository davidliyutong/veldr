// The AI provider registry's place in the app: its page in Settings (a
// core page, components/settings/pages.ts) and its messages from the hub.

import { t } from '../i18n';
import { registerCoreControl, registerCorePage } from '../components/settings/pages';
import { registerCoreMessages } from '../plugins/registry';
import { AI_PAGE, AiPage } from './AiPage';
import { PurposeControl } from './ModelPicker';
import { providersMessage } from './providers';
import './ai.css';

/** The registry's settings section (backend/features/providers/purpose.ts SECTION). */
export const AI_SECTION = 'aiproviders';

registerCorePage({
  id: AI_PAGE,
  order: 75,
  domain: 'ai',
  label: () => t('settings.section.aiproviders'),
  component: AiPage,
  sections: [AI_SECTION],
});
registerCoreMessages('providers', (_m, data) => providersMessage(data));
registerCoreControl({ matches: (key) => key.startsWith('purpose.'), component: PurposeControl as never });
