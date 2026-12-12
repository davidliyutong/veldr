import { expect, test } from 'bun:test';
import { contentType } from './content.ts';

test('content types are never active', () => {
  for (const name of ['x.html', 'x.htm', 'x.js', 'x.mjs', 'x.xhtml', 'X.HTML'])
    expect([name, contentType(name)]).toEqual([name, 'text/plain; charset=utf-8']);
  const cases: Record<string, string> = {
    'a.mp4': 'video/mp4',
    'a.ts': 'text/plain; charset=utf-8',
    'a.md': 'text/markdown; charset=utf-8',
    'a.pdf': 'application/pdf',
    'a.png': 'image/png',
    'a.txt': 'text/plain; charset=utf-8',
    'a.svg': 'image/svg+xml',
    '/d.ir/noext': 'application/octet-stream',
    'a.unknownext': 'application/octet-stream',
  };
  for (const [name, want] of Object.entries(cases)) expect([name, contentType(name)]).toEqual([name, want]);
});
