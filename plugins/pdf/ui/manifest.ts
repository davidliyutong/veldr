// Lightweight static manifest for the PDF Viewer plugin: shared by the lazy
// shell in plugins/index.ts and the full plugin in index.ts.
import { FileText } from 'lucide-react';
import type { LazyPluginStub } from '@host/manifest';

export const pdfManifest = {
  id: 'pdf',
  title: 'pdf.title',
  description: 'pdf.description',
  icon: FileText,
  enableSetting: null,
  activationEvents: ['onService:pdf.viewer'],
} as const satisfies LazyPluginStub;
