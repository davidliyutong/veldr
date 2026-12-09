// Where the reader of a PDF was (lib/docViewState.ts): the page, the zoom
// and how far the document was scrolled, as fractions, since its size
// changes with the zoom and the pane.
import { defineDocViewKind, isPosInt, isRatio, roundRatio } from '../../lib/docViewState';

export interface PdfDocViewState {
  kind: 'pdf';
  page: number;
  /** pdf.js's currentScaleValue (isValidPdfScaleValue). */
  scaleValue: string;
  scrollTopRatio: number;
  scrollLeftRatio: number;
}

const PRESET_SCALES = new Set(['auto', 'page-width', 'page-fit', 'page-actual', 'page-height']);

/** Whether s is a preset of pdf.js's currentScaleValue or a zoom factor it takes. */
export function isValidPdfScaleValue(s: unknown): s is string {
  if (typeof s !== 'string' || s.length === 0 || s.length > 64) return false;
  if (PRESET_SCALES.has(s)) return true;
  if (!/^\d+(?:\.\d+)?$/.test(s)) return false;
  const n = Number(s);
  return Number.isFinite(n) && n >= 0.05 && n <= 20;
}

export const pdfDocView = defineDocViewKind<PdfDocViewState>({
  kind: 'pdf',
  valid: (o) => isPosInt(o.page) && isValidPdfScaleValue(o.scaleValue) && isRatio(o.scrollTopRatio) && isRatio(o.scrollLeftRatio),
  isDefault: (s) => s.page <= 1 && s.scaleValue === 'auto' && s.scrollTopRatio <= 0 && s.scrollLeftRatio <= 0,
  stored: (s) => ({
    kind: 'pdf',
    page: Number.isFinite(s.page) && s.page >= 1 ? Math.floor(s.page) : 1,
    scaleValue: isValidPdfScaleValue(s.scaleValue) ? s.scaleValue : 'auto',
    scrollTopRatio: roundRatio(s.scrollTopRatio),
    scrollLeftRatio: roundRatio(s.scrollLeftRatio),
  }),
});
