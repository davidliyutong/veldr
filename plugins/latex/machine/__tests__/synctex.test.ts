// Only a fixed, trusted fixture. Shell escape restrictions alone would not
// isolate arbitrary TeX documents from the machine's files.
import { execFileSync } from 'node:child_process';
import { writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'bun:test';
import { extendedDescribe } from '../../../../backend/shared/testdata/extended.ts';
import { tempDir } from '../../../../backend/shared/testdata/tempdir.ts';

extendedDescribe('SyncTeX toolchain', () => {
  test.skipIf(process.platform === 'win32' || !process.env.EXTENDED_TESTS || !Bun.which('pdflatex') || !Bun.which('synctex'))(
    'requires pdflatex and synctex: a trusted two-file PDF maps a source line to page two and back',
    () => {
      const dir = tempDir('synctex-');
      const env = { HOME: dir, TMPDIR: dir, PATH: process.env.PATH, openin_any: 'p', openout_any: 'p' };
      const options = { cwd: dir, env, timeout: 15000, maxBuffer: 1 << 20, encoding: 'utf8' } as const;
      const main = String.raw`\documentclass{article}
\begin{document}
First page.
\newpage
\input{second}
\end{document}
`;
      writeFileSync(join(dir, 'main.tex'), main);
      writeFileSync(join(dir, 'second.tex'), 'Second page.\n');
      execFileSync('pdflatex', ['-no-shell-escape', '-interaction=nonstopmode', '-halt-on-error', '-synctex=1', 'main.tex'], options);
      expect(readFileSync(join(dir, 'main.pdf')).subarray(0, 5).toString()).toBe('%PDF-');
      const result = execFileSync('synctex', ['view', '-i', '1:1:second.tex', '-o', 'main.pdf'], options);
      expect(result).toMatch(/^Page:2$/m);
      const x = /^x:([\d.]+)$/m.exec(result)?.[1];
      const y = /^y:([\d.]+)$/m.exec(result)?.[1];
      expect(x && y).toBeTruthy();
      const back = execFileSync('synctex', ['edit', '-o', `2:${x}:${y}:main.pdf`], options);
      expect(back).toMatch(/^Input:.*second\.tex$/m);
      expect(back).toMatch(/^Line:1$/m);
    },
    45000,
  );
});
