import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, realpath, stat, writeFile } from 'node:fs/promises';
import { posix } from 'node:path';
import { run, type RunResult } from '../../../backend/machine/programs.ts';
import { openNoLinksAsync } from '../../../backend/machine/sys/fs.ts';
import { Fail } from '../../../backend/shared/lib/fail.ts';
import { readGraphic } from './source.ts';
import { MAX_GRAPHIC_BYTES } from '../shared/contract.ts';
import { nodeCompileParams, MAX_LOG, MAX_PDF, type Build, type CompileParams } from '../protocol.ts';
import { newJob } from './jobs.ts';
import { locations } from './sync.ts';

const MAX_SYNC = 8 << 20;

const outputs = ['aux', 'log', 'pdf', 'synctex', 'synctex(busy)', 'toc', 'out', 'lof', 'lot'];
export interface Toolchain {
  platform: 'darwin' | 'linux';
  pdftex: string;
  isolator: string;
  texlive?: string;
}

/** A PATH probe is informational only. Compilation uses the system
 * installation and a fixed isolation backend, with no unsandboxed retry. */
export async function toolchain(signal?: AbortSignal): Promise<Toolchain | undefined> {
  if (process.platform !== 'darwin' && process.platform !== 'linux') return;
  const mac = process.platform === 'darwin';
  try {
    const pdftex = await realpath(mac ? '/Library/TeX/texbin/pdftex' : '/usr/bin/pdftex');
    const isolator = mac ? '/usr/bin/sandbox-exec' : '/usr/bin/bwrap';
    const texlive = mac ? /^(\/usr\/local\/texlive\/\d{4})\/bin\/[a-z0-9_-]+\/pdftex$/.exec(pdftex)?.[1] : undefined;
    if (mac ? !texlive : pdftex !== '/usr/bin/pdftex') return;
    for (const file of [isolator, pdftex]) {
      const info = await stat(file);
      if (!info.isFile() || info.uid !== 0 || (info.mode & 0o022) !== 0 || !(info.mode & 0o111)) return;
    }
    // Installed Bubblewrap can still lack permission to create namespaces.
    // Check the actual isolation policy without running any TeX program.
    if (!mac) {
      const check = await run(
        isolator,
        [...linuxIsolation, '--ro-bind', '/bin/sh', '/bin/sh', '--size', '4096', '--tmpfs', '/tmp', '--', '/bin/sh', '-c', 'exit 0'],
        { env: { PATH: '/usr/bin:/bin', LANG: 'C' }, timeoutMs: 1500, signal },
      );
      if (check.code !== 0 || check.failure) return;
    }
    return { platform: process.platform, pdftex, isolator, texlive };
  } catch {
    return;
  }
}

// Sandbox parameters keep path data outside the profile language.
const profile = `(version 1)
(deny default)
(allow process-exec (literal (param "TEX")))
(allow file-read-metadata (path-ancestors (param "ROOT")) (path-ancestors (param "TEX")))
(allow file-read* (literal "/") (literal "/dev/null")
  (subpath "/System/Volumes/Preboot/Cryptexes/OS") (subpath "/System/Library")
  (subpath "/usr/lib") (subpath (param "DIST")) (subpath (param "ROOT")))
(allow file-write* ${outputs.map((_, i) => `(literal (param "O${i}"))`).join(' ')})
(allow sysctl-read)`;

const options = [
  '-fmt=pdflatex',
  '-progname=pdflatex',
  '-no-shell-escape',
  '-no-parse-first-line',
  '-interaction=nonstopmode',
  '-halt-on-error',
  '-file-line-error',
  '-synctex=-1',
  '-jobname=preview',
  '-output-directory=out',
];
const preamble = String.raw`\ifdefined\AddToHook\AddToHook{shipout/after}{\typeout{SHEET-HEIGHT:\number\pdfpageheight}}\fi\input{!entry.tex}`;

