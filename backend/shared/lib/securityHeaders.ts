// The headers every answer of the hub (kernel/http/app.ts) and of the
// desktop shell's own pages (desktop/src/uiAssets.ts, its Vite proxy in
// development) carries.
//
// Zero imports: the desktop shell's main process imports it as it is.

/** Headers of every answer. Same-origin requests keep their Origin (a POST
 * under no-referrer would carry "Origin: null", which the hub's guard
 * refuses); other sites get no referrer. */
export const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'same-origin',
  'Cross-Origin-Opener-Policy': 'same-origin',
};
