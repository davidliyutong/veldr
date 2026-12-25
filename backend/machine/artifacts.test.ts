// The machine's downloads (curl, else wget) run without the user's
// configuration files: a .curlrc or .wgetrc that sends the file elsewhere
// or through a proxy that is not there changes nothing (curl -q first, an
// empty WGETRC and GNU wget's --no-config). Against a server on loopback;
// stand-ins of the tools record what they were given.
import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { extended } from '#shared/testdata/extended.ts';
import { download, downloadURL } from './artifacts.ts';
import { lookPath } from './programs.ts';

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups.splice(0).reverse()) c();
});

const tempDir = (): string => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'artifacts-')));
  cleanups.push(() => rmSync(d, { recursive: true, force: true }));
  return d;
};

const PAYLOAD = Buffer.from('the payload\n'.repeat(100));
const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex');

/** A server on loopback that answers PAYLOAD. */
function serve(): string {
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response(PAYLOAD) });
  cleanups.push(() => void server.stop(true));
  return `http://127.0.0.1:${server.port}/x.tgz`;
}

/** A home whose configuration files would send a download nowhere: to
 * /dev/null, through a proxy nothing listens on. */
function hostileHome(): string {
  const home = tempDir();
  writeFileSync(join(home, '.curlrc'), '-o /dev/null\n--proxy http://127.0.0.1:1\n');
  writeFileSync(join(home, '.wgetrc'), 'output_document = /dev/null\nuse_proxy = on\nhttp_proxy = http://127.0.0.1:1/\n');
  return home;
}

/** A directory for PATH holding only the program at real, as name. */
function only(name: string, real: string): string {
  const dir = tempDir();
  symlinkSync(real, join(dir, name));
  return dir;
}

const run = (dir: string, url: string, env: Record<string, string>) =>
  download({ root: join(dir, 'root') }, url, { env, signal: AbortSignal.timeout(30_000), max: 1 << 20, timeoutMs: 30_000 });

