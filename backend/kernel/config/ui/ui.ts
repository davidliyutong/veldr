// The settings of the user interface: the web UI (also inside the desktop
// app) reads them from the hub (/api/ui/settings), so every client of a hub
// looks and behaves the same and the values survive browsers, profiles and
// reinstalls. See docs/features/13-settings-and-appearance.md.
import * as agentkinds from '#shared/agents/kinds.ts';
import { bool, color, colorList, defineModule, enumOf, int, number, stringList, text, type Setting } from '../settings/index.ts';
import { TOKEN_COLORS, TOKEN_MATERIALS, TOKEN_THEMES } from './tokens.ts';

/** The most terminals a page keeps attached while they are not shown: each
 * holds a stream and an emulator with its scrollback. */
export const MAX_KEPT_TERMINALS = 64;

/** The most lines a terminal keeps above its screen. */
export const MAX_SCROLLBACK = 100_000;

/** Bound the desktop app's zoom, in percent. */
export const MIN_ZOOM = 50;
export const MAX_ZOOM = 300;

/** Bound how opaque, in percent, the desktop app's windows are with a
 * see-through material. */
export const MIN_WINDOW_OPACITY = 30;
export const MAX_WINDOW_OPACITY = 100;

/** Bound the time, in seconds, a closed pane, tab or workspace can be
 * brought back. */
export const MIN_UNDO_CLOSE = 3;
export const MAX_UNDO_CLOSE = 120;

/** The ids of the coding agents the terminals recognize (the kinds of
 * shared/agents, which are the detector manifests'), sorted, offered by
 * the list of silent agents. */
export const AGENTS: readonly string[] = agentkinds
  .all()
  .map((k) => k.id)
  .sort();

/** The terminal color schemes the UIs offer; "default" is the design
 * tokens' colors of the theme in use (renderer/src/core/schemes.ts has the
 * colors of the others). */
export const SCHEMES = [
  'default',
  'dracula',
  'gruvbox-dark',
  'gruvbox-light',
  'nord',
  'one-dark',
  'one-light',
  'solarized-dark',
  'solarized-light',
  'tomorrow',
  'tomorrow-night',
] as const;

const [firstTheme, ...otherThemes] = TOKEN_THEMES;
const [firstMaterial, ...otherMaterials] = TOKEN_MATERIALS;

/** The colors of a theme that replace its scheme's, defaulting to the
 * design tokens (the default scheme). */
function themeColors(theme: 'dark' | 'light', base: number): Record<string, Setting> {
  const c = TOKEN_COLORS[theme];
  const p = `terminal.colors.${theme}.`;
  return {
    [p + 'foreground']: color({ owner: 'ui', default: c.foreground, section: 'colors', order: base + 1 }),
    [p + 'background']: color({ owner: 'ui', default: c.background, section: 'colors', order: base + 2 }),
    [p + 'cursor']: color({ owner: 'ui', default: c.cursor, section: 'colors', order: base + 3 }),
    [p + 'selection']: color({ owner: 'ui', default: c.selection, section: 'colors', order: base + 4 }),
    [p + 'palette']: colorList({ owner: 'ui', default: [...c.palette], length: 16, section: 'colors', order: base + 5 }),
  };
}

