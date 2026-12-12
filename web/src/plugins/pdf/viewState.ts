// Where the reader of a PDF was (lib/docViewState.ts): the page, the zoom,
// page-anchored PDF coordinates (pdf.js updateviewarea XYZ) when available,
// and scroll ratios as a fallback across zoom/layout changes.
import { defineDocViewKind, isPosInt, isRatio, roundRatio } from '../../lib/docViewState';

export interface PdfDocViewState {
  kind: 'pdf';
  page: number;
  /** pdf.js's currentScaleValue (isValidPdfScaleValue). */
  scaleValue: string;
  scrollTopRatio: number;
  scrollLeftRatio: number;
  /** Optional PDF user-space top coordinate on `page` (from pdf.js updateviewarea). */
  pageTop?: number;
  /** Optional PDF user-space left coordinate on `page` (from pdf.js updateviewarea). */
  pageLeft?: number;
}

const PRESET_SCALES = new Set(['auto', 'page-width', 'page-fit', 'page-actual', 'page-height']);

const isOptionalCoord = (v: unknown): boolean => v === undefined || (typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= 1e6);
const roundCoord = (v: number | undefined): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= 1e6 ? Math.round(v * 10) / 10 : undefined;

/** Whether s is a preset of pdf.js's currentScaleValue or a zoom factor it takes. */
export function isValidPdfScaleValue(s: unknown): s is string {
  if (typeof s !== 'string' || s.length === 0 || s.length > 64) return false;
  if (PRESET_SCALES.has(s)) return true;
  if (!/^\d+(?:\.\d+)?$/.test(s)) return false;
  const n = Number(s);
  return Number.isFinite(n) && n >= 0.05 && n <= 25;
}

export const pdfDocView = defineDocViewKind<PdfDocViewState>({
  kind: 'pdf',
  valid: (o) =>
    isPosInt(o.page) &&
    isValidPdfScaleValue(o.scaleValue) &&
    isRatio(o.scrollTopRatio) &&
    isRatio(o.scrollLeftRatio) &&
    isOptionalCoord(o.pageTop) &&
    isOptionalCoord(o.pageLeft),
  isDefault: (s) => s.page <= 1 && s.scaleValue === 'auto' && s.scrollTopRatio <= 0 && s.scrollLeftRatio <= 0,
  stored: (s) => {
    const pageTop = roundCoord(s.pageTop);
    const pageLeft = roundCoord(s.pageLeft);
    return {
      kind: 'pdf',
      page: Number.isFinite(s.page) && s.page >= 1 ? Math.floor(s.page) : 1,
      scaleValue: isValidPdfScaleValue(s.scaleValue) ? s.scaleValue : 'auto',
      scrollTopRatio: roundRatio(s.scrollTopRatio),
      scrollLeftRatio: roundRatio(s.scrollLeftRatio),
      ...(pageTop !== undefined ? { pageTop } : {}),
      ...(pageLeft !== undefined ? { pageLeft } : {}),
    };
  },
});
