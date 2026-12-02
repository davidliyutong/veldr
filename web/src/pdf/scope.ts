// pdf.js's stylesheet (pdfjs-dist/web/pdf_viewer.css) is written for pdf.js's
// own viewer page, where it is the only stylesheet: besides the viewer's
// classes it styles generic ones (.sidebar, .dialog, .toggle-button,
// .popupMenu, …), the first two the app's too, and puts its custom
// properties and `color-scheme: light dark` on :root. Loaded as it is with
// the first PDF a pane shows, it restyled the app: the left sidebar took the
// look of pdf.js's floating sidebar (light-dark(#fff, #23222b), a purplish
// panel in the dark, 239px wide over the workspace, rounded, bordered,
// shadowed and padded), the dialogs its font, and the page's color scheme
// followed the system's, not the theme.
// The build scopes it to the PDF view (vite.config.ts pdfjsScopedCss): all
// its rules nested in one rule of PDF_VIEW_SCOPE, whose :where() keeps each
// rule's specificity what pdf.js wrote, and :root's declarations on the view
// itself but those the view inherits from the root (ROOT_PROPERTIES).

/** The class of the element a PDF is shown in (components/PdfView.tsx). */
export const PDF_VIEW_CLASS = 'pdf-view';

/** The rule pdf.js's stylesheet is nested in. */
export const PDF_VIEW_SCOPE = `:where(.${PDF_VIEW_CLASS})`;

/** The custom properties pdf.js's viewer sets on document.documentElement
 * (pdf_viewer.mjs docStyle.setProperty): its stylesheet's defaults of them
 * would hide the values set. */
export const ROOT_SET_BY_PDFJS: readonly string[] = ['--viewer-container-height'];

/** What pdf.js's :root rules declare that the view keeps inheriting from
 * the page's root: the color scheme, the theme's (styles/base.css), so the
 * view's toolbar and pdf.js's light-dark() colors follow the theme rather
 * than the system; and what pdf.js's viewer sets on the root. */
export const ROOT_PROPERTIES: readonly string[] = ['color-scheme', ...ROOT_SET_BY_PDFJS];

/** At-rules a style rule may hold. */
const NESTABLE = /^@(media|supports|container)\b/i;

const stripComments = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '');

/** pdf.js's stylesheet nested in PDF_VIEW_SCOPE; undefined when it holds
 * what that cannot keep as it was meant: a statement or an at-rule that has
 * to stay at the top level (@import, @font-face, @keyframes, …), :root in
 * a selector other than :root alone, or unbalanced blocks. */
export function scopePdfViewerCss(css: string): string | undefined {
  let out = '';
  // Where the text not yet copied to out starts, and where the current
  // prelude or declaration starts.
  let copied = 0;
  let start = 0;
  // Each open block: whether it is a :root rule.
  const open: boolean[] = [];
  let i = 0;
  while (i < css.length) {
    const c = css[i];
    if (c === '/' && css[i + 1] === '*') {
      const end = css.indexOf('*/', i + 2);
      if (end < 0) return undefined;
      i = end + 2;
    } else if (c === '"' || c === "'") {
      i++;
      while (i < css.length && css[i] !== c) i += css[i] === '\\' ? 2 : 1;
      if (i >= css.length) return undefined;
      i++;
    } else if (css.slice(i, i + 4).toLowerCase() === 'url(') {
      // An unquoted URL may hold what would otherwise end a declaration.
      const arg = css.slice(i + 4).trimStart();
      if (arg.startsWith('"') || arg.startsWith("'")) i += 4;
      else {
        const end = css.indexOf(')', i);
        if (end < 0) return undefined;
        i = end + 1;
      }
    } else if (c === '{') {
      const raw = css.slice(start, i);
      const prelude = stripComments(raw).trim();
      if (!open.length && prelude.startsWith('@') && !NESTABLE.test(prelude)) return undefined;
      const root = prelude === ':root';
      if (!root && /:root\b/i.test(prelude)) return undefined;
      if (root) {
        // The view itself: the rule nesting it.
        const at = raw.lastIndexOf(':root');
        out += css.slice(copied, start) + raw.slice(0, at) + '&' + raw.slice(at + ':root'.length);
        copied = i;
      }
      open.push(root);
      i++;
      start = i;
    } else if (c === ';' || c === '}') {
      if (!open.length) return undefined;
      if (open[open.length - 1]) {
        const name = /^\s*([\w-]+)\s*:/.exec(stripComments(css.slice(start, i)))?.[1];
        if (name && ROOT_PROPERTIES.includes(name)) {
          out += css.slice(copied, start);
          copied = c === ';' ? i + 1 : i;
        }
      }
      if (c === '}') open.pop();
      i++;
      start = i;
    } else i++;
  }
  if (open.length || stripComments(css.slice(start)).trim()) return undefined;
  return `${PDF_VIEW_SCOPE} {\n${out}${css.slice(copied)}\n}\n`;
}
