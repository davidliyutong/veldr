// @state detected-app-icons | Desktop subscription and app identity | icon event or browser shutdown | subscribe before loading the snapshot | release icons independently of profile data | Desktop profile icon service
// A Web App's icon (docs/features/45-web-apps.md): detected by the desktop
// shell from the app's pages (`auto`, the default), one of a curated list of
// lucide icons, or a raster image the user picked; Globe when there is none.
import {
  BookOpen,
  Bot,
  Brain,
  Briefcase,
  Calendar,
  ChartLine,
  Cloud,
  Code,
  Database,
  FileText,
  Folder,
  Gamepad2,
  Globe,
  GraduationCap,
  Headphones,
  Heart,
  House,
  Image,
  LayoutDashboard,
  Lightbulb,
  ListTodo,
  Mail,
  Map,
  MessageCircle,
  MessageSquare,
  Music,
  Newspaper,
  NotebookPen,
  Palette,
  Phone,
  Rocket,
  Rss,
  Search,
  Send,
  Server,
  Shield,
  ShoppingCart,
  Sparkles,
  SquareKanban,
  Star,
  Terminal,
  Users,
  Video,
  Wrench,
  Zap,
} from 'lucide-react';
import { create } from 'zustand';
import { host, hostCaps, isWebAppIcon } from '@host/desktop';
import type { IconComponent } from '@host/contributions';
import type { WebApp } from './webApps';

import {
  MAX_WEB_APP_ICON_BYTES,
  sniffWebAppIconMime as sniffIconType,
  type WebAppIconName,
} from '@workspace/desktop-contract/contract/webApps';
export { MAX_WEB_APP_ICON_BYTES, sniffIconType };
export { WEB_APP_ICON_MIMES as WEB_APP_ICON_FILE_TYPES } from '@workspace/desktop-contract/contract/webApps';

export const WEB_APP_LUCIDE_ICONS: Readonly<Record<string, IconComponent>> = {
  globe: Globe,
  'message-circle': MessageCircle,
  'message-square': MessageSquare,
  bot: Bot,
  sparkles: Sparkles,
  brain: Brain,
  mail: Mail,
  calendar: Calendar,
  'file-text': FileText,
  'book-open': BookOpen,
  'notebook-pen': NotebookPen,
  code: Code,
  terminal: Terminal,
  database: Database,
  server: Server,
  cloud: Cloud,
  'chart-line': ChartLine,
  'layout-dashboard': LayoutDashboard,
  'square-kanban': SquareKanban,
  'list-todo': ListTodo,
  music: Music,
  video: Video,
  image: Image,
  newspaper: Newspaper,
  rss: Rss,
  'shopping-cart': ShoppingCart,
  briefcase: Briefcase,
  house: House,
  search: Search,
  shield: Shield,
  wrench: Wrench,
  users: Users,
  palette: Palette,
  'graduation-cap': GraduationCap,
  'gamepad-2': Gamepad2,
  map: Map,
  folder: Folder,
  send: Send,
  phone: Phone,
  headphones: Headphones,
  lightbulb: Lightbulb,
  rocket: Rocket,
  zap: Zap,
  star: Star,
  heart: Heart,
} satisfies Record<WebAppIconName, IconComponent>;

export type IconFileError = 'tooLarge' | 'badType';

/** A picked file as an icon's `data:` URL, typed by its bytes; or why it cannot be one. */
export async function iconFromFile(file: Blob): Promise<{ data: string } | { error: IconFileError }> {
  if (file.size === 0 || file.size > MAX_WEB_APP_ICON_BYTES) return { error: file.size ? 'tooLarge' : 'badType' };
  const bytes = new Uint8Array(await file.arrayBuffer());
  const type = sniffIconType(bytes);
  if (!type) return { error: 'badType' };
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  const data = `data:${type};base64,${btoa(bin)}`;
  return isWebAppIcon(data) ? { data } : { error: 'tooLarge' };
}

// ---- Detected icons, as the desktop shell holds them ----

interface AppIconsState {
  /** App id -> detected icon (`data:` URL). */
  icons: Record<string, string>;
}

