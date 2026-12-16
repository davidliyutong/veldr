// The PDF viewer (docs/features/06-quick-look-and-files.md): pdf.js drawing
// the PDFs the app's panes show, offered to them as PdfViewerService. A part
// of the app that is always on, loaded with the first PDF shown.
import type { PluginDef } from '@host/contributions';
import { manifestBase } from '@host/manifest';
import { PdfViewerService } from '@host/services';
import { pdfManifest } from './manifest';
import { PdfView } from './PdfView';

export const pdfPlugin: PluginDef = {
  ...manifestBase(pdfManifest),
  activate(ctx) {
    ctx.services.provide(PdfViewerService, { PdfView });
  },
};
