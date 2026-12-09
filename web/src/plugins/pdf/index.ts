// The PDF viewer (docs/features/06-quick-look-and-files.md): pdf.js drawing
// the PDFs the app's panes show, offered to them as PdfViewerService. A part
// of the app that is always on, loaded with the first PDF shown.
import { FileText } from 'lucide-react';
import type { PluginDef } from '../api';
import { PdfViewerService } from '../platform';
import { PdfView } from './PdfView';

export const pdfPlugin: PluginDef = {
  id: 'pdf',
  title: 'pdf.title',
  description: 'pdf.description',
  icon: FileText,
  enableSetting: null,
  activate(ctx) {
    ctx.services.provide(PdfViewerService, { PdfView });
  },
};
