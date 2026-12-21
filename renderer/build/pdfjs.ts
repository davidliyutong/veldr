import type { BuildContribution } from '../build';
import { PDFJS_ASSETS, pdfData } from '../src/lib/vendor/pdfjs/assets.ts';
import { scopePdfViewerCss } from '../src/lib/vendor/pdfjs/scope.ts';
// pdf.js fetches data while it reads a PDF: CMaps for
// CJK fonts, the 14 standard fonts, WebAssembly image decoders and an ICC
// profile. They are served from the UI's own origin under
// assets/pdfjs/ (PDFJS_ASSETS), copied from pdfjs-dist into the build and
// served by Vite in development; the scripting sandbox's QuickJS is left
// out (the UI runs no PDF scripts). Their licenses go to licenses.md.
export default {
  dependency: 'pdfjs-dist',
  assets: Object.values(pdfData).map((url) => ({
    from: url.slice(PDFJS_ASSETS.length),
    to: url.slice(1),
    include: (name: string) => !name.includes('/') && !/^(LICENSE|quickjs)/.test(name),
  })),
  notices(read, files) {
    const version = JSON.parse(read('package.json')).version;
    let out = `\n## Data files of pdf.js (pdfjs-dist ${version}): CMaps, standard fonts, WebAssembly decoders, ICC profile\n`;
    for (const path of files) if (path.includes('/LICENSE') && !path.includes('QUICKJS')) out += `\n### ${path}\n\n${read(path)}\n`;
    return out;
  },
  pre: true,
  transform(code, id) {
    const [path, query = ''] = id.split('?');
    // The stylesheet itself, not a module of its text or URL.
    if (!/[\\/]pdfjs-dist[\\/]web[\\/]pdf_viewer\.css$/.test(path) || /(^|&)(raw|url)\b/.test(query)) return null;
    const scoped = scopePdfViewerCss(code);
    if (scoped === undefined) throw Error(`${id}: pdf.js's stylesheet has a rule ./scope.ts cannot scope to the PDF view`);
    return scoped;
  },
} satisfies BuildContribution;
