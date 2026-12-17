// The AI usage feature's settings (its page in Settings › Plugins, laid out
// by plugins/usage/ui/SettingsPage.tsx): how often to read, the status
// bar and alerts, then one group per provider with its switch and its own
// options.
import { bool, defineModule, enumOf, int, stringList, type Setting } from '../../../backend/kernel/config/settings/index.ts';
import { LIMITS_PROVIDERS, PROVIDERS } from '../shared/providers.ts';

/** The providers, in the order the UIs list them (providers.ts). */
export { PROVIDERS };

/** How often the scheduler reads: never by itself, every n minutes, or
 * adaptive (the cadences of usage.refreshOpen, refreshWorking, refreshIdle). */
export const REFRESH_MODES = ['manual', '1', '2', '5', '15', '30', '60', 'adaptive'] as const;

/** Which rate-limit window(s) the status bar item shows. */
export const STATUS_BAR_WINDOWS = ['auto', '5h', '7d', 'both'] as const;

/** The default provider the status bar item shows when no agent pane is
 * active (auto: the tightest across all accounts): one whose rate limits
 * are read. */
export const STATUS_BAR_PROVIDERS: readonly [string, ...string[]] = ['auto', ...LIMITS_PROVIDERS];

const section = 'usage';

function validThresholds(list: string[]): string | undefined {
  if (list.length > 8) return 'at most 8 thresholds';
  if (!list.every((s) => /^[+-]?\d+$/.test(s) && Number(s) >= 1 && Number(s) <= 100))
    return 'thresholds are whole percentages from 1 to 100';
  return undefined;
}

/** The adaptive cadences matter only with usage.refresh adaptive; the status
 * bar item's choices only with the item shown. */
const ADAPTIVE = [{ key: 'usage.refresh', values: ['adaptive'] }];
const STATUS_BAR = [{ key: 'usage.statusBar', values: [true] }];

export const settings = defineModule({
  sections: [{ id: section, order: 78, domain: 'ai', plugin: 'usage' }],
  settings: {
    'usage.refresh': enumOf(REFRESH_MODES, { owner: 'backend', default: 'adaptive', section, group: 'usageRefresh', order: 10 }),
    /** The adaptive cadences, in minutes: while a panel is open, while a
     * coding agent works, otherwise. */
    'usage.refreshOpen': int({
      owner: 'backend',
      default: 5,
      min: 1,
      max: 60,
      section,
      group: 'usageRefresh',
      order: 11,
      requires: ADAPTIVE,
    }),
    'usage.refreshWorking': int({
      owner: 'backend',
      default: 10,
      min: 1,
      max: 120,
      section,
      group: 'usageRefresh',
      order: 12,
      requires: ADAPTIVE,
    }),
    'usage.refreshIdle': int({
      owner: 'backend',
      default: 30,
      min: 5,
      max: 240,
      section,
      group: 'usageRefresh',
      order: 13,
      requires: ADAPTIVE,
    }),
    /** Read by the pages: how old the spend may get while the panel is
     * open, and the status bar item. */
    'usage.costRefresh': int({ owner: 'ui', default: 15, min: 1, max: 1440, section, group: 'usageRefresh', order: 15 }),
    'usage.statusBar': bool({ owner: 'ui', default: true, section, group: 'usageAlerts', order: 18 }),
    'usage.statusBarWindow': enumOf(STATUS_BAR_WINDOWS, {
      owner: 'ui',
      default: 'auto',
      section,
      group: 'usageAlerts',
      order: 19,
      requires: STATUS_BAR,
    }),
    // Each provider of limits adds one.
    'usage.statusBarProvider': enumOf(STATUS_BAR_PROVIDERS, {
      owner: 'ui',
      default: 'auto',
      growing: true,
      section,
      group: 'usageAlerts',
      order: 20,
      requires: STATUS_BAR,
    }),
    'usage.alerts': bool({ owner: 'backend', default: true, section, group: 'usageAlerts', order: 21 }),
    'usage.thresholds': stringList({
      owner: 'backend',
      default: ['80', '95'],
      options: ['50', '80', '90', '95'],
      section,
      group: 'usageAlerts',
      order: 22,
      check: validThresholds,
    }),
    // One group per provider: its switch, then its own options.
    ...Object.fromEntries(
      PROVIDERS.flatMap((p, i): [string, Setting][] => {
        const group = 'usage' + p[0]!.toUpperCase() + p.slice(1);
        const order = 30 + 4 * i;
        const own: [string, Setting][] = [
          // Its words are the family's, with the provider's name.
          [
            `usage.providers.${p}`,
            bool({ owner: 'backend', default: true, section, group, order, entity: { kind: 'usageProvider', id: p } }),
          ],
        ];
        // A provider's options matter while it is read.
        const requires = [{ key: `usage.providers.${p}`, values: [true] }];
        const opt = { owner: 'backend' as const, section, group, order: order + 1, requires };
        if (p === 'claude') own.push(['usage.claudeKeychain', bool({ ...opt, default: true })]);
        if (p === 'codex') own.push(['usage.codexHomes', stringList({ ...opt, default: [] })]);
        // agy is not a reader: it renews, and can switch, the sign-in it
        // shares (machine/antigravity.ts).
        if (p === 'antigravity') own.push(['usage.antigravityCli', bool({ ...opt, default: false })]);
        if (p === 'kimi') own.push(['usage.kimiRefresh', bool({ ...opt, default: true })]);
        return own;
      }),
    ),
  },
});
