// The user's level on the hub, which /api/config, /api/settings and
// /api/keybindings answer (the hub's grants, docs/features/08): view
// reads, operate also changes, admin is the highest (the desktop app's
// windows').
export type Level = 'view' | 'operate' | 'admin';

/** Whether a level the hub sent lets the user change things; an absent or
 * unknown one does not (view only). */
export const canOperate = (level: unknown): boolean => level === 'operate' || level === 'admin';
