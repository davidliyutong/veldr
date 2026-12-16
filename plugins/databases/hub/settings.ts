// Database Viewer settings (Settings › Plugins › Databases). All settings
// belong to the backend half of the hub (owner: 'backend').
import { defineModule, int } from '../../../backend/kernel/config/settings/index.ts';
import { DEFAULT_IDLE_MINUTES, DEFAULT_MAX_SESSIONS, HARD_MAX_SESSIONS } from './sessions.ts';

const section = 'databases';

export const settings = defineModule({
  sections: [{ id: section, order: 67, domain: 'plugins', plugin: 'databases' }],
  settings: {
    /** Minutes an inactive database session stays open before being reaped. */
    'databases.sessionIdle': int({
      owner: 'backend',
      default: DEFAULT_IDLE_MINUTES,
      min: 1,
      max: 1440,
      section,
      order: 10,
    }),
    /** Maximum concurrent active external database sessions on the hub. */
    'databases.maxSessions': int({
      owner: 'backend',
      default: DEFAULT_MAX_SESSIONS,
      min: 1,
      max: HARD_MAX_SESSIONS,
      section,
      order: 20,
    }),
  },
});
