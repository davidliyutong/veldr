// What the shell takes from its local built-in hub's UI half: the
// keybindings in effect on its platform (for the menu), the theme, the
// language, the zoom and the windows' material. It follows only local
// UI-side endpoints: once /api/ui/ws is open it reads GET /api/keybindings
// and GET /api/ui/settings, then applies the "keybindings" and "ui.settings"
// messages the hub sends after every change. The hub is the shell's own
// utility process, reached directly (hub.ts), not over a network; the
// channel is opened again if it drops (the hub restarted).

import type { Binding } from './menu';
import { DEFAULT_MATERIAL } from './material';

/** The local UI-owned setting keys read by the desktop shell. */
export const UI_SHELL_SETTINGS = [
  'appearance.theme',
  'appearance.language',
  'window.zoom',
  'appearance.uiFontSize',
  'window.material',
  'notifications.mobileWhenDesktop',
] as const;

export type MobileWhenDesktopSetting = 'suppress_active' | 'suppress_open' | 'always';

export interface ShellSettings {
  /** appearance.theme: Electron's nativeTheme.themeSource. */
  theme: 'system' | 'light' | 'dark';
  /** appearance.language: "auto", "en", "zh-CN"… */
  language: string;
  /** window.zoom as a zoom factor (1 is 100%), within Chromium's 0.25 to 5. */
  zoom: number;
  /** appearance.uiFontSize in CSS pixels (11–20, default 13), used on macOS to
   * keep the traffic lights vertically centered in the header row. */
  uiFontSize: number;
  /** window.material: the id of the windows' material (material.ts), which
   * the shell draws if it can. */
  material: string;
  /** notifications.mobileWhenDesktop: paired-phone push policy while at the desktop. */
  mobileWhenDesktop: MobileWhenDesktopSetting;
}

/** The bindings in effect on platform in a /api/keybindings reply or a
 * "keybindings" message; undefined for one without them. */
export function bindingsOf(reply: unknown, platform: string): Binding[] | undefined {
  const list = (reply as { effective?: Record<string, unknown> } | null)?.effective?.[platform];
  if (!Array.isArray(list)) return;
  return list.filter(
    (b): b is Binding =>
      typeof b?.key === 'string' && typeof b?.when === 'string' && typeof b?.command === 'string' && /^[A-Za-z0-9_.:-]+$/.test(b.command),
  );
}

/** The local UI-owned settings the shell uses from a /api/ui/settings reply
 * or a "ui.settings" message; undefined for one without values. If
 * definitions are present, any key not owned by 'ui' is ignored. */
export function settingsOf(reply: unknown): ShellSettings | undefined {
  const rec = reply as {
    values?: Record<string, { value?: unknown } | undefined>;
    definitions?: Array<{ key?: unknown; owner?: unknown }>;
  } | null;
  const values = rec?.values;
  if (!values || typeof values !== 'object') return;
  const nonUi = new Set<string>();
  if (Array.isArray(rec.definitions)) {
    for (const d of rec.definitions) {
      if (typeof d?.key === 'string' && d.owner !== undefined && d.owner !== 'ui') nonUi.add(d.key);
    }
  }
  const read = (key: (typeof UI_SHELL_SETTINGS)[number]) => (nonUi.has(key) ? undefined : values[key]?.value);
  const theme = read('appearance.theme');
  const language = read('appearance.language');
  const zoom = read('window.zoom');
  const fontSize = read('appearance.uiFontSize');
  const material = read('window.material');
  const mobileWhenDesktop = read('notifications.mobileWhenDesktop');
  return {
    theme: theme === 'light' || theme === 'dark' ? theme : 'system',
    language: typeof language === 'string' ? language : 'auto',
    zoom: typeof zoom === 'number' && zoom >= 25 && zoom <= 500 ? zoom / 100 : 1,
    uiFontSize: typeof fontSize === 'number' && Number.isFinite(fontSize) && fontSize >= 11 && fontSize <= 20 ? fontSize : 13,
    material: typeof material === 'string' && /^[a-zA-Z0-9]{1,32}$/.test(material) ? material : DEFAULT_MATERIAL,
    mobileWhenDesktop: mobileWhenDesktop === 'suppress_open' || mobileWhenDesktop === 'always' ? mobileWhenDesktop : 'suppress_active',
  };
}

export interface Follower {
  bindings(b: Binding[]): void;
  settings(s: ShellSettings): void;
  webApps?(): void;
}

/** What followHub uses of the hub (hub.ts HubHost; stand-ins in
 * tests). */
export interface HubLink {
  fetch(path: string): Promise<{ ok: boolean; json(): Promise<unknown> }>;
  channel(path: string, on: { open(): void; message(data: string | Uint8Array): void; close(): void }): { close(): void };
}

/** Follows the local built-in hub's UI-side settings and keybindings; returns
 * a function that stops it. */
export function followHub(hub: HubLink, platform: string, on: Follower): () => void {
  let stopped = false;
  let channel: { close(): void } | undefined;
  const minDelay = 500;
  let delay = minDelay;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const read = async (path: string, apply: (reply: unknown) => void) => {
    try {
      const r = await hub.fetch(path);
      if (r.ok && !stopped) apply(await r.json());
    } catch (error) {
      console.error(error);
    }
  };
  const keys = (reply: unknown) => {
    const b = bindingsOf(reply, platform);
    if (b) on.bindings(b);
  };
  const values = (reply: unknown) => {
    const s = settingsOf(reply);
    if (s) on.settings(s);
  };
  const connect = () => {
    let openedAt: number | undefined;
    channel = hub.channel('/api/ui/ws', {
      open() {
        openedAt = performance.now();
        void read('/api/ui/settings', values);
        void read('/api/keybindings', keys);
        on.webApps?.();
      },
      message(data) {
        if (typeof data !== 'string') return;
        let m: { t?: unknown };
        try {
          m = JSON.parse(data);
        } catch {
          return;
        }
        if (m?.t === 'keybindings') keys(m);
        else if (m?.t === 'ui.settings') values(m);
        else if (m?.t === 'webApps') on.webApps?.();
      },
      close() {
        if (stopped) return;
        if (openedAt !== undefined && performance.now() - openedAt >= 30_000) delay = minDelay;
        timer = setTimeout(connect, Math.round(delay * (0.8 + Math.random() * 0.4)));
        delay = Math.min(delay * 2, 8000);
      },
    });
  };
  connect();
  return () => {
    stopped = true;
    clearTimeout(timer);
    channel?.close();
  };
}
