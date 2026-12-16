export type Note = { line: number; name: string; kind: 'section' | 'missingEnd' | 'unexpectedEnd' | 'duplicate' | 'reference' };
export { MAX_SOURCE } from '../shared/contract.ts';
const key = /^[a-zA-Z0-9_:.+/-]{1,128}$/;
export function citationText(value: string) {
  return key.test(value) ? '\\cite{' + value + '}' : undefined;
}

// The import dialog and local citation search share one header scanner.
// Keep line breaks when stripping comments, including inside a split header.
export function* citationKeys(text: string) {
  const source = text.replace(/\\\\|\\%|%[^\n]*/g, (m) => (m.startsWith('%') ? '' : m));
  const header = /(?:^|[})])[ \t]*@(?!comment\b|string\b|preamble\b)[a-z]+\s*[{(]\s*([^\s,]{1,128})\s*,/gim;
  let line = 1;
  let offset = 0;
  for (const match of source.matchAll(header)) {
    if (!key.test(match[1])) continue;
    while (offset < match.index!) {
      if (source[offset] === '\n') line++;
      offset++;
    }
    yield { name: match[1], line };
  }
}

export function hasKey(text: string, name: string) {
  const id = name.toLowerCase();
  for (const entry of citationKeys(text)) if (entry.name.toLowerCase() === id) return true;
  return false;
}

export function citationIndex(sources: ReadonlyMap<string, string>) {
  const entries = new Map<string, { name: string; file: string; line: number; duplicate?: { file: string; line: number } }>();
  for (const [file, text] of sources) {
    for (const { name, line } of citationKeys(text)) {
      const id = name.toLowerCase();
      const existing = entries.get(id);
      if (existing) existing.duplicate ??= { file, line };
      else entries.set(id, { name, file, line });
    }
  }
  return [...entries.values()];
}

/** Structural hints from the current buffer. No macro expansion or file
 * resolution. Escaped percent signs remain ordinary text. */
export function outline(text: string, bib = false) {
  const notes: Note[] = [];
  const stack: { name: string; line: number }[] = [];
  const keys = new Map<string, number>();
  const labels = new Set<string>();
  const names = new Set<string>();
  if (bib) {
    for (const { name, line } of citationKeys(text)) {
      const id = name.toLowerCase();
      const duplicate = labels.has(id);
      if (!duplicate) keys.set(name, line);
      labels.add(id);
      notes.push({ line, name, kind: duplicate ? 'duplicate' : 'reference' });
    }
    return { notes, bibliographies: [], keys };
  }
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = i + 1;
    const source = lines[i].replace(/\\\\|\\%|%.*$/g, (m) => (m.startsWith('%') ? '' : '  '));
    for (const m of source.matchAll(
      /\\(begin|end|(?:sub){0,2}section|chapter|title|label|bibliography|addbibresource)\*?\s*\{([^{}]{1,256})\}/g,
    )) {
      const [, command, name] = m;
      if (command === 'begin') stack.push({ name, line });
      else if (command === 'end') {
        if (stack.at(-1)?.name === name) stack.pop();
        else notes.push({ line, name, kind: 'unexpectedEnd' });
      } else if (command === 'label') {
        if (labels.has(name)) notes.push({ line, name, kind: 'duplicate' });
        labels.add(name);
      } else if (command === 'bibliography' || command === 'addbibresource') {
        for (const part of command === 'bibliography' ? name.split(',') : [name]) {
          const file = part.trim();
          if (/^[\p{L}\p{N}_-]+(?:\.bib)?$/iu.test(file)) names.add(/\.bib$/i.test(file) ? file : file + '.bib');
        }
      } else notes.push({ line, name, kind: 'section' });
    }
  }
  for (const item of stack) notes.push({ ...item, kind: 'missingEnd' });
  return { notes: notes.sort((a, b) => a.line - b.line), bibliographies: [...names], keys };
}