describe("the machine's downloads", () => {
  const curl = lookPath('curl');
  const wget = lookPath('wget');

  extended('curl reads no .curlrc', async () => {
    const real = await curl;
    if (!real) return;
    const home = hostileHome();
    const s = await run(home, serve(), { HOME: home, PATH: only('curl', real) });
    expect(s.digest).toBe(sha256(PAYLOAD));
    expect(readFileSync(s.file).equals(PAYLOAD)).toBe(true);
  });

  extended('wget reads no .wgetrc', async () => {
    const real = await wget;
    if (!real) return;
    const home = hostileHome();
    // Without curl beside it.
    const s = await run(home, serve(), { HOME: home, PATH: only('wget', real) });
    expect(s.digest).toBe(sha256(PAYLOAD));
  });

  // What the tools are given, as stand-ins record it: curl -q first and
  // only http(s), redirects included; wget with an empty WGETRC (a regular
  // file: GNU wget refuses /dev/null), and --no-config when its help says
  // it has it (GNU wget), not otherwise (BusyBox's). The help is read
  // untranslated: the stand-in, like GNU wget's Chinese translation, leaves
  // the line out in another locale.
  const standIn = (name: string, help: string): { dir: string; log: string } => {
    const dir = tempDir();
    const log = join(dir, 'log');
    writeFileSync(
      join(dir, name),
      `#!/bin/sh
if [ "$1" = "--help" ]; then
  if [ "$LC_ALL" = "C" ]; then printf '%s\\n' '${help}'; else printf '%s\\n' 'translated'; fi
  exit 0
fi
printf '%s\\n' "$@" > "${log}.argv"
/usr/bin/env > "${log}.env"
if [ -n "$WGETRC" ] && [ -f "$WGETRC" ] && [ ! -s "$WGETRC" ]; then echo "$WGETRC" > "${log}.rc"; fi
while [ $# -gt 0 ]; do
  case "$1" in -o|-O) shift; printf 'stand-in' > "$1";; esac
  shift
done
exit 0
`,
    );
    chmodSync(join(dir, name), 0o755);
    return { dir, log };
  };

  for (const tc of [
    {
      name: 'curl',
      help: '',
      url: 'https://mirror.example/npm/x.tgz',
      want: [
        '-q',
        '-fsSL',
        '--retry',
        '2',
        '--max-redirs',
        '5',
        '--connect-timeout',
        '10',
        '--speed-limit',
        '1',
        '--speed-time',
        '10',
        '--proto',
        '=https',
        '--proto-redir',
        '=https',
        '-o',
      ],
    },
    {
      name: 'wget',
      help: '       --no-config               do not read any config file',
      url: 'https://mirror.example/npm/x.tgz',
      want: ['--no-config', '--max-redirect=0', '-S', '-t', '3', '-q', '-T', '10', '-O'],
    },
    {
      name: 'wget',
      help: 'BusyBox v1.36.1 multi-call binary.',
      url: 'http://mirror.example/npm/x.tgz',
      want: ['-q', '-T', '10', '-O'],
    },
  ])
    extended(`${tc.name} ${tc.help ? `(${tc.help.trim().split(' ')[0]})` : ''} is given no configuration`.trim(), async () => {
      const { dir, log } = standIn(tc.name, tc.help);
      const home = hostileHome();
      const url = tc.url;
      const s = await run(home, url, { HOME: home, PATH: dir, KEEP: '1', LANG: 'zh_CN.UTF-8', LANGUAGE: 'zh_CN' });
      expect(readFileSync(s.file, 'utf8')).toBe('stand-in');
      const argv = readFileSync(`${log}.argv`, 'utf8').trim().split('\n');
      expect(argv.slice(0, tc.want.length)).toEqual(tc.want);
      expect(argv.slice(-1)).toEqual([url]);
      const env = readFileSync(`${log}.env`, 'utf8');
      // The user's environment otherwise, its locale too.
      expect(env).toContain('KEEP=1');
      expect(env).toContain('LANG=zh_CN.UTF-8');
      expect(env).not.toContain('LC_ALL');
      if (tc.name === 'wget') {
        const rc = readFileSync(`${log}.rc`, 'utf8').trim();
        expect(env).toContain(`WGETRC=${rc}`);
        expect(rc.startsWith(join(home, 'root', '.download-'))).toBe(true);
        // Removed with the download.
        expect(() => readFileSync(rc)).toThrow();
      } else expect(env).not.toContain('WGETRC');
    });

  // A URL with credentials never reaches a command line.
  test('a URL with user information, a query or a fragment is refused before any tool runs', async () => {
    const { dir, log } = standIn('curl', '');
    for (const url of ['https://u:p@mirror.example/x.tgz', 'https://mirror.example/x.tgz?token=t', 'https://mirror.example/x.tgz#f']) {
      let msg = '';
      try {
        await run(tempDir(), url, { PATH: dir });
      } catch (e) {
        msg = (e as Error).message;
      }
      expect(msg).toContain('bad download URL');
      expect(msg).not.toMatch(/u:p|token=t|#f/);
    }
    expect(() => readFileSync(`${log}.argv`)).toThrow();
    expect(downloadURL('https://mirror.example/x.tgz').href).toBe('https://mirror.example/x.tgz');
  });

  // What a failed download says names the URL by its origin and path only.
  extended("a failure's message names the URL by its origin and path", async () => {
    const dir = tempDir();
    mkdirSync(join(dir, 'bin'));
    writeFileSync(
      join(dir, 'bin', 'curl'),
      '#!/bin/sh\necho "curl: (22) https://u:s3cret@mirror.example/a?token=t0ken: 403" >&2\nexit 22\n',
    );
    chmodSync(join(dir, 'bin', 'curl'), 0o755);
    let msg = '';
    try {
      await run(dir, 'https://mirror.example/npm/x.tgz', { PATH: join(dir, 'bin') });
    } catch (e) {
      msg = (e as Error).message;
    }
    expect(msg).toContain('download https://mirror.example/npm/x.tgz: exit status 22');
    expect(msg).toContain('https://mirror.example/a');
    expect(msg).not.toMatch(/s3cret|t0ken/);
  });

  test('proxy env passed to curl/wget always preserves loopback NO_PROXY exclusions and pins https redirects', async () => {
    const { dir, log } = standIn('curl', '');
    const home = tempDir();
    await run(home, 'https://mirror.example/npm/x.tgz', {
      HOME: home,
      PATH: dir,
      HTTPS_PROXY: 'http://corp.proxy:3128',
      NO_PROXY: 'corp.internal',
    });
    const argv = readFileSync(`${log}.argv`, 'utf8').trim().split('\n');
    expect(argv).toContain('--proto');
    expect(argv[argv.indexOf('--proto') + 1]).toBe('=https');
    expect(argv[argv.indexOf('--proto-redir') + 1]).toBe('=https');
    const env = readFileSync(`${log}.env`, 'utf8');
    expect(env).toContain('NO_PROXY=corp.internal,localhost,.localhost,127.0.0.1,::1');
    expect(env).toContain('no_proxy=corp.internal,localhost,.localhost,127.0.0.1,::1');
  });

  test('wget fallback enforces HTTPS-only redirects hop-by-hop and refuses https->http downgrade', async () => {
    const makeWgetShim = (mode: 'https-hop' | 'downgrade' | 'loop') => {
      const dir = tempDir();
      const log = join(dir, 'calls.log');
      const script = `#!/bin/sh
if [ "$1" = "--help" ]; then
  printf '       --no-config               do not read any config file\\n'
  exit 0
fi
printf '%s\\n' "$*" >> "${log}"
out=""
url=""
while [ $# -gt 0 ]; do
  case "$1" in
    -O) shift; out="$1" ;;
    *) url="$1" ;;
  esac
  shift
done
case "${mode}" in
  https-hop)
    if [ "$url" = "https://mirror.example/start.tgz" ]; then
      printf '  HTTP/1.1 302 Found\\n  Location: https://cdn.example/files/x.tgz?sig=topsecret\\n' >&2
      exit 8
    fi
    printf 'redirected-ok' > "$out"
    printf '  HTTP/1.1 200 OK\\n' >&2
    exit 0
    ;;
  downgrade)
    printf '  HTTP/1.1 302 Found\\n  Location: http://insecure.example/x.tgz?token=leak\\n' >&2
    exit 8
    ;;
  loop)
    printf '  HTTP/1.1 302 Found\\n  Location: https://cdn.example/hop\\n' >&2
    exit 8
    ;;
esac
`;
      writeFileSync(join(dir, 'wget'), script);
      chmodSync(join(dir, 'wget'), 0o755);
      return { dir, log };
    };

    // 1. HTTPS -> HTTPS redirect succeeds with --max-redirect=0 and -S on every hop.
    const hop = makeWgetShim('https-hop');
    const staged = await run(tempDir(), 'https://mirror.example/start.tgz', { PATH: hop.dir });
    expect(readFileSync(staged.file, 'utf8')).toBe('redirected-ok');
    expect(staged.digest).toBe(sha256(Buffer.from('redirected-ok')));
    const hopCalls = readFileSync(hop.log, 'utf8').trim().split('\n');
    expect(hopCalls).toHaveLength(2);
    expect(hopCalls[0]).toContain('--max-redirect=0');
    expect(hopCalls[0]).toContain(' -S ');
    expect(hopCalls[1]).toContain('https://cdn.example/files/x.tgz?sig=topsecret');

    // 2. HTTPS -> HTTP downgrade is refused before invoking a second hop and redacts query params.
    const down = makeWgetShim('downgrade');
    let errMsg = '';
    try {
      await run(tempDir(), 'https://mirror.example/start.tgz', { PATH: down.dir });
    } catch (e) {
      errMsg = (e as Error).message;
    }
    expect(errMsg).toMatch(/refused.*downgrade|non-https/i);
    expect(errMsg).toContain('http://insecure.example/x.tgz');
    expect(errMsg).not.toContain('token=leak');
    expect(readFileSync(down.log, 'utf8').trim().split('\n')).toHaveLength(1);

    // 3. Redirect loop is bounded (max 5 redirects = 6 requests).
    const loop = makeWgetShim('loop');
    await expect(run(tempDir(), 'https://mirror.example/start.tgz', { PATH: loop.dir })).rejects.toThrow(/too many redirects/i);
    expect(readFileSync(loop.log, 'utf8').trim().split('\n')).toHaveLength(6);
  });

  test('BusyBox wget fallback refuses HTTPS URLs while allowing HTTP URLs', async () => {
    const { dir, log } = standIn('wget', 'BusyBox v1.36.1 multi-call binary.');
    await expect(run(tempDir(), 'https://mirror.example/x.tgz', { PATH: dir })).rejects.toThrow(/BusyBox wget/i);
    expect(() => readFileSync(`${log}.argv`)).toThrow();

    const ok = await run(tempDir(), 'http://mirror.example/x.tgz', { PATH: dir });
    expect(readFileSync(ok.file, 'utf8')).toBe('stand-in');
  });
});
