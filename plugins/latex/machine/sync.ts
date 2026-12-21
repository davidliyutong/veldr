import { posix } from 'node:path';
import { MAX_MAP, type Location } from '../protocol.ts';

// pdfTeX emits scaled TeX points measured down from the sheet top.
// PDF destinations use points up from the bottom of the unrotated sheet.
// Keep media height independent of the reader's zoom and cropped viewport.
const PT = 72 / (72.27 * 65536);
const valid = (n: number) => Number.isFinite(n) && Math.abs(n) < 1e6;

export function locations(raw: string, stdout: string, root: string, files: Map<string, number>): Location[] {
  if (!raw.startsWith('SyncTeX Version:1\n')) return [];
  const heights = [...stdout.matchAll(/^SHEET-HEIGHT:(\d+)\s*$/gm)].map((m) => Number(m[1]) * PT);
  if (!heights.length) return [];
  const tags = new Map<number, string>();
  const rows: Location[] = [];
  let page = 0;
  let lastV = 0;
  let previous: Location | undefined;
  for (const row of raw.split('\n')) {
    if (row.startsWith('Input:')) {
      const m = /^Input:(\d+):(.+)$/.exec(row);
      if (!m) continue;
      const name = posix.relative(root, posix.resolve(root, m[2]));
      const id = Number(m[1]);
      if (tags.has(id)) return [];
      if (files.has(name)) tags.set(id, name);
      continue;
    }
    if (/^(Magnification|Unit|X Offset|Y Offset):/.test(row) && !['Magnification:1000', 'Unit:1', 'X Offset:0', 'Y Offset:0'].includes(row))
      return [];
    if (row.startsWith('{')) {
      page = Number(row.slice(1));
      previous = undefined;
      lastV = 0;
      continue;
    }
    if (row.startsWith('}')) {
      page = 0;
      continue;
    }
    const height = heights[page - 1];
    if (!Number.isSafeInteger(page) || page <= 0 || !height || !valid(height)) continue;
    const match = /^([a-zA-Z(\[])(\d+),(\d+)(?:,\d+)?:([-\d]+),(=|-?\d+)(?::|$)/.exec(row);
    if (!match) continue;
    if (match[5] !== '=') lastV = Number(match[5]);
    // Character positions identify their real source, whereas a box
    // often points to the next paragraph or the enclosing input file.
    if (match[1] !== 'x' && match[1] !== 'g') continue;
    const file = tags.get(Number(match[2]));
    const line = Number(match[3]);
    if (!file || line < 1 || line > files.get(file)!) continue;
    const x = Number(match[4]) * PT;
    const y = height - lastV * PT;
    if (!valid(x) || !valid(y) || y < 0 || y > height || x < 0) continue;
    if (
      previous &&
      previous.file === file &&
      previous.line === line &&
      Math.abs(previous.y + 2 - y) < 1 &&
      x >= previous.x &&
      x <= previous.x + previous.width + 96
    ) {
      previous.width = Math.max(previous.width, x - previous.x + 2);
    } else {
      if (rows.length >= MAX_MAP) return [];
      previous = { file, line, page, x: Math.max(0, x - 10), y: y - 2, width: 12, height: 11 };
      rows.push(previous);
    }
  }
  return rows;
}
