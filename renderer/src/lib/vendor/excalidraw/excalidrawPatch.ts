// Build-time patches of Excalidraw's published code, which vite.config.ts
// applies to the build and to Vite's dependency optimizer in development
// (where Excalidraw is bundled apart from the app's code).
//
// Fonts: each of Excalidraw's font faces names two sources, its file under
// window.EXCALIDRAW_ASSET_PATH (the copies the app serves,
// excalidrawAssets.ts) and then the same file on esm.sh,
// ExcalidrawFontFace.ASSETS_FALLBACK_URL, which nothing configures. The
// page's CSP (font-src 'self' data:) refuses that URL, and the browser
// reports it for every face as the face is made, whether or not the local
// file loads: some 230 errors each time a board opens, in development and
// in builds alike. The fallback becomes the local path, so no face names
// another origin.
//
// Locale: Excalidraw's zh-CN locale lacks some of its strings, which it
// shows in English. The strings of i18n/excalidraw.zh-CN.ts fill them in;
// the locale's own stay. Excalidraw reads a locale's module namespace (its
// named exports, one per group of strings), so a group the locale lacks
// becomes an export of its own.

/** Strings of a locale, nested as Excalidraw's are. */
export interface LocaleStrings {
  [key: string]: string | LocaleStrings;
}

/** The property Excalidraw keeps the fallback in, and where its value, a
 * template literal of the esm.sh URL, begins and ends. */
const FALLBACK_FIELD = '"ASSETS_FALLBACK_URL",';
const CDN_START = '`https://esm.sh/';
const CDN_END = '/dist/prod/`';

/** Whether code holds Excalidraw's CDN fallback. */
export const namesCdnFallback = (code: string): boolean => code.includes(FALLBACK_FIELD) && code.includes(CDN_START);

/** code with the fonts' fallback set to assetPath (on the page's own
 * origin); undefined when code does not set it as Excalidraw 0.18 does. */
export function withLocalFontFallback(code: string, assetPath: string): string | undefined {
  const field = code.indexOf(FALLBACK_FIELD);
  if (field < 0) return undefined;
  let start = field + FALLBACK_FIELD.length;
  while (code[start] === ' ' || code[start] === '\n') start++;
  if (!code.startsWith(CDN_START, start)) return undefined;
  const end = code.indexOf(CDN_END, start);
  if (end < 0) return undefined;
  // An absolute URL: Excalidraw resolves the fonts' files against it.
  const local = `new URL(${JSON.stringify(assetPath)}, location.href).href`;
  return code.slice(0, start) + local + code.slice(end + CDN_END.length);
}

/** The module of a locale of Excalidraw's published code, by its id (a
 * chunk named after the language and a hash: locales/zh-CN-LNUGB5OW.js). */
export const localeOf = (id: string): string | undefined =>
  /[\\/]@excalidraw[\\/]excalidraw[\\/]dist[\\/][^\\/]+[\\/]locales[\\/]([a-zA-Z]{2,3}(?:-[a-zA-Z]{2,4})?)-[A-Z0-9]+\.js$/.exec(id)?.[1];

/** A locale module's code with the strings of extra it lacks; undefined
 * when its exports are not one clause naming its default (its strings) as
 * Excalidraw 0.18's are. */
export function withLocaleStrings(code: string, extra: LocaleStrings): string | undefined {
  const clauses = [...code.matchAll(/export\s*\{([^}]*)\}\s*;?/g)];
  if (clauses.length !== 1) return undefined;
  const clause = clauses[0];
  const exports = clause[1]
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => {
      const [local, name = local] = s.split(/\s+as\s+/);
      return { local, name };
    });
  const strings = exports.find((e) => e.name === 'default')?.local;
  if (!strings) return undefined;
  const named = new Set(exports.map((e) => e.name));
  const groups = Object.keys(extra).filter((g) => !named.has(g));
  const added = [
    // A string the locale has (not empty) stays.
    `const __fill = (to, from) => { for (const [k, v] of Object.entries(from)) { if (typeof v === 'object') __fill((to[k] ??= {}), v); else if (!to[k]) to[k] = v; } };`,
    `__fill(${strings}, ${JSON.stringify(extra)});`,
    ...groups.map((g, i) => `const __group${i} = ${strings}[${JSON.stringify(g)}];`),
    groups.length ? `export { ${groups.map((g, i) => `__group${i} as ${g}`).join(', ')} };` : '',
  ].join('\n');
  const end = clause.index + clause[0].length;
  return `${code.slice(0, end)}\n${added}\n${code.slice(end)}`;
}

// The canvas receives pointerdown, then Excalidraw listens globally for
// the rest of the gesture. The main page never sees a portal's pointerup.
export function withCanvasGestures(code: string): string | undefined {
  const start = code.indexOf('this.onPointerMoveFromPointerDownHandler(');
  const cleanup = code.indexOf('this.missingPointerEventCleanupEmitter.clear()', start);
  const end = code.indexOf('.eventListeners.onKeyUp', cleanup);
  if (start < 0 || cleanup < 0 || end < 0) return;
  const events = /\bwindow\.(add|remove)EventListener\(/g;
  const body = code.slice(start, end);
  const target = /\b([\w$]+(?:\.target)?) instanceof HTMLElement\b/g;
  if (body.match(events)?.length !== 20 || body.match(target)?.length !== 2) return;
  const gestures = body
    .replace(events, 'this.interactiveCanvas.ownerDocument.defaultView.$1EventListener(')
    .replace(target, '($1?.nodeType===1 && $1.namespaceURI==="http://www.w3.org/1999/xhtml")');
  return code.slice(0, start) + gestures + code.slice(end);
}
