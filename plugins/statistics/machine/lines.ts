import { languageOf, languageRules } from '../../../backend/shared/contracts/languages.ts';
import type { Summary } from '../protocol.ts';

type Row = Summary['languages'][number];

/** Approximate physical lines, no parser or grammar loader on a node.
 * Track normal quoted strings within a line and block comments across lines. */
export function countFile(name: string, data: Buffer): Row {
  const text = data.toString('utf8');
  const id = languageOf(name, text) ?? 'unknown';
  const { line, block } = languageRules.get(id) ?? {};
  const row = { id, files: 1, bytes: data.length, lines: 0, blank: 0, comments: 0, code: 0 };
  const endings = /\r\n?|\n/g;
  let inBlock = false;
  for (let start = 0; start < text.length;) {
    const nl = endings.exec(text);
    const s = text.slice(start, nl?.index);
    start = nl ? endings.lastIndex : text.length;
    row.lines++;
    if (!s.trim()) {
      row.blank++;
      continue;
    }
    let quote = '',
      code = false;
    for (let i = 0; i < s.length;) {
      if (inBlock && block) {
        const end = s.indexOf(block[1], i);
        if (end === -1) break;
        i = end + block[1].length;
        inBlock = false;
      } else if (quote) {
        if (s[i] === '\\') i++;
        else if (s[i] === quote) quote = '';
        i++;
      } else if (block && s.startsWith(block[0], i)) {
        inBlock = true;
        i += block[0].length;
      } else if (line && s.startsWith(line, i)) break;
      else {
        const ch = s[i++];
        if (/\s/.test(ch)) continue;
        code = true;
        if (!block) break;
        if (ch === '"' || ch === "'" || ch === '`') quote = ch;
      }
    }
    if (code) row.code++;
    else row.comments++;
  }
  return row;
}
