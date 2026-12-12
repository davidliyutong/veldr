// `<slug> open PATH` and `<slug> PATH` in a terminal of the product: the
// paths it resolves and checks, the request it sends to the node's
// open.sock, and its messages and statuses everywhere else.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, realpathSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { join } from 'node:path';
import { HUB_BIN } from '#shared/lib/brand.ts';
import { Reader } from '#shared/lib/streamio.ts';
import { OPEN_SOCK, OpenCode, readLine, writeLine, type OpenRequest, type OpenResponse } from '#shared/proto/agentproto/index.ts';
import { extended } from '#shared/testdata/extended.ts';
import { tempHome } from '#machine/testing.ts';
import {
  EXIT_FAILED,
  EXIT_OK,
  EXIT_USAGE,
  inProductTerminal,
  openCommand,
  parseGoto,
  resolveFiles,
  terminalOf,
  workingDir,
  type OpenIO,
} from './open.ts';

let home: ReturnType<typeof tempHome>;
beforeEach(() => {
  home = tempHome();
});
afterEach(() => home.remove());

/** A terminal of the product in home: its core's socket's directory, a
 * project with a file and a folder, and the environment of its programs. */
function terminal(dir = home.home) {
  const run = join(dir, 'run');
  const project = join(dir, 'project');
  mkdirSync(run, { recursive: true, mode: 0o700 });
  mkdirSync(join(project, 'src'), { recursive: true });
  writeFileSync(join(project, 'main.ts'), 'x\n');
  return { run, project, env: { HC_TERMINAL_SOCKET: join(run, 'hc.sock'), HC_TERMINAL_ID: 't3', PATH: process.env.PATH ?? '' } };
}

/** An IO of env in cwd, its messages in err. */
function io(env: NodeJS.ProcessEnv, cwd: string): OpenIO & { err: string[] } {
  const err: string[] = [];
  return { env, cwd: () => cwd, stat: (p) => statSync(p), stderr: { write: (s: string) => err.push(s) }, err, timeoutMs: 5000 };
}

/** A node's open.sock in run answering answer: the requests it got. */
async function node(run: string, answer: (r: OpenRequest) => OpenResponse): Promise<{ server: Server; got: OpenRequest[] }> {
  const got: OpenRequest[] = [];
  const server = createServer((c) => {
    c.on('error', () => {});
    void (async () => {
      const r = await readLine<OpenRequest>(new Reader(c));
      got.push(r);
      await writeLine(c, answer(r));
      c.end();
    })().catch(() => c.destroy());
  });
  await new Promise<void>((res) => server.listen(join(run, OPEN_SOCK), res));
  return { server, got };
}

