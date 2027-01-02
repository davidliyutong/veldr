// The AI provider registry's place in the app: its page in Settings (a
// core page, plugin-host/settingsCatalog.ts) and its messages from the hub.

import { lazy } from 'react';
import type { ResidentInstaller } from '@host/resident';
import { t } from '@host/i18n';
import { registerCoreControl, registerCorePage } from '@host/settingsPages';
import { registerCoreMessages } from '@host/registry';
import { AI_PAGE } from './pages';
import { installDiscovery } from './discovery';
import { installProviderWork } from './work';
import { providersMessage } from '@host/owned/providers';
import './providerRows.css';
import './providers.css';

const AiPage = lazy(() => import('./AiPage').then((m) => ({ default: m.AiPage })));
const PurposeControl = lazy(() => import('./ModelPicker').then((m) => ({ default: m.PurposeControl })));

/** The registry's settings section (plugins/providers/shared/purpose.ts SECTION). */
export const AI_SECTION = 'aiproviders';

export const install: ResidentInstaller = (plan) => {
  installDiscovery(plan);
  installProviderWork(plan);
  registerCorePage(plan, {
    id: AI_PAGE,
    aliases: ['providers'],
    order: 75,
    domain: 'ai',
    label: () => t('settings.section.aiproviders'),
    component: AiPage,
    sections: [AI_SECTION],
  });
  registerCoreMessages(plan, 'providers', (_m, data) => providersMessage(data));
  registerCoreControl(plan, {
    id: 'providers.purpose',
    matches: (key) => key.startsWith('purpose.'),
    component: PurposeControl as never,
  });
};
