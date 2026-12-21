import { expect, test } from 'bun:test';
import { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { extendedDescribe } from '../../../../backend/shared/testdata/extended.ts';
import { tempDir } from '../../../../backend/shared/testdata/tempdir.ts';
import { compileParams, nameSchema } from '../../protocol.ts';
import { newJob, reapJobs } from '../jobs.ts';
import { compile, execute, toolchain, type Toolchain } from '../compiler.ts';
import { source, readGraphic } from '../source.ts';

const signal = new AbortController().signal;
const chain: Toolchain = { platform: 'darwin', isolator: 'fixture', pdftex: 'fixture' };
const main = '主文档.tex';
const files = [
  { name: main, text: '\\documentclass{article}\n\\begin{document}\nFirst line.\n\n\\input{part}\n\\end{document}\n' },
  { name: 'part.tex', text: 'Chapter example.\n' },
];

test('compile and source parameters admit only relative TeX files, collision-free even on a case-insensitive volume', () => {
  for (const name of [
    '../x.tex',
    'sub/../x.tex',
    'a//x.tex',
    '/tmp/x.tex',
    '.secret.tex',
    './x.tex',
    'out/x.tex',
    'OUT/child.tex',
    '-option.tex',
    'a%cmd.tex',
    'x}{bad.tex',
    'x.tex\0',
    'x.lua',
    'x.tex\n',
  ])
    expect(nameSchema.safeParse(name).success, name).toBe(false);
  expect(nameSchema.parse('子目录/章节 1.tex')).toBe('子目录/章节 1.tex');
  expect(compileParams.safeParse({ main, files }).success).toBe(true);
  expect(compileParams.safeParse({ main, files: [...files, { name: 'Part.tex', text: 'duplicate' }] }).success).toBe(false);
  expect(compileParams.safeParse({ main, files, command: 'bad' }).success).toBe(false);
});

test('a source read stays under the approved root and rejects hardlinks and nested links', async () => {
  const dir = tempDir('source-');
  const outside = tempDir('outside-');
  writeFileSync(join(dir, main), '章节');
  expect((await source(dir, main, signal)).text).toBe('章节');
  writeFileSync(join(outside, 'other.tex'), 'secret');
  symlinkSync(outside, join(dir, 'alias'));
  await expect(source(join(dir, 'alias'), 'other.tex', signal, true)).rejects.toMatchObject({ code: 'denied' });
  linkSync(join(outside, 'other.tex'), join(dir, 'linked.tex'));
  for (const name of ['alias/other.tex', 'linked.tex', '../other.tex'])
    await expect(source(dir, name, signal)).rejects.toMatchObject({ code: 'denied' });
});

test('figures must be local regular images explicitly referenced by the supplied source', async () => {
  const root = tempDir('tex-graphics-');
  const name = '图.png';
  const figure = Buffer.from('89504e470d0a1a0a', 'hex');
  writeFileSync(join(root, name), figure);
  const input = { main, files: [{ name: main, text: '\\includegraphics[width=1cm]{图.png} % \\includegraphics{hidden.png}' }] };
  expect(compileParams.safeParse({ ...input, graphics: { root, names: [name] } }).success).toBe(true);
  for (const names of [['hidden.png'], [name, name], ['../outside.png'], ['out/preview.pdf']])
    expect(compileParams.safeParse({ ...input, graphics: { root, names } }).success).toBe(false);
  await expect(readGraphic(root, name, signal, false, 7)).rejects.toMatchObject({ code: 'too_large' });
  await expect(readGraphic(root, '../other.png', signal, false, 128)).rejects.toMatchObject({ code: 'denied' });
  writeFileSync(join(root, 'mismatch.pdf'), figure);
  await expect(readGraphic(root, 'mismatch.pdf', signal, false, 128)).rejects.toMatchObject({ code: 'bad_request' });
  symlinkSync(join(root, name), join(root, 'alias.png'));
  await expect(readGraphic(root, 'alias.png', signal, false, 128)).rejects.toMatchObject({ code: 'denied' });
});

test('snapshot names and sheet coordinates stay bound to this build only', async () => {
  const dir = tempDir('compiler-');
  const build = await compile({ main, files }, dir, chain, signal, async (root) => {
    expect(
      readdirSync(root)
        .filter((x) => !x.startsWith('.lease-v1-'))
        .sort(),
    ).toEqual(['!entry.tex', 'out', 'part.tex']);
    expect(readFileSync(join(root, '!entry.tex'), 'utf8')).toBe(files[0].text);
    writeFileSync(join(root, 'out/preview.pdf'), '%PDF-1.7');
    writeFileSync(
      join(root, 'out/preview.synctex'),
      [
        'SyncTeX Version:1',
        'Input:1:' + root + '/./!entry.tex',
        'Input:2:' + root + '/part.tex',
        'Input:3:/elsewhere/part.tex',
        'Content:',
        '{1',
        'x1,3:10000000,6000000',
        'g1,3:11000000,=',
        'x2,1:10000000,8000000',
        'x3,1:10000000,9000000',
        'x1,88:10,12',
        '}1',
        '',
      ].join('\n'),
    );
    return { code: 0, out: 'SHEET-HEIGHT:52000000\n', failure: '' };
  });
  expect(build.locations.map((p) => [p.file, p.line])).toEqual([
    [main, 3],
    ['part.tex', 1],
  ]);
  expect(build.locations[0].y).toBeCloseTo((46000000 * 72) / 72.27 / 65536 - 2);
  expect(build.locations[0].width).toBeGreaterThan(20);
  expect(readdirSync(dir)).toEqual([]);
});

test('compile errors carry the source path and cancellation releases every staged file', async () => {
  const dir = tempDir('compiler-');
  const failed = await compile({ main, files }, dir, chain, signal, async (root) => ({
    code: 1,
    failure: '',
    out: 'This is pdfTeX\n' + root + '\n./!entry.tex:3: Undefined control sequence.\n',
  }));
  expect(failed.error).toMatchObject({ file: main, line: 3 });
  expect(failed.log).not.toContain(dir);
  const ctl = new AbortController();
  await expect(
    compile({ main, files }, dir, chain, ctl.signal, async () => {
      ctl.abort();
      return { code: null, failure: 'aborted', out: '' };
    }),
  ).rejects.toMatchObject({ code: 'cancelled' });
  expect(readdirSync(dir)).toEqual([]);
});

test('housekeeping leaves a locked build, another directory and a copied marker untouched', async () => {
  const dir = tempDir('jobs-');
  const foreign = join(dir, 'latex-job-abc123');
  mkdirSync(foreign, { mode: 0o700 });
  const job = await newJob(dir);
  try {
    const [marker] = readdirSync(job.root);
    writeFileSync(join(foreign, marker!), '', { mode: 0o600 });
    writeFileSync(join(job.root, 'preview.tex'), 'private');
    await reapJobs(dir, Date.now() + 7200000);
    expect(existsSync(job.root)).toBe(true);
  } finally {
    job.close();
  }
  await reapJobs(dir);
  expect(existsSync(job.root)).toBe(true);
  await reapJobs(dir, Date.now() + 7200000);
  expect(readdirSync(dir)).toEqual(['latex-job-abc123']);
});

test('changing the build directory cannot publish a replacement PDF or delete the new occupant', async () => {
  const dir = tempDir('jobs-');
  let replacement = '';
  await expect(
    compile({ main, files }, dir, chain, signal, async (root) => {
      replacement = root;
      renameSync(root, join(dir, 'original'));
      mkdirSync(join(root, 'out'), { recursive: true, mode: 0o700 });
      writeFileSync(join(root, 'out', 'preview.pdf'), '%PDF-foreign');
      return { code: 0, failure: '', out: '' };
    }),
  ).rejects.toMatchObject({ code: 'failed' });
  await reapJobs(dir, Date.now() + 7200000);
  expect(readFileSync(join(replacement, 'out', 'preview.pdf'), 'utf8')).toBe('%PDF-foreign');
});

const installed = process.env.EXTENDED_TESTS ? await toolchain() : undefined;
extendedDescribe('system TeX Live', () => {
  test.skipIf(!installed)('requires system pdfTeX and an allowed sandbox for real multi-file SyncTeX', async () => {
    if (!installed) throw new Error('trusted system pdfTeX and isolator required');
    const dir = tempDir('tex-real-');
    const result = await compile({ main, files }, dir, installed, signal);
    expect(result.pdf?.length).toBeGreaterThan(100);
    expect(result.locations).toContainEqual(expect.objectContaining({ file: main, line: 3, page: 1 }));
    expect(result.locations).toContainEqual(expect.objectContaining({ file: 'part.tex', line: 1, page: 1 }));
    // Use the first real PDF as a figure, together with a repository JPEG.
    const root = tempDir('tex-images-');
    const names = ['first.pdf', 'frame.jpg'];
    writeFileSync(join(root, names[0]), Buffer.from(result.pdf!, 'base64'));
    writeFileSync(
      join(root, names[1]),
      readFileSync(new URL('../../../../native/gui-helper/src/testdata/jpeg-37x21-1.jpg', import.meta.url)),
    );
    const illustrated = await compile(
      {
        main,
        files: [
          {
            name: main,
            text: '\\documentclass{article}\\usepackage{graphicx}\\begin{document}Figures\\includegraphics[width=30pt]{first.pdf}\\includegraphics{frame.jpg}\\end{document}',
          },
        ],
        graphics: { root, names },
      },
      dir,
      installed,
      signal,
    );
    expect(illustrated.pdf?.length).toBeGreaterThan(100);
    expect(illustrated.graphics?.map((f) => f.name)).toEqual(names);
    expect(illustrated.graphics?.every((f) => f.stamp.length === 32)).toBe(true);
    expect(readdirSync(root).sort()).toEqual(names);
    const bad = await compile(
      { main, files: [{ name: main, text: files[0].text.replace('First line.', '\\notacommand') }] },
      dir,
      installed,
      signal,
    );
    expect(bad.error).toMatchObject({ file: main, line: 3 });
    const controller = new AbortController();
    await expect(
      compile({ main, files }, dir, installed, controller.signal, (root, chain, signal) => {
        const running = execute(root, chain, signal);
        controller.abort();
        return running;
      }),
    ).rejects.toMatchObject({ code: 'cancelled' });
    expect(existsSync(join(dir, 'preview.aux'))).toBe(false);
    expect(readdirSync(dir)).toEqual([]);
  });
});