describe('paths', () => {
  test('the terminal from the variables the core gives its programs', () => {
    expect(terminalOf({})).toBeNull();
    expect(terminalOf({ HC_TERMINAL_SOCKET: '/run/u/x/hc.sock' })).toBeNull();
    expect(terminalOf({ HC_TERMINAL_SOCKET: 'hc.sock', HC_TERMINAL_ID: 't1' })).toBeNull();
    expect(terminalOf({ HC_TERMINAL_SOCKET: '/run/u/x/hc.sock', HC_TERMINAL_ID: 'box/t1' })).toBeNull();
    expect(terminalOf({ HC_TERMINAL_SOCKET: '/run/u/x/hc.sock', HC_TERMINAL_ID: 't1' })).toEqual({
      socket: `/run/u/x/${OPEN_SOCK}`,
      terminal: 't1',
    });
    // A terminal of another core (the user's own herdr) has no open.sock beside its socket.
    const t = terminal();
    expect(inProductTerminal(t.env)).toBe(false);
    writeFileSync(join(t.run, OPEN_SOCK), '');
    expect(inProductTerminal(t.env)).toBe(true);
  });

  test('-g takes a line and column from the end of a path', () => {
    expect(parseGoto('a.ts')).toEqual({ path: 'a.ts' });
    expect(parseGoto('a.ts:12')).toEqual({ path: 'a.ts', line: 12 });
    expect(parseGoto('src/a.ts:12:4')).toEqual({ path: 'src/a.ts', line: 12, col: 4 });
    expect(parseGoto('c:d.ts')).toEqual({ path: 'c:d.ts' });
    expect(parseGoto(':3')).toEqual({ path: ':3' });
    expect(parseGoto('a.ts:0')).toEqual({ path: 'a.ts' });
  });

  test('paths are resolved against the directory and must be files or folders', () => {
    const t = terminal();
    const stat = (p: string) => statSync(p);
    expect(resolveFiles(['main.ts', 'src', '../project/./main.ts', '/'], t.project, false, stat)).toEqual([
      { path: join(t.project, 'main.ts') },
      { path: join(t.project, 'src'), dir: true },
      { path: join(t.project, 'main.ts') },
      { path: '/', dir: true },
    ]);
    expect(resolveFiles(['main.ts:3:2', 'src:9'], t.project, true, stat)).toEqual([
      { path: join(t.project, 'main.ts'), line: 3, col: 2 },
      { path: join(t.project, 'src'), dir: true },
    ]);
    expect(resolveFiles(['missing.ts'], t.project, false, stat)).toBe('missing.ts: no such file or directory');
    expect(resolveFiles(['main.ts/x'], t.project, false, stat)).toBe('main.ts/x: no such file or directory');
    expect(resolveFiles(['/dev/null'], t.project, false, stat)).toBe('/dev/null: not a file or folder');
    expect(resolveFiles([''], t.project, false, stat)).toBe('an empty path names no file');
    expect(resolveFiles(['a\nb'], t.project, false, stat)).toContain('not a path that can be shown');
  });

  test('a ".." after a link leaves the directory the link leads to, as the file system has it', () => {
    const t = terminal();
    const stat = (p: string) => statSync(p);
    // project/deep/inner/file and project/file both exist; project/to-inner
    // leads to deep/inner, so to-inner/../file is deep/file, never project/file.
    const inner = join(t.project, 'deep', 'inner');
    mkdirSync(inner, { recursive: true });
    writeFileSync(join(t.project, 'deep', 'file'), 'the one the file system opens');
    writeFileSync(join(t.project, 'file'), 'the one folding the text would name');
    symlinkSync(inner, join(t.project, 'to-inner'));
    const real = realpathSync(join(t.project, 'deep', 'file'));
    expect(readFileSync(`${t.project}/to-inner/../file`, 'utf8')).toBe('the one the file system opens');
    expect(resolveFiles(['to-inner/../file'], t.project, false, stat)).toEqual([{ path: real }]);
    expect(resolveFiles([`${t.project}/to-inner/../file`], '/', false, stat)).toEqual([{ path: real }]);
    // Names after the last ".." stay as typed, a link among them included.
    expect(resolveFiles(['deep/../to-inner'], t.project, false, stat)).toEqual([
      { path: join(realpathSync(t.project), 'to-inner'), dir: true },
    ]);
    expect(resolveFiles(['to-inner/../missing'], t.project, false, stat)).toBe('to-inner/../missing: no such file or directory');
  });

  test("the shell's directory as the user named it, through a link", () => {
    const t = terminal();
    const link = join(home.home, 'link');
    symlinkSync(t.project, link);
    const stat = (p: string) => statSync(p);
    expect(workingDir({ env: { PWD: link }, cwd: () => t.project, stat })).toBe(link);
    expect(workingDir({ env: { PWD: home.home }, cwd: () => t.project, stat })).toBe(t.project);
    expect(workingDir({ env: { PWD: 'rel' }, cwd: () => t.project, stat })).toBe(t.project);
    expect(workingDir({ env: {}, cwd: () => t.project, stat })).toBe(t.project);
  });
});

