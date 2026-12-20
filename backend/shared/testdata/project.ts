import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tempDir } from './tempdir.ts';

export function sampleProject(wide = 0) {
  const dir = tempDir('project-');
  const add = (file: string, text = 'needle\n') => {
    mkdirSync(join(dir, file, '..'), { recursive: true });
    writeFileSync(join(dir, file), text);
  };
  mkdirSync(join(dir, '.git'));
  add('.gitignore', '*.log\n');
  add('src/.gitignore', '!keep.log\nlost.ts\n');
  add('.gitattributes', '*.js linguist-generated\nvendor/** linguist-vendored\n');
  add('src/.gitattributes', 'real.js -linguist-generated\n');
  for (const file of [
    '.hidden.ts',
    'src/keep.log',
    'src/excluded.log',
    'src/lost.ts',
    'src/real.js',
    'bundle.js',
    'vendor/lib.ts',
    'private/file.ts',
  ])
    add(file);
  add('image.bin', '\0needle');
  chmodSync(join(dir, 'private'), 0);
  symlinkSync('src', join(dir, 'alias'));
  for (let i = 0; i < wide; i++) add('wide/' + i + '.txt');
  return dir;
}

export const readable = [
  '.hidden.ts',
  'bundle.js',
  ...(process.getuid?.() === 0 ? ['private/file.ts'] : []),
  'src/keep.log',
  'src/real.js',
  'vendor/lib.ts',
];

export function escapedProject() {
  const dir = tempDir('project-ignore-');
  mkdirSync(join(dir, '.git'));
  mkdirSync(join(dir, 'src', 'nested'), { recursive: true });
  writeFileSync(
    join(dir, '.gitignore'),
    ['\\#cache', '\\!local', 'literal\\*', 'src/**/temp', 'src/**/file?.ts', '!src/nested/file1.ts', ''].join('\r\n'),
  );
  for (const name of [
    '#cache',
    '!local',
    'literal*',
    'literalx',
    'src/temp',
    'src/nested/temp',
    'src/file1.ts',
    'src/nested/file1.ts',
    'src/nested/file2.ts',
  ])
    writeFileSync(join(dir, name), 'needle\n');
  return dir;
}

export const escapedVisible = ['literalx', 'src/nested/file1.ts'];
