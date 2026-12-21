export const tools = ['pdflatex', 'xelatex', 'lualatex', 'synctex', 'bibtex', 'biber'] as const;
export interface ToolReport {
  available: (typeof tools)[number][];
  compiler?: boolean;
  graphics?: boolean;
}

// Only explicit literal paths are inputs. TeX expansion and extension search
// must never cause the host to discover further files on the machine.
export const MAX_SOURCE = 512 << 10;
export const MAX_TEXT = 2 << 20;
export const MAX_FILES = 32;
export const MAX_GRAPHICS = 16;
export const MAX_GRAPHIC_BYTES = 8 << 20;

function relative(name: string) {
  return (
    name.length <= 512 &&
    !name.toLowerCase().startsWith('out/') &&
    /^(?:[\p{L}\p{N}_][-\p{L}\p{N}_. ]*\/)*[\p{L}\p{N}_][-\p{L}\p{N}_. ]*$/u.test(name) &&
    !name.split('/').some((part) => /[. ]$/.test(part))
  );
}
export const texName = (name: string) => relative(name) && /\.tex$/i.test(name);
export const graphicName = (name: string) => relative(name) && /\.(?:png|jpe?g|pdf)$/i.test(name);

export function inputs(text: string) {
  const sources = new Set<string>();
  const graphics = new Set<string>();
  for (const source of text.split('\n')) {
    // Escapes cannot become a different real path by turning into spaces.
    const line = source.replace(/\\\\|\\%|%.*$/g, (m) => (m.startsWith('%') ? '' : '\0'));
    for (const m of line.matchAll(/\\(?:input|include)\s*\{([^{}]{1,512})\}/g)) {
      const raw = m[1].trim().replace(/^\.\//, '');
      const name = raw.slice(raw.lastIndexOf('/') + 1).includes('.') ? raw : raw + '.tex';
      if (texName(name)) sources.add(name);
    }
    for (const m of line.matchAll(/\\includegraphics\*?\s*(?:\[[^\]\r\n]{0,1024}\]\s*)?\{([^{}]{1,512})\}/g)) {
      const name = m[1].trim().replace(/^\.\//, '');
      if (graphicName(name)) graphics.add(name);
    }
  }
  return { sources, graphics };
}
