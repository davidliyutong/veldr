// What the shell takes from its local built-in hub's UI half: the
// keybindings in effect on its platform (for the menu), the theme, the
// language, the zoom and the windows' material. It follows only local
// UI-side endpoints: once /api/ui/ws is open it reads GET /api/ui/keybindings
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
  'notifications.updates',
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
  /** notifications.updates: look for a newer version when the app starts. */
  updates: boolean;
}

/** The bindings in effect on platform in a /api/ui/keybindings reply or a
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
    updates: read('notifications.updates') !== false,
  };
}

export interface Follower {
  bindings(b: Binding[]): void;
  settings(s: ShellSettings): void;
}

/** What followHub uses of the hub (hub.ts HubHost; stand-ins in
 * tests). */
export interface HubLink {
  fetch(path: string, init?: RequestInit): Promise<{ ok: boolean; json(): Promise<unknown> }>;
  channel(path: string, on: { open(): void; message(data: string | Uint8Array): void; close(): void }): { close(): void };
}

/** Follows the local built-in hub's UI-side settings and keybindings; returns
 * a function that stops it. */
export function followHub(hub: HubLink, platform: string, on: Follower): () => void {
  const minDelay = 500;
  let delay = minDelay;
  let state: { kind: 'channel'; close(): void } | { kind: 'retry'; timer: ReturnType<typeof setTimeout> } | { kind: 'stopped' };
  const connect = () => {
    let openedAt: number | undefined;
    // A valid push supersedes only its own initial read, even during JSON decoding.
    const source = <T>(path: string, parse: (reply: unknown) => T | undefined, apply: (value: T) => void) => {
      const initial = new AbortController();
      const { signal } = initial;
      return {
        cancel: () => initial.abort(),
        async read() {
          try {
            const r = await hub.fetch(path, { signal });
            if (!r.ok || signal.aborted) return;
            const value = parse(await r.json());
            if (!signal.aborted && value !== undefined) apply(value);
          } catch (error) {
            if (!signal.aborted) console.error(error);
          }
        },
        push(reply: unknown) {
          const value = parse(reply);
          if (value === undefined) return;
          initial.abort();
          apply(value);
        },
      };
    };
    const settings = source('/api/ui/settings', settingsOf, on.settings);
    const keys = source('/api/ui/keybindings', (reply) => bindingsOf(reply, platform), on.bindings);
    const cancel = () => {
      settings.cancel();
      keys.cancel();
    };
    const active = {
      kind: 'channel' as const,
      close: () => {
        cancel();
        channel.close();
      },
    };
    state = active;
    const channel = hub.channel('/api/ui/ws', {
      open() {
        if (state !== active || openedAt !== undefined) return;
        openedAt = performance.now();
        void settings.read();
        void keys.read();
      },
      message(data) {
        if (state !== active || typeof data !== 'string') return;
        let m: { t?: unknown };
        try {
          m = JSON.parse(data);
        } catch {
          return;
        }
        if (m?.t === 'keybindings') keys.push(m);
        else if (m?.t === 'ui.settings') settings.push(m);
      },
      close() {
        if (state !== active) return;
        if (openedAt !== undefined && performance.now() - openedAt >= 30_000) delay = minDelay;
        state = { kind: 'retry', timer: setTimeout(connect, Math.round(delay * (0.8 + Math.random() * 0.4))) };
        delay = Math.min(delay * 2, 8000);
        cancel();
      },
    });
  };
  connect();
  return () => {
    const prior = state;
    state = { kind: 'stopped' };
    if (prior.kind === 'retry') clearTimeout(prior.timer);
    else if (prior.kind === 'channel') prior.close();
  };
}
