// Mermaid diagrams of rendered Markdown (```mermaid fenced blocks), drawn by
// the mermaid package, a chunk of its own loaded with the first diagram. The
// text is untrusted:
//  - mermaid runs with securityLevel 'strict' (labels sanitized by its
//    DOMPurify, no click handlers or scripts) and SVG text labels
//    (htmlLabels off), within the page's CSP, which allows no inline script;
//  - the SVG it makes is never put into the page: it becomes the source of an
//    <img> (a data: URL), where an SVG runs no script, loads nothing and
//    follows no link, and its <style> applies to itself alone;
//  - a source longer than MERMAID_MAX_SOURCE is refused before mermaid sees
//    it, and mermaid refuses more than MERMAID_MAX_EDGES edges.
// Diagrams take the colors of the design tokens of the theme in use
// (tokens.css) and are drawn again when it changes. Renders run one at a
// time; their results are kept by source and theme, so a block drawn again
// (a chat's message once it has arrived, a list scrolled back) shows its
// diagram at once.

import { useSyncExternalStore } from 'react';
import type { MermaidConfig } from 'mermaid';

/** The longest source drawn, in characters. */
export const MERMAID_MAX_SOURCE = 20_000;
/** The most edges a diagram may have (mermaid's own limit). */
export const MERMAID_MAX_EDGES = 500;
/** How long a block's source stays unchanged before it is drawn again. */
export const MERMAID_SETTLE_MS = 300;

/** Ids of the SVGs mermaid makes (and of its temporary elements, `d` + id). */
const ID_PREFIX = 'md-mermaid-';
/** Results kept by source and theme. */
const MAX_DIAGRAM_CACHE = 64;
/** A longer error message is cut to this many characters. */
const MAX_DETAIL = 200;
/** The UI's own sans-serif stack (styles/base.css): system fonts, which an
 * SVG drawn as an image can use, as the page's own font faces it cannot. */
const DIAGRAM_FONT = '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Noto Sans CJK SC", sans-serif';
const DIAGRAM_FONT_SIZE = '14px';
/** The document attributes the design tokens follow (appearance.ts). */
const THEME_ATTRIBUTES = ['data-theme', 'data-accent', 'data-contrast'];
const LIGHT = 'light';

/** Mermaid's theme variables by the design token each is taken from. */
const THEME_TOKENS: ReadonlyArray<readonly [token: string, variables: readonly string[]]> = [
  ['--ds-color-background', ['background', 'edgeLabelBackground', 'pieStrokeColor', 'pieSectionTextColor']],
  [
    '--ds-color-foreground',
    [
      'primaryTextColor',
      'textColor',
      'titleColor',
      'noteTextColor',
      'actorTextColor',
      'signalColor',
      'signalTextColor',
      'labelTextColor',
      'loopTextColor',
      'pieTitleTextColor',
      'pieLegendTextColor',
    ],
  ],
  ['--ds-color-hover', ['primaryColor', 'mainBkg', 'actorBkg', 'labelBoxBkgColor']],
  ['--ds-color-accent', ['secondaryColor', 'noteBkgColor', 'activationBkgColor']],
  ['--ds-color-sidebar', ['tertiaryColor', 'clusterBkg']],
  ['--ds-color-muted', ['lineColor']],
  ['--ds-color-faint', ['clusterBorder', 'noteBorderColor', 'actorLineColor', 'pieOuterStrokeColor']],
  ['--ds-accent', ['primaryBorderColor', 'nodeBorder', 'actorBorder', 'labelBoxBorderColor', 'activationBorderColor']],
  ['--ds-chart-blue', ['pie1']],
  ['--ds-chart-green', ['pie2']],
  ['--ds-chart-orange', ['pie3']],
  ['--ds-chart-purple', ['pie4']],
  ['--ds-chart-cyan', ['pie5']],
  ['--ds-chart-red', ['pie6']],
  ['--ds-chart-teal', ['pie7']],
  ['--ds-chart-yellow', ['pie8']],
];
/** Colors mermaid's color functions (khroma) read. */
const COLOR = /^(?:#[0-9a-f]{3,8}|rgba?\([\d\s.,%/]+\))$/i;

/** A drawn diagram: an SVG as an image's source, with its own size. */
export interface DiagramImage {
  src: string;
  width: number;
  height: number;
  /** The diagram's accessible title (`accTitle`), if it has one. */
  title?: string;
}

export type DiagramResult = { ok: true; image: DiagramImage } | { ok: false; detail: string };

// ---- the theme in use ----

const themeListeners = new Set<() => void>();
let themeObserver: MutationObserver | undefined;

function themeSnapshot(): string {
  const d = document.documentElement.dataset;
  return `${d.theme ?? ''}/${d.accent ?? ''}/${d.contrast ?? ''}`;
}

function subscribeTheme(listener: () => void): () => void {
  themeListeners.add(listener);
  if (!themeObserver) {
    themeObserver = new MutationObserver(() => {
      for (const l of themeListeners) l();
    });
    themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: THEME_ATTRIBUTES });
  }
  return () => {
    themeListeners.delete(listener);
    if (themeListeners.size) return;
    themeObserver?.disconnect();
    themeObserver = undefined;
  };
}

/** The theme in use (light or dark, the accent and the contrast), which the diagrams' colors
 * follow: it changes when the app's appearance does. */
export function useDiagramTheme(): string {
  return useSyncExternalStore(subscribeTheme, themeSnapshot, () => '');
}

