// pdf.js (pdfjs-dist, Apache-2.0), loaded with the first PDF a pane shows:
// the library, its viewer components and their stylesheet are a chunk of
// their own. Its worker and the data it fetches while it reads a file
// (CMaps for CJK fonts, the standard fonts, the WebAssembly image
// decoders, an ICC profile) are assets of the UI's own origin
// (vite.config.ts pdfjsAssets), which the UI's CSP allows as it is
// (worker-src 'self', connect-src 'self', 'wasm-unsafe-eval' for the
// decoders). pdf.js never runs a PDF's scripts here (no scripting
// manager) and is told not to compile code (isEvalSupported: false).
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { t } from '../i18n';

/** Where the data pdf.js fetches is served (with a trailing slash). */
export const PDFJS_ASSETS = '/assets/pdfjs/';

export type PdfLib = typeof import('pdfjs-dist');
export type PdfViewerLib = typeof import('pdfjs-dist/web/pdf_viewer.mjs');

export interface PdfJs {
  lib: PdfLib;
  viewer: PdfViewerLib;
}

let loading: Promise<PdfJs> | undefined;

/** pdf.js, loaded once. */
export function loadPdfJs(): Promise<PdfJs> {
  loading ??= (async () => {
    const lib = await import('pdfjs-dist');
    lib.GlobalWorkerOptions.workerSrc = workerUrl;
    // The viewer components take the library from here.
    (globalThis as { pdfjsLib?: unknown }).pdfjsLib = lib;
    const [viewer] = await Promise.all([import('pdfjs-dist/web/pdf_viewer.mjs'), import('pdfjs-dist/web/pdf_viewer.css')]);
    return { lib, viewer };
  })().catch((e: unknown) => {
    loading = undefined;
    throw e;
  });
  return loading;
}

/** What getDocument takes besides the file: where its data is, and no
 * code compiled from a PDF. */
export const documentOptions = {
  cMapUrl: `${PDFJS_ASSETS}cmaps/`,
  cMapPacked: true,
  standardFontDataUrl: `${PDFJS_ASSETS}standard_fonts/`,
  wasmUrl: `${PDFJS_ASSETS}wasm/`,
  iccUrl: `${PDFJS_ASSETS}iccs/`,
  isEvalSupported: false,
  enableXfa: false,
} as const;

const argsOf = (el: Element): Record<string, unknown> => {
  try {
    return JSON.parse(el.getAttribute('data-l10n-args') ?? '{}') as Record<string, unknown>;
  } catch {
    return {};
  }
};

/** The few texts pdf.js's viewer and annotation layer write, in the app's
 * language (its own localization would fetch Fluent files): pdf.js's L10n
 * interface, as much of it as they use. */
export const pdfL10n = {
  getLanguage: () => document.documentElement.lang || 'en',
  getDirection: () => 'ltr',
  async get(id: string, args: Record<string, unknown> | null = null): Promise<string> {
    return text(id, args ?? {}) ?? '';
  },
  async translate(root: Element): Promise<void> {
    const els = [root, ...root.querySelectorAll('[data-l10n-id]')];
    for (const el of els) {
      const id = el.getAttribute('data-l10n-id');
      if (!id) continue;
      const s = text(id, argsOf(el));
      if (s === undefined) continue;
      if (id === 'pdfjs-page-landmark') el.setAttribute('aria-label', s);
      else if (id === 'pdfjs-text-annotation-type') el.setAttribute('alt', s);
      else if (id === 'pdfjs-show-comment-button') el.setAttribute('title', s);
      else el.textContent = s;
    }
  },
  async translateOnce(root: Element): Promise<void> {
    return this.translate(root);
  },
  pause() {},
  resume() {},
  async destroy() {},
};

function text(id: string, args: Record<string, unknown>): string | undefined {
  switch (id) {
    case 'pdfjs-page-landmark':
      return t('preview.pdf.pageLabel', { page: String(args.page ?? '') });
    case 'pdfjs-text-annotation-type':
      return t('preview.pdf.annotation', { type: String(args.type ?? '') });
    case 'pdfjs-show-comment-button':
      return t('preview.pdf.showComment');
    case 'pdfjs-annotation-date-time-string': {
      const d = typeof args.dateObj === 'number' ? new Date(args.dateObj) : undefined;
      return d ? d.toLocaleString(document.documentElement.lang || undefined) : '';
    }
  }
  return undefined;
}
