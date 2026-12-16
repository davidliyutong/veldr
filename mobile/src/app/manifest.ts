// What the platform draws of the app around its page: the installed app's
// manifest (its splash, its first status bar) and the colors index.html
// gives the status bar and the browser's bar before the app runs
// (app/appearance.ts sets them for the theme in use afterwards). The page's
// top is a bar in the bars' grey (ui/appBar.css), so the bars the platform
// paints above it take that grey and continue it; the splash takes the
// page's background. Read by vite.config.ts when the app is built.
import tokens from '../../../spec/tokens.json' with { type: 'json' };
import { APP_NAME } from '../brand.ts';
import { en } from '../i18n/en.ts';

/** The status bar's and the browser's bar's color in a theme: the bars'
 * grey (the `sidebar` token), the color of the page's top bar. */
export const barColor = (kind: 'dark' | 'light'): string => tokens.color.sidebar[kind];

/** The page's own background in a theme (the `background` token). */
export const pageColor = (kind: 'dark' | 'light'): string => tokens.color.background[kind];

/** The installed app's manifest. One color each, the dark theme's: a
 * manifest has none per color scheme, and the app follows the system's
 * until the user chooses. */
export function webManifest() {
  return {
    name: APP_NAME,
    short_name: APP_NAME,
    description: en['app.description'],
    lang: 'en',
    start_url: '/?source=pwa',
    scope: '/',
    display: 'standalone',
    background_color: pageColor('dark'),
    theme_color: barColor('dark'),
    icons: [
      { src: '/icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any' },
      { src: '/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any maskable' },
      { src: '/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any maskable' },
    ],
  };
}

/** index.html with its placeholders filled: the app's name and
 * description, and the bars' color of each color scheme. */
export function fillIndexHtml(html: string): string {
  return html
    .replaceAll('%APP_NAME%', APP_NAME)
    .replaceAll('%THEME_COLOR_DARK%', barColor('dark'))
    .replaceAll('%THEME_COLOR_LIGHT%', barColor('light'))
    .replaceAll('%APP_DESCRIPTION%', en['app.description']);
}