/** The user interfaces' sections and settings. */
export const UI = defineModule({
  sections: [
    { id: 'appearance', order: 10, domain: 'general' },
    { id: 'layout', order: 20, domain: 'general' },
    { id: 'terminal', order: 30, domain: 'terminal' },
    { id: 'colors', order: 40, domain: 'terminal' },
    { id: 'notifications', order: 50, domain: 'general' },
    { id: 'performance', order: 90, domain: 'system' },
  ],
  settings: {
    // The terminals a page keeps attached while another tab, workspace or
    // machine is shown (the web UI's keptPanes.ts); 0 keeps none.
    'performance.keptTerminals': int({
      owner: 'ui',
      default: 12,
      min: 0,
      max: MAX_KEPT_TERMINALS,
      step: 1,
      section: 'performance',
      order: 10,
    }),

    'appearance.theme': enumOf(['system', 'light', 'dark'], { owner: 'ui', default: 'system', section: 'appearance', order: 10 }),
    // Secondary text and borders of more contrast (spec/tokens.json
    // contrast); "system" follows the system's own request for more
    // contrast, as the theme follows its dark mode.
    'appearance.contrast': enumOf(['system', 'standard', 'high'], { owner: 'ui', default: 'system', section: 'appearance', order: 12 }),
    // The accent of the chrome (spec/tokens.json themes); the neutrals are
    // the same in every one.
    'appearance.colorTheme': enumOf([firstTheme!, ...otherThemes], {
      owner: 'ui',
      default: firstTheme!,
      section: 'appearance',
      order: 15,
      growing: true,
    }),
    // Read once, when the page starts: a change reloads the window. Each
    // language the UI is translated into adds one.
    'appearance.language': enumOf(['auto', 'en', 'zh-CN'], {
      owner: 'ui',
      default: 'auto',
      section: 'appearance',
      order: 20,
      effect: 'reload',
      growing: true,
    }),
    'appearance.uiFontSize': int({ owner: 'ui', default: 13, min: 11, max: 20, section: 'appearance', order: 30 }),
    'appearance.uiFontFamily': text({ owner: 'ui', default: '', section: 'appearance', order: 31, growing: true }),
    'appearance.uiCjkFontFamily': text({ owner: 'ui', default: '', section: 'appearance', order: 32, growing: true }),
    // The rows of lists, trees and menus: compact is the design tokens'
    // base size, comfortable their density of taller rows (spec/tokens.json
    // density).
    'appearance.density': enumOf(['compact', 'comfortable'], { owner: 'ui', default: 'compact', section: 'appearance', order: 33 }),
    // The desktop app's windows, terminals included, in percent: its shell
    // applies it; browsers zoom pages themselves.
    'window.zoom': int({ owner: 'ui', default: 100, min: MIN_ZOOM, max: MAX_ZOOM, step: 10, section: 'appearance', order: 35 }),
    // The desktop app's windows: their own opaque background, or a material
    // of the system the shell draws behind the page (spec/tokens.json
    // materials: macOS vibrancy, Windows 11 acrylic), which the terminals'
    // background lets through as much as the opacity, in percent, says and
    // the chrome more. Browsers, Linux and older Windows show the opaque
    // background.
    'window.material': enumOf([firstMaterial!, ...otherMaterials], {
      owner: 'ui',
      default: firstMaterial!,
      section: 'appearance',
      order: 36,
      growing: true,
    }),
    'window.opacity': int({
      owner: 'ui',
      default: 80,
      min: MIN_WINDOW_OPACITY,
      max: MAX_WINDOW_OPACITY,
      step: 5,
      section: 'appearance',
      order: 37,
      // Only a material shows through.
      requires: [{ key: 'window.material', values: otherMaterials }],
    }),
    // Whether what enters and leaves (menus, dialogs, panels) animates;
    // "system" follows the system's request for reduced motion.
    'appearance.motion': enumOf(['system', 'full', 'reduced'], { owner: 'ui', default: 'system', section: 'appearance', order: 40 }),
    // The scroll wheel over a closed choice (a dropdown, a segmented control,
    // a tab strip, the rail, a scope selector) steps through its options;
    // off, the wheel scrolls what is under it, as in a browser.
    'appearance.wheelSteps': bool({ owner: 'ui', default: true, section: 'appearance', order: 45 }),

    // How long a close of a pane, tab or workspace can be undone, in
    // seconds (the web UI's Undo Close).
    'layout.undoClose': int({ owner: 'ui', default: 5, min: MIN_UNDO_CLOSE, max: MAX_UNDO_CLOSE, step: 1, section: 'layout', order: 10 }),
    // Ask before closing several terminals at once, which Undo Close can
    // take back; closing what an agent is working in always asks.
    'layout.confirmBulkClose': bool({ owner: 'ui', default: true, section: 'layout', order: 15 }),
    // The tabs that do not fit the tab bar's line wrap onto more rows, each
    // tab in sight, where by default they scroll sideways in one line (the
    // web UI's Workspace.tsx TabBar); the bar then grows and shrinks with
    // its rows, and the panes under it with it.
    'layout.wrapTabs': bool({ owner: 'ui', default: false, section: 'layout', order: 17 }),
    // Which way a swipe with Cmd held (Alt on Windows and Linux) goes
    // through the sidebar's tools or, over the left sidebar, the workspaces
    // (up and down) and the tabs (left and right), the web UI's swipe.ts: "standard" picks the next one where a
    // page would scroll down or right, "reversed" the one before; "auto" is
    // standard on macOS and reversed on Windows and Linux, a value every
    // client of the hub can share.
    'layout.swipeTools': enumOf(['auto', 'standard', 'reversed'], { owner: 'ui', default: 'auto', section: 'layout', order: 20 }),
    'layout.swipeTabs': enumOf(['auto', 'standard', 'reversed'], { owner: 'ui', default: 'auto', section: 'layout', order: 30 }),

    'terminal.fontFamily': text({ owner: 'ui', default: '', section: 'terminal', group: 'text', order: 10, growing: true }),
    'terminal.cjkFontFamily': text({ owner: 'ui', default: '', section: 'terminal', group: 'text', order: 15, growing: true }),
    'terminal.fontSize': number({ owner: 'ui', default: 13, min: 6, max: 40, step: 1, section: 'terminal', group: 'text', order: 20 }),
    'terminal.fontWeight': enumOf(['regular', 'medium'], {
      owner: 'ui',
      default: 'regular',
      section: 'terminal',
      group: 'text',
      order: 30,
    }),
    'terminal.lineHeight': number({
      owner: 'ui',
      default: 1.05,
      min: 0.8,
      max: 2,
      step: 0.05,
      section: 'terminal',
      group: 'text',
      order: 40,
    }),
    // A thin bar by default, as text fields and editors show it; programs
    // may ask for another shape (DECSCUSR).
    'terminal.cursorStyle': enumOf(['block', 'bar', 'underline'], {
      owner: 'ui',
      default: 'bar',
      section: 'terminal',
      group: 'cursor',
      order: 50,
    }),
    // The bar's and the underline's thickness, in CSS pixels.
    'terminal.cursorWidth': number({
      owner: 'ui',
      default: 1,
      min: 0.5,
      max: 4,
      step: 0.5,
      section: 'terminal',
      group: 'cursor',
      order: 55,
      // A block has no thickness of its own.
      requires: [{ key: 'terminal.cursorStyle', values: ['bar', 'underline'] }],
    }),
    'terminal.cursorBlink': bool({ owner: 'ui', default: true, section: 'terminal', group: 'cursor', order: 60 }),
    'terminal.scrollback': int({
      owner: 'ui',
      default: 10000,
      min: 0,
      max: MAX_SCROLLBACK,
      step: 1000,
      section: 'terminal',
      group: 'behavior',
      order: 70,
    }),
    'terminal.bell': enumOf(['none', 'sound', 'visual'], {
      owner: 'ui',
      default: 'visual',
      section: 'terminal',
      group: 'behavior',
      order: 80,
    }),
    'terminal.optionIsMeta': bool({ owner: 'ui', default: false, section: 'terminal', group: 'behavior', order: 90 }),
    // LaTeX formulas in panes shown rendered under the pointer.
    'terminal.mathHover': bool({ owner: 'ui', default: true, section: 'terminal', group: 'behavior', order: 100 }),
    'terminal.copyOnSelect': bool({ owner: 'ui', default: false, section: 'terminal', group: 'clipboard', order: 110 }),
    // What a program's clipboard write (OSC 52) does.
    'terminal.programClipboard': enumOf(['auto', 'ask', 'off'], {
      owner: 'ui',
      default: 'auto',
      section: 'terminal',
      group: 'clipboard',
      order: 120,
    }),

    // Terminal colors: a scheme per theme, then the user's own colors,
    // which replace the scheme's.
    'terminal.colorScheme.dark': enumOf(SCHEMES, { owner: 'ui', default: 'default', section: 'colors', order: 10, growing: true }),
    'terminal.colorScheme.light': enumOf(SCHEMES, { owner: 'ui', default: 'default', section: 'colors', order: 20, growing: true }),
    'terminal.boldIsBright': bool({ owner: 'ui', default: false, section: 'colors', order: 30 }),
    ...themeColors('dark', 100),
    ...themeColors('light', 200),

    // Sounds, the system's notifications and the badge, each on by
    // default, with droid silent (sounds only).
    'notifications.sound': bool({ owner: 'ui', default: true, section: 'notifications', order: 10 }),
    'notifications.system': bool({ owner: 'ui', default: true, section: 'notifications', order: 20 }),
    'notifications.badge': bool({ owner: 'ui', default: true, section: 'notifications', order: 30 }),
    'notifications.mutedAgents': stringList({ owner: 'ui', default: ['droid'], options: AGENTS, section: 'notifications', order: 40 }),
    // Whether paired phones receive lock-screen push notifications while the
    // desktop app is in use (carried on /ws presence heartbeats so remote hubs
    // honor the local UI preference too).
    'notifications.mobileWhenDesktop': enumOf(['suppress_active', 'suppress_open', 'always'], {
      owner: 'ui',
      default: 'suppress_active',
      section: 'notifications',
      order: 50,
    }),
    // Whether the desktop app looks for a newer release when it starts.
    'notifications.updates': bool({ owner: 'ui', default: true, section: 'notifications', order: 60 }),
  },
});
