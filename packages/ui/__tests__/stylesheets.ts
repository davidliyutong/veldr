export const uncommented = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, '');

/** A touch screen can leave a tapped element in :hover. Report positive
 * :hover selectors outside the guard, including rules nested in other blocks. */
export function unguardedHovers(css: string): string[] {
  const text = uncommented(css);
  const out: string[] = [];
  const stack: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === ';' || c === '}') {
      if (c === '}') stack.pop();
      start = i + 1;
    } else if (c === '{') {
      const prelude = text.slice(start, i).trim();
      stack.push(prelude);
      if (!prelude.startsWith('@') && !stack.some((at) => /^@media\s*\(hover:\s*hover\)$/.test(at))) {
        for (const selector of prelude.split(',').map((s) => s.trim())) {
          if (selector.replace(/:not\(:hover\)/g, '').includes(':hover')) out.push(selector);
        }
      }
      start = i + 1;
    }
  }
  return out;
}
