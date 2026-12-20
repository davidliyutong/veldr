import { manifest } from '../manifest.gen.ts';

const { settings, rules } = manifest.contributes;
export const DEFAULT_MAX_SESSIONS = settings['databases.maxSessions'];
export const HARD_MAX_SESSIONS = rules['databases.maxSessions'].max;
export const DEFAULT_IDLE_MINUTES = settings['databases.sessionIdle'];
