// The portal's places, in groups: the wide layout's navigation at the left
// and the narrow layout's home list are drawn from this one list, so both
// offer the same places under the same names.
import {
  KeyRound,
  Laptop,
  MonitorSmartphone,
  Server,
  ShieldCheck,
  SlidersHorizontal,
  UserCircle,
  Users,
  type LucideIcon,
} from 'lucide-react';
import type { MessageKey } from '../i18n/index.tsx';

/** The home list (narrow) or the first place (wide). */
export const HOME = '/';
/** Where the wide layout's home goes: the first place. */
export const FIRST_PLACE = '/settings/profile';

export type AccountSection = 'profile' | 'security' | 'sessions' | 'devices' | 'hubs';
export const ACCOUNT_SECTIONS: readonly AccountSection[] = ['profile', 'security', 'sessions', 'devices', 'hubs'];

export interface NavItem {
  path: string;
  label: MessageKey;
  /** The narrow home list's second line. */
  description: MessageKey;
  icon: LucideIcon;
}

export interface NavGroup {
  id: 'account' | 'admin';
  label: MessageKey;
  /** Shown to administrators only. */
  admin?: boolean;
  items: readonly NavItem[];
}

export const NAV: readonly NavGroup[] = [
  {
    id: 'account',
    label: 'nav.group.account',
    items: [
      { path: '/settings/profile', label: 'nav.profile', description: 'nav.profile.desc', icon: UserCircle },
      { path: '/settings/security', label: 'nav.security', description: 'nav.security.desc', icon: ShieldCheck },
      { path: '/settings/sessions', label: 'nav.sessions', description: 'nav.sessions.desc', icon: KeyRound },
      { path: '/settings/devices', label: 'nav.devices', description: 'nav.devices.desc', icon: Laptop },
      { path: '/settings/hubs', label: 'nav.hubs', description: 'nav.hubs.desc', icon: Server },
      { path: '/device', label: 'nav.deviceAuthorize', description: 'nav.deviceAuthorize.desc', icon: MonitorSmartphone },
    ],
  },
  {
    id: 'admin',
    label: 'nav.admin',
    admin: true,
    items: [
      { path: '/admin/users', label: 'nav.users', description: 'nav.users.desc', icon: Users },
      { path: '/admin/settings', label: 'nav.settings', description: 'nav.settings.desc', icon: SlidersHorizontal },
    ],
  },
];

/** The groups a user sees. */
export const navFor = (admin: boolean): readonly NavGroup[] => NAV.filter((g) => !g.admin || admin);