const system = [
  '/usr/lib',
  '/usr/lib64',
  '/lib',
  '/lib64',
  '/usr/share/texlive',
  '/usr/share/texmf',
  '/usr/share/fonts',
  '/etc/texmf',
  '/etc/fonts',
  '/var/lib/texmf',
  '/etc/ld.so.cache',
];
const linuxIsolation = [
  '--unshare-all',
  '--die-with-parent',
  '--cap-drop',
  'ALL',
  ...system.flatMap((path) => ['--ro-bind-try', path, path]),
];

function isolation(chain: Toolchain, root: string) {
  if (chain.platform === 'darwin') {
    const params = [
      'TEX=' + chain.pdftex,
      'ROOT=' + root,
      'DIST=' + chain.texlive,
      ...outputs.map((ext, i) => 'O' + i + '=' + root + '/out/preview.' + ext),
    ];
    return [chain.isolator, ...params.flatMap((p) => ['-D', p]), '-p', profile, chain.pdftex, ...options, preamble];
  }
  // The compiler writes only into a size-limited tmpfs. Only two
  // pre-created files are writable outside it, neither is a source.
  const transfer =
    'cd /work && "$@" && for ext in pdf synctex; do f=out/preview.$ext; if [ -f "$f" ] && [ ! -L "$f" ]; then /bin/cat "$f" > "/export/$ext" || exit 1; fi; done';
  return [
    chain.isolator,
    ...linuxIsolation,
    ...['/bin/sh', '/bin/cat', chain.pdftex].flatMap((path) => ['--ro-bind', path, path]),
    '--dev',
    '/dev',
    '--ro-bind',
    root,
    '/work',
    '--size',
    String(24 << 20),
    '--tmpfs',
    '/work/out',
    ...['pdf', 'synctex'].flatMap((ext) => ['--bind', root + '/out/preview.' + ext, '/export/' + ext]),
    '--chdir',
    '/work',
    '--',
    '/bin/sh',
    '-c',
    transfer,
    'latex',
    chain.pdftex,
    ...options,
    preamble,
  ];
}

export type Executor = (root: string, chain: Toolchain, signal: AbortSignal) => Promise<RunResult>;
export const execute: Executor = async (root, chain, signal) => {
  const work = chain.platform === 'darwin' ? root : '/work';
  const env = {
    HOME: work,
    PATH: '/usr/bin:/bin',
    LANG: 'C',
    TMPDIR: work + '/out',
    TEXMFHOME: work,
    TEXMFVAR: work + '/out',
    TEXMFCONFIG: work,
    openin_any: 'p',
    openout_any: 'p',
    MKTEXPK: '0',
    MKTEXTFM: '0',
    MKTEXFMT: '0',
    MKTEXTEX: '0',
  };
  // Constant wrapper, no interpolation of project text, paths or flags.
  const limits = 'umask 077; ulimit -t 12 && ulimit -f 16384 && ulimit -n 96 && exec "$@"';
  return run('/bin/sh', ['-c', limits, 'latex', ...isolation(chain, root)], { cwd: root, env, timeoutMs: 18_000, signal });
};

async function output(path: string, max: number, signal: AbortSignal) {
  signal.throwIfAborted();
  const file = await openNoLinksAsync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const st = await file.stat();
    if (!st.isFile() || st.nlink !== 1 || st.size > max) throw new Fail('too_large', 413);
    const data = Buffer.alloc(st.size);
    for (let i = 0; i < data.length;) {
      signal.throwIfAborted();
      const { bytesRead } = await file.read(data, i, data.length - i, i);
      if (!bytesRead) throw new Fail('failed', 500);
      i += bytesRead;
    }
    return data;
  } finally {
    await file.close();
  }
}