export const useAppIcons = create<AppIconsState>(() => ({ icons: {} }));

let stopFollowing: (() => void) | undefined;

function setIcon(app: string, icon: string): void {
  if (!isWebAppIcon(icon)) return;
  useAppIcons.setState((s) => {
    if ((s.icons[app] ?? '') === icon) return s;
    const icons = { ...s.icons };
    if (icon) icons[app] = icon;
    else delete icons[app];
    return { icons };
  });
}

/** Starts following the shell's detected icons (once; desktop only). */
export function followAppIcons(): void {
  if (stopFollowing || !hostCaps().webApps) return;
  const profiles = host().profiles;
  // Notifications contain the whole icon, including explicit removals. A
  // late initial snapshot can only fill entries untouched since subscribing.
  let changed: Set<string> | undefined = new Set();
  let live = true;
  const off = profiles.onAppIcon((u) => {
    if (!live || !isWebAppIcon(u.icon)) return;
    changed?.add(u.app);
    setIcon(u.app, u.icon);
  });
  stopFollowing = () => {
    live = false;
    changed = undefined;
    off();
  };
  void profiles.appIcons().then(
    (list) => {
      for (const u of list.icons) {
        if (!live) return;
        if (!changed?.has(u.app)) setIcon(u.app, u.icon);
      }
      changed = undefined;
    },
    () => {
      changed = undefined;
    },
  );
}

export function resetAppIcons(): void {
  const off = stopFollowing;
  stopFollowing = undefined;
  off?.();
  useAppIcons.setState({ icons: {} });
}

/** What an app's icon is drawn from: an image's `data:` URL, a lucide icon, or Globe. */
export function appIconSource(
  app: WebApp | undefined,
  detected: Readonly<Record<string, string>> = useAppIcons.getState().icons,
): { src: string } | { Icon: IconComponent } {
  const icon = app?.icon;
  if (icon?.kind === 'image' && isWebAppIcon(icon.data) && icon.data) return { src: icon.data };
  if (icon?.kind === 'lucide') return { Icon: WEB_APP_LUCIDE_ICONS[icon.name] ?? Globe };
  const found = app ? detected[app.id] : undefined;
  if (found && isWebAppIcon(found)) return { src: found };
  return { Icon: Globe };
}

/** An image icon is drawn at the size of the lucide icons it stands for,
 * whatever its own (inline: it may be drawn before the plugin's styles load). */
const IMAGE_STYLE = {
  width: 'var(--ic-sm)',
  height: 'var(--ic-sm)',
  objectFit: 'contain',
  flex: 'none',
  borderRadius: 'var(--radius-sm)',
} as const;

/** The icon component of an image, the same one for the same image (the app
 * compares a pane's icon components to know when to draw it again). */
const imageIcons = new globalThis.Map<string, IconComponent>();
const MAX_IMAGE_ICONS = 256;

function imageIcon(src: string): IconComponent {
  let C = imageIcons.get(src);
  if (!C) {
    if (imageIcons.size >= MAX_IMAGE_ICONS) imageIcons.delete(imageIcons.keys().next().value!);
    C = ({ className }: { className?: string }) => <img src={src} alt="" draggable={false} style={IMAGE_STYLE} className={className} />;
    imageIcons.set(src, C);
  }
  return C;
}

/** An app's icon as a component (PaneViewDef.iconFor, the new-tab menu). */
export function appIconComponent(app: WebApp | undefined): IconComponent {
  const s = appIconSource(app);
  return 'src' in s ? imageIcon(s.src) : s.Icon;
}

/** An app's icon, following its detected icon. */
export function AppIcon({ app, className }: { app: WebApp; className?: string }) {
  const detected = useAppIcons((s) => s.icons[app.id]);
  const s = appIconSource(app, detected ? { [app.id]: detected } : {});
  if ('src' in s)
    return <img src={s.src} alt="" draggable={false} style={IMAGE_STYLE} className={className} data-testid={`webapp-icon-${app.id}`} />;
  const Icon = s.Icon;
  return <Icon className={className} />;
}
