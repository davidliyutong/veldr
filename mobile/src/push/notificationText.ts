// The words of a lock-screen notification, in the phone's language: the Hub
// sends codes and names only (kind, agent, machine, chat or terminal title;
// docs/features/53-mobile-pwa.md#notifications), worded as the app's own
// banner words them. The Service Worker cannot read the app's localStorage:
// it reads the language chosen in the app from IndexedDB (app/language.ts),
// and follows the browser's languages for 'auto' (swHandler.ts).

import type { PushNotificationPayload } from '../../../backend/shared/push/payload.ts';
import { en, type Messages } from '../i18n/en.ts';
import { zhCN } from '../i18n/zh-CN.ts';

/** The dictionary of the first of languages the app has one for (as i18n's detectLocale). */
export function dictionaryFor(languages: readonly string[]): Messages {
  for (const l of languages) {
    const x = l.toLowerCase();
    if (x.startsWith('zh')) return zhCN;
    if (x.startsWith('en')) return en;
  }
  return en;
}

export function notificationText(payload: PushNotificationPayload, languages: readonly string[]): { title: string; body: string } {
  const d = dictionaryFor(languages);
  const agent = payload.displayAgent || payload.agent;
  const title = (payload.kind === 'done' ? d['banner.done'] : d['banner.blocked']).split('{agent}').join(agent);
  const place = payload.machineLabel || payload.machineId;
  // The Hub's title is the chat's or terminal's, or the agent's name when it has none.
  const subject = payload.title && payload.title !== agent ? payload.title : '';
  return { title, body: subject ? `${place} · ${subject}` : place };
}

/** The generic reminder's words, for a notification the phone cannot open. */
export function genericNotificationBody(languages: readonly string[]): string {
  return dictionaryFor(languages)['push.genericBody'];
}