/** Mermaid's configuration with the colors of the theme in use. */
export function mermaidConfig(): MermaidConfig {
  const root = document.documentElement;
  const style = getComputedStyle(root);
  const themeVariables: Record<string, string | boolean> = {
    darkMode: root.dataset.theme !== LIGHT,
    fontFamily: DIAGRAM_FONT,
    fontSize: DIAGRAM_FONT_SIZE,
  };
  for (const [token, variables] of THEME_TOKENS) {
    const value = style.getPropertyValue(token).trim();
    if (!COLOR.test(value)) continue;
    for (const v of variables) themeVariables[v] = value;
  }
  return {
    startOnLoad: false,
    securityLevel: 'strict',
    htmlLabels: false,
    suppressErrorRendering: true,
    maxTextSize: MERMAID_MAX_SOURCE,
    maxEdges: MERMAID_MAX_EDGES,
    theme: 'base',
    fontFamily: DIAGRAM_FONT,
    themeVariables,
  };
}

// ---- the SVG as an image ----

/** The SVG mermaid made as the source of an image: well-formed XML (mermaid
 * serializes HTML), its size that of its view box. Undefined when it has no
 * size. */
export function svgImage(svg: string): DiagramImage | undefined {
  const el = new DOMParser().parseFromString(svg, 'text/html').querySelector('svg');
  if (!el) return undefined;
  const box = (el.getAttribute('viewBox') ?? '')
    .trim()
    .split(/[\s,]+/)
    .map(Number);
  // Without a view box, the size of the SVG's own (a percentage is the page's).
  const own = (name: string) => {
    const v = el.getAttribute(name) ?? '';
    return v.includes('%') ? NaN : Number.parseFloat(v);
  };
  const width = box.length === 4 ? box[2] : own('width');
  const height = box.length === 4 ? box[3] : own('height');
  if (!(width > 0 && height > 0)) return undefined;
  el.setAttribute('width', String(width));
  el.setAttribute('height', String(height));
  // The page's layout (mermaid's max-width) is the <img>'s.
  el.removeAttribute('style');
  const title = el.querySelector(':scope > title')?.textContent?.trim();
  const xml = new XMLSerializer().serializeToString(el);
  return {
    src: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(xml)}`,
    width: Math.ceil(width),
    height: Math.ceil(height),
    ...(title ? { title } : undefined),
  };
}

// ---- rendering ----

type Mermaid = (typeof import('mermaid'))['default'];

let loading: Promise<Mermaid> | undefined;

function loadMermaid(): Promise<Mermaid> {
  loading ??= import('mermaid').then(
    (m) => m.default,
    (e: unknown) => {
      loading = undefined;
      throw e;
    },
  );
  return loading;
}

const diagramCache = new Map<string, DiagramResult>();
const cacheKey = (theme: string, source: string) => `${theme}\0${source}`;

/** The result already drawn for source in theme, if any. */
export function cachedDiagram(source: string, theme: string): DiagramResult | undefined {
  const key = cacheKey(theme, source);
  const hit = diagramCache.get(key);
  if (hit !== undefined) {
    diagramCache.delete(key);
    diagramCache.set(key, hit);
  }
  return hit;
}

function storeDiagram(key: string, result: DiagramResult) {
  if (diagramCache.has(key)) diagramCache.delete(key);
  else if (diagramCache.size >= MAX_DIAGRAM_CACHE) {
    const oldest = diagramCache.keys().next().value;
    if (oldest !== undefined) diagramCache.delete(oldest);
  }
  diagramCache.set(key, result);
}

/** The first line of an error, shortened. */
function errorDetail(e: unknown): string {
  const message = e instanceof Error ? e.message : String(e);
  const line = message.split('\n', 1)[0].trim();
  return line.length > MAX_DETAIL ? `${line.slice(0, MAX_DETAIL - 1)}…` : line;
}

let queue: Promise<unknown> = Promise.resolve();
let appliedTheme: string | undefined;
let seq = 0;

/** Runs renders one after the other: mermaid's configuration is global. */
function enqueue<T>(task: () => Promise<T>): Promise<T> {
  const run = queue.then(task, task);
  queue = run.catch(() => {});
  return run;
}

/** Draws source with the theme in use (`theme` is what the caller saw; the
 * colors are those of the theme when the render runs). A source that cannot
 * be drawn gives its error's first line. */
export function renderDiagram(source: string, theme: string): Promise<DiagramResult> {
  const hit = cachedDiagram(source, theme);
  if (hit) return Promise.resolve(hit);
  return enqueue(async (): Promise<DiagramResult> => {
    let mermaid: Mermaid;
    try {
      mermaid = await loadMermaid();
    } catch (e) {
      // Not kept: the next block tries again.
      return { ok: false, detail: errorDetail(e) };
    }
    const now = themeSnapshot();
    if (appliedTheme !== now) {
      mermaid.initialize(mermaidConfig());
      appliedTheme = now;
    }
    const id = `${ID_PREFIX}${++seq}`;
    let result: DiagramResult;
    try {
      const { svg } = await mermaid.render(id, source);
      const image = svgImage(svg);
      result = image ? { ok: true, image } : { ok: false, detail: '' };
    } catch (e) {
      result = { ok: false, detail: errorDetail(e) };
    } finally {
      document.getElementById(`d${id}`)?.remove();
      document.getElementById(id)?.remove();
    }
    storeDiagram(cacheKey(now, source), result);
    return result;
  });
}