export async function compile(
  params: CompileParams,
  runDir: string,
  chain: Toolchain,
  signal: AbortSignal,
  executor: Executor = execute,
): Promise<Build> {
  if (signal.aborted) throw new Fail('cancelled', 499);
  if (!nodeCompileParams.safeParse(params).success) throw new Fail('bad_request', 400);
  const job = await newJob(runDir);
  const { root } = job;
  try {
    const names = new Map<string, number>();
    const hash = createHash('sha256');
    const out = posix.join(root, 'out');
    await mkdir(out, { mode: 0o700 });
    if (chain.platform === 'linux') {
      for (const ext of ['pdf', 'synctex']) await writeFile(posix.join(out, 'preview.' + ext), '', { mode: 0o600, flag: 'wx' });
    }
    for (const file of params.files) {
      signal.throwIfAborted();
      const name = file.name === params.main ? '!entry.tex' : file.name;
      const path = posix.join(root, name);
      if (posix.relative(root, path) !== name) throw new Fail('bad_request', 400);
      names.set(name, file.text.split('\n').length);
      hash.update(file.name).update('\0').update(file.text).update('\0');
      await mkdir(posix.dirname(path), { recursive: true, mode: 0o700 });
      await writeFile(path, file.text, { mode: 0o600, flag: 'wx' });
    }
    const graphics: NonNullable<Build['graphics']> = [];
    if (params.graphics) {
      let remaining = MAX_GRAPHIC_BYTES;
      const dir = await realpath(params.graphics.root);
      if (params.pinned && dir !== params.graphics.root) throw new Fail('denied', 403);
      for (const name of params.graphics.names) {
        const { data, ...version } = await readGraphic(dir, name, signal, true, remaining);
        remaining -= data.length;
        const path = posix.join(root, name);
        await mkdir(posix.dirname(path), { recursive: true, mode: 0o700 });
        await writeFile(path, data, { mode: 0o600, flag: 'wx' });
        graphics.push({ name, ...version });
        hash.update(name).update('\0').update(String(data.length)).update('\0').update(data);
      }
    }
    const assets = graphics.length ? { graphics } : {};
    signal.throwIfAborted();
    job.verify();
    const res = await executor(root, chain, signal);
    job.verify();
    signal.throwIfAborted();
    if (res.failure === 'timed out') throw new Fail('timeout', 504);
    if (res.failure) throw new Fail('failed', 500);
    const log = res.out
      .replaceAll(root, '<project>')
      .replaceAll('!entry.tex', params.main)
      .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '')
      .slice(-MAX_LOG);
    if (res.code !== 0) {
      if (!res.out.includes('This is pdfTeX')) throw new Fail('unavailable', 503);
      const build: Build = { ...assets, version: hash.digest('hex'), locations: [], log };
      for (const m of res.out.matchAll(/^(?:\.\/)?([^:\n]{1,512}):(\d+):[ \t]*(.*)$/gm)) {
        const file = m[1],
          line = Number(m[2]);
        if (!names.has(file) || line < 1 || line > names.get(file)!) continue;
        build.error = { file: file === '!entry.tex' ? params.main : file, line, message: m[3].slice(0, 1024) };
        break;
      }
      return build;
    }
    const pdf = await output(posix.join(out, 'preview.pdf'), MAX_PDF, signal);
    if (pdf.toString('ascii', 0, 5) !== '%PDF-') throw new Fail('failed', 500);
    let sync = '';
    try {
      sync = (await output(posix.join(out, 'preview.synctex'), MAX_SYNC, signal)).toString('utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
    const rows = locations(sync, res.out, chain.platform === 'darwin' ? root : '/work', names);
    for (const row of rows) if (row.file === '!entry.tex') row.file = params.main;
    return {
      ...assets,
      version: hash.update(pdf).update(JSON.stringify(rows)).digest('hex'),
      locations: rows,
      log,
      pdf: pdf.toString('base64'),
    };
  } catch (e) {
    if (signal.aborted) throw new Fail('cancelled', 499);
    if (e instanceof Fail) throw e;
    throw new Fail('failed', 500);
  } finally {
    try {
      await job.remove();
    } catch {
      /* Housekeeping retries only a verified, abandoned job. */
    } finally {
      job.close();
    }
  }
}