describe('the command', () => {
  test('asks the node to show the files of its terminal', async () => {
    const t = terminal();
    const n = await node(t.run, () => ({ ok: true }));
    try {
      const o = io(t.env, t.project);
      expect(await openCommand(['main.ts', '-g', 'main.ts:7', 'src'], { io: o })).toBe(EXIT_OK);
      expect(n.got).toEqual([
        {
          terminal: 't3',
          files: [
            { path: join(t.project, 'main.ts') },
            { path: join(t.project, 'main.ts'), line: 7 },
            { path: join(t.project, 'src'), dir: true },
          ],
        },
      ]);
      expect(o.err).toEqual([]);
      // `<slug> PATH`, given in place of a command, does the same.
      expect(await openCommand(['main.ts'], { implicit: true, io: o })).toBe(EXIT_OK);
      expect(n.got).toHaveLength(2);
    } finally {
      n.server.close();
    }
  });

  test('says why the node refused, and what is wrong with the paths, before asking', async () => {
    const t = terminal();
    let answer: OpenResponse = { ok: false, code: OpenCode.NoWindow };
    const n = await node(t.run, () => answer);
    try {
      const o = io(t.env, t.project);
      expect(await openCommand(['main.ts'], { io: o })).toBe(EXIT_FAILED);
      expect(o.err.at(-1)).toContain('window shows this terminal');
      answer = { ok: false, code: OpenCode.NoHub };
      expect(await openCommand(['main.ts'], { io: o })).toBe(EXIT_FAILED);
      expect(o.err.at(-1)).toContain('hub is connected');
      answer = { ok: false, code: OpenCode.Busy };
      expect(await openCommand(['main.ts'], { io: o })).toBe(EXIT_FAILED);
      expect(o.err.at(-1)).toContain('try again');
      const asked = n.got.length;
      expect(await openCommand(['nope.ts'], { io: o })).toBe(EXIT_FAILED);
      expect(o.err.at(-1)).toBe(`${HUB_BIN}: nope.ts: no such file or directory\n`);
      expect(n.got.length).toBe(asked);
    } finally {
      n.server.close();
    }
  });

  test('outside a terminal of the product it fails, and `<slug> PATH` is the usage error it always was', async () => {
    const t = terminal();
    const o = io({ PATH: '/usr/bin' }, t.project);
    expect(await openCommand(['main.ts'], { io: o })).toBe(EXIT_FAILED);
    expect(o.err.at(-1)).toContain('is not one');
    expect(await openCommand(['main.ts'], { implicit: true, usage: 'usage: everything\n', io: o })).toBe(EXIT_USAGE);
    expect(o.err.at(-1)).toBe('usage: everything\n');
    // A terminal of another core: its node is not there to ask.
    const other = io(t.env, t.project);
    expect(await openCommand(['main.ts'], { io: other })).toBe(EXIT_FAILED);
    expect(other.err.at(-1)).toContain(`opens files for this terminal (${join(t.run, OPEN_SOCK)})`);
    expect(await openCommand(['main.ts'], { implicit: true, usage: 'u\n', io: other })).toBe(EXIT_USAGE);
  });

  test('its own usage', async () => {
    const t = terminal();
    const o = io(t.env, t.project);
    expect(await openCommand([], { io: o })).toBe(EXIT_USAGE);
    expect(await openCommand(['--bogus', 'main.ts'], { io: o })).toBe(EXIT_USAGE);
    expect(
      await openCommand(
        Array.from({ length: 17 }, () => 'main.ts'),
        { io: o },
      ),
    ).toBe(EXIT_USAGE);
    expect(await openCommand(['--help'], { io: o })).toBe(EXIT_OK);
    expect(o.err.at(-1)).toContain(`${HUB_BIN} open [-g | --goto]`);
  });
});

// The command line's words: commands first, any other a path to open in a
// terminal of the product, and nothing at all no hub there.
extended(
  'the command line tells paths from commands',
  () => {
    if (process.platform === 'win32') return;
    const t = terminal();
    writeFileSync(join(t.run, OPEN_SOCK), '');
    const main = join(import.meta.dir, '..', 'bun', 'main.ts');
    const run = (args: string[], env: NodeJS.ProcessEnv) =>
      spawnSync(process.execPath, [main, ...args], { cwd: t.project, env: { ...env, HOME: home.home }, encoding: 'utf8', timeout: 30_000 });
    const outside = { PATH: process.env.PATH ?? '' };
    let r = run(['main.ts'], outside);
    expect([r.status, r.stderr]).toEqual([2, expect.stringContaining(`usage: ${HUB_BIN} [serve]`)]);
    r = run(['open', 'main.ts'], outside);
    expect([r.status, r.stderr]).toEqual([1, expect.stringContaining('is not one')]);
    // In a terminal of the product: a word that is no command is a path; the
    // commands stay commands; on its own the command starts no hub.
    r = run(['nope.ts'], t.env);
    expect([r.status, r.stderr]).toEqual([1, `${HUB_BIN}: nope.ts: no such file or directory\n`]);
    r = run(['version'], t.env);
    expect([r.status, r.stdout.startsWith(`${HUB_BIN} `)]).toEqual([0, true]);
    r = run([], t.env);
    expect([r.status, r.stderr]).toEqual([2, expect.stringContaining(`${HUB_BIN} open [-g | --goto]`)]);
  },
  60_000,
);
