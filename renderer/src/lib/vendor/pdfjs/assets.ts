/** The PDF reader and packager share each fetch URL. */
export const PDFJS_ASSETS = '/assets/pdfjs/';
export const pdfData = {
  cMapUrl: PDFJS_ASSETS + 'cmaps/',
  standardFontDataUrl: PDFJS_ASSETS + 'standard_fonts/',
  wasmUrl: PDFJS_ASSETS + 'wasm/',
  iccUrl: PDFJS_ASSETS + 'iccs/',
} as const;
export const PDF_VIEW_CLASS = 'pdf-view';
