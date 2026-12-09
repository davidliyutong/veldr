// The Content-Security-Policy of the app's pages, which the shell serves
// itself (uiAssets.ts; in development its Vite proxy, devMode.ts).

/** The policy of the UI's pages. 'unsafe-inline' styles are needed by React
 * inline styles; scripts come only from the page's origin. 'wasm-unsafe-eval'
 * lets the page compile WebAssembly (the terminal emulator); it does not
 * allow eval or inline scripts. Browser panes and VS Code run in isolated
 * native WebContentsViews, so the UI frames only `'self'`. */
export function appCSP(): string {
  return (
    "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; " +
    "img-src 'self' data: blob:; media-src 'self' blob:; font-src 'self' data:; connect-src 'self'; " +
    "frame-src 'self'; worker-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'self'; form-action 'self'"
  );
}

const LOOPBACK_NAMES = new Set(['127.0.0.1', 'localhost', '[::1]']);

/** The policy of Vite-proxied pages in development: appCSP's framing,
 * object and base restrictions, with Vite's React Fast Refresh inline
 * preamble and its HMR HTTP/WebSocket connections to the loopback Vite
 * origin only. Throws for an origin that is not loopback http(s). */
export function devAppCSP(viteOrigin: string): string {
  const u = new URL(viteOrigin);
  if ((u.protocol !== 'http:' && u.protocol !== 'https:') || !LOOPBACK_NAMES.has(u.hostname.toLowerCase())) {
    throw new Error(`devAppCSP requires a loopback Vite origin, got ${viteOrigin}`);
  }
  const wsOrigin = `${u.protocol === 'https:' ? 'wss:' : 'ws:'}//${u.host}`;
  return (
    "default-src 'self'; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; " +
    `img-src 'self' data: blob:; media-src 'self' blob:; font-src 'self' data:; connect-src 'self' ${u.origin} ${wsOrigin}; ` +
    "frame-src 'self'; worker-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'self'; form-action 'self'"
  );
}
