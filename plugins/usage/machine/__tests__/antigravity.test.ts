// Antigravity: its language server found among the user's own processes
// (fake ps and lsof), asked on loopback only, remembered while it answers;
// agy never by default, and with antigravityCli only on a manual refresh
// (force) and never beside a language server, its answer kept for the
// polls within agyEveryMs, backed off after a failure, its account from
// its log, its process group killed.
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { extended, extendedDescribe } from '../../../../backend/shared/testdata/extended.ts';
import { mkdirSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { pace } from '../../hub/history.ts';
import { FakeAPI, TEST_NOW, removeHomes, script, tempHome, testEnv, testNowSec, write } from '../../tests/fixtures/testdata/machine.ts';
import { hashId, type Account, type UsageEnv } from '../env.ts';
import { LS_MEMO_MS, inferAntigravityWindowSec, parseAgy, parseLsof, parsePS, procPorts } from '../antigravity.ts';
import { HttpError, localPost } from '../http.ts';
import { limits } from '../limits.ts';
import { run, type Ran } from '../run.ts';

const apis: FakeAPI[] = [];
afterEach(() => {
  for (const a of apis.splice(0)) a.stop();
});
afterAll(removeHomes);

const one = async (e: UsageEnv, o: Record<string, unknown> = {}): Promise<Account> => {
  const accs = await limits(e, { providers: ['antigravity'], ...o });
  expect(accs).toHaveLength(1);
  return accs[0]!;
};

const count = (f: string) => {
  try {
    return readFileSync(f, 'utf8').split('\n').filter(Boolean).length;
  } catch {
    return 0;
  }
};

/** In-memory runner stub for ps/lsof/agy, avoiding real shell-script spawns in standard tests. */
function stubRun(handlers: {
  ps?: (args: string[], env: Record<string, string>) => Ran;
  lsof?: (args: string[], env: Record<string, string>) => Ran;
  agy?: (args: string[], env: Record<string, string>) => Ran;
}): UsageEnv['run'] {
  return async (file, args, o) => {
    if (o.signal?.aborted) return { out: '', ok: false };
    const name = file.split('/').pop() ?? file;
    if ((name === 'ps' || name === 'no-ps') && handlers.ps) return handlers.ps(args, o.env);
    if ((name === 'lsof' || name === 'no-lsof') && handlers.lsof) return handlers.lsof(args, o.env);
    if (name === 'agy' && handlers.agy) return handlers.agy(args, o.env);
    const err = new Error(`ENOENT: ${file}`) as NodeJS.ErrnoException;
    err.code = 'ENOENT';
    throw err;
  };
}

/** Builds a GetUserStatus JSON payload for languageServer(). */
function lsBody(
  email: string,
  models: Array<{ label: string; quotaInfo?: { remainingFraction?: number; resetTime?: string } }> = [
    { label: 'M', quotaInfo: { remainingFraction: 0.5 } },
  ],
  planName?: string,
): string {
  return JSON.stringify({
    userStatus: {
      email,
      ...(planName ? { planStatus: { planInfo: { planName } } } : {}),
      cascadeModelConfigData: { clientModelConfigs: models },
    },
  });
}

/** A language server on loopback answering GetUserStatus to csrf. */
function languageServer(csrf: string, body: string): FakeAPI {
  const ls = new FakeAPI();
  apis.push(ls);
  ls.replies.set('/exa.language_server_pb.LanguageServerService/GetUserStatus', (req) =>
    req.method === 'POST' && req.headers.get('X-Codeium-Csrf-Token') === csrf && req.headers.get('Connect-Protocol-Version') === '1'
      ? new Response(body, { headers: { 'Content-Type': 'application/json' } })
      : new Response(null, { status: 403 }),
  );
  return ls;
}

const lsPsLine = (csrf: string, pid = 345, uid = 501) =>
  `  ${uid}   ${pid} /x/language_server_macos_arm --csrf_token ${csrf} antigravity\n`;

/** A darwin/uid-501 UsageEnv wired with stubbed ps/lsof process discovery. */
function lsEnv(opts: {
  home?: string;
  ps: string | ((args: string[]) => Ran);
  lsof: string | ((args: string[]) => Ran);
  now?: () => number;
  programs?: boolean;
  localPost?: UsageEnv['localPost'];
}): { home: string; e: UsageEnv } {
  const home = opts.home ?? tempHome();
  const e = testEnv(home, {
    platform: 'darwin',
    uid: 501,
    ...(opts.now ? { now: opts.now } : {}),
    ...(opts.localPost ? { localPost: opts.localPost } : {}),
    run: stubRun({
      ps: (args) => (typeof opts.ps === 'function' ? opts.ps(args) : { ok: true, out: opts.ps }),
      lsof: (args) => (typeof opts.lsof === 'function' ? opts.lsof(args) : { ok: true, out: opts.lsof }),
    }),
  });
  if (opts.programs) {
    e.programs.ps = join(home, 'bin/ps');
    e.programs.lsof = join(home, 'bin/lsof');
  }
  return { home, e };
}

/** A single-LS env whose active token/port and fake clock can be switched between polls. */
function switchableLs() {
  let curTok = '';
  let curPort = 0;
  let psRuns = 0;
  let now = TEST_NOW;
  const { home, e } = lsEnv({
    now: () => now,
    ps: () => {
      psRuns++;
      return { ok: true, out: lsPsLine(curTok) };
    },
    lsof: () => ({ ok: true, out: `n127.0.0.1:${curPort}\n` }),
  });
  return {
    home,
    e,
    pointTo: (tok: string, port: number) => {
      curTok = tok;
      curPort = port;
    },
    psRuns: () => psRuns,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

describe('the language server', () => {
  test('found among the user’s own processes, asked on its loopback port', async () => {
    const ls = languageServer(
      'tok-1',
      lsBody(
        'ag@example.com',
        [
          { label: 'Gemini 3 Pro', quotaInfo: { remainingFraction: 0.25, resetTime: '2026-11-16T17:00:00Z' } },
          { label: 'Claude Sonnet', quotaInfo: { resetTime: '2026-11-16T18:00:00Z' } },
          { label: 'No quota' },
        ],
        'Pro',
      ),
    );
    const { e } = lsEnv({
      programs: true,
      ps: (args) => {
        expect(args).toEqual(['-axww', '-o', 'uid=,pid=,command=']);
        return {
          ok: true,
          out: [
            '  501    12 /usr/bin/zsh',
            '  502   300 /Applications/Antigravity.app/Contents/Resources/bin/language_server_macos_arm --csrf_token other-user',
            '  501   345 /Applications/Antigravity.app/Contents/Resources/bin/language_server_macos_arm --csrf_token tok-1 --random_port',
          ].join('\n'),
        };
      },
      lsof: (args) => {
        expect(args).toEqual(['-nP', '-a', '-p', '345', '-iTCP', '-sTCP:LISTEN', '-Fn']);
        return { ok: true, out: `p345\nf20\nn127.0.0.1:${ls.port}\nf21\nn10.0.0.2:9999\n` };
      },
    });
    const a = await one(e);
    expect(a).toMatchObject({
      status: 'ok',
      email: 'ag@example.com',
      plan: 'Pro',
      source: 'ls',
      id: hashId('ag@example.com'),
      asOf: testNowSec,
    });
    expect(a.windows).toEqual([
      { kind: 'model', label: 'Gemini 3 Pro', usedPct: 75, resetsAt: Date.UTC(2026, 10, 16, 17) / 1000, windowSec: 5 * 3600 },
      { kind: 'model', label: 'Claude Sonnet', usedPct: 100, resetsAt: Date.UTC(2026, 10, 16, 18) / 1000, windowSec: 7 * 86400 },
    ]);
    // Inferred windowSec enables pace() on LS windows.
    const w0 = a.windows![0]!;
    expect(
      pace(
        { kind: w0.kind, label: w0.label, usedPct: w0.usedPct, resetsAt: w0.resetsAt, windowSec: w0.windowSec },
        undefined,
        testNowSec + 3600,
      )?.expectedPct,
    ).toBeCloseTo(20, 5);
  });

  extended(
    'remembered while it answers; found again after it restarted elsewhere',
    async () => {
      const home = tempHome();
      const state = join(home, 'state');
      const runs = join(home, 'runs');
      const e = testEnv(home, { platform: 'darwin', uid: 501 });
      e.programs.ps = script(
        join(home, 'bin/ps'),
        `echo ps >> ${runs}.ps\nprintf '  501   345 /x/language_server_macos_arm --csrf_token %s antigravity\\n' "$(/usr/bin/cut -d' ' -f1 ${state})"`,
      );
      e.programs.lsof = script(
        join(home, 'bin/lsof'),
        `echo lsof >> ${runs}.lsof\nprintf 'n127.0.0.1:%s\\n' "$(/usr/bin/cut -d' ' -f2 ${state})"`,
      );
      const ls1 = languageServer('tok-1', lsBody('ag@example.com', [{ label: 'M', quotaInfo: { remainingFraction: 0.6 } }]));
      write(state, `tok-1 ${ls1.port}`);
      expect((await one(e)).windows?.[0]?.usedPct).toBe(40);
      expect([count(`${runs}.ps`), count(`${runs}.lsof`)]).toEqual([1, 1]);
      expect((await one(e)).windows?.[0]?.usedPct).toBe(40);
      expect([count(`${runs}.ps`), count(`${runs}.lsof`)]).toEqual([1, 1]);
      ls1.stop();
      const ls2 = languageServer('tok-2', lsBody('ag@example.com', [{ label: 'M', quotaInfo: { remainingFraction: 0.25 } }]));
      write(state, `tok-2 ${ls2.port}`);
      expect((await one(e)).windows?.[0]?.usedPct).toBe(75);
      expect([count(`${runs}.ps`), count(`${runs}.lsof`)]).toEqual([2, 2]);
      expect((await one(e)).windows?.[0]?.usedPct).toBe(75);
      expect([count(`${runs}.ps`), count(`${runs}.lsof`)]).toEqual([2, 2]);
    },
    30_000,
  );

  test('ps: only the user’s own servers', () => {
    const out =
      '  0   10 /opt/antigravity/language_server_linux_x64 --csrf_token=root-tok\n' +
      '1001   20 /opt/antigravity/language_server_linux_x64 --csrf_token=other-tok\n' +
      '1000   30 /opt/antigravity/language_server_linux_x64 --csrf_token=mine\n' +
      'bad    40 /opt/antigravity/language_server_linux_x64 --csrf_token=junk\n';
    expect(parsePS(out, 1000)).toEqual([{ pid: 30, csrf: 'mine' }]);
  });

  test('/proc: the loopback ports (IPv4 and IPv6) the process listens on, rejecting non-loopback', async () => {
    const root = join(tempHome(), 'proc');
    const fd = join(root, '77/fd');
    mkdirSync(fd, { recursive: true });
    symlinkSync('socket:[1111]', join(fd, '3'));
    symlinkSync('socket:[2222]', join(fd, '4'));
    symlinkSync('/dev/null', join(fd, '5'));
    symlinkSync('socket:[4444]', join(fd, '6'));
    symlinkSync('socket:[5555]', join(fd, '7'));
    symlinkSync('socket:[6666]', join(fd, '8'));
    write(
      join(root, 'net/tcp'),
      `  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 0100007F:A1B2 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 1111 1 0000000000000000 100 0 0 10 0
   1: 0100007F:0050 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 3333 1 0000000000000000 100 0 0 10 0
   2: 0200000A:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 2222 1 0000000000000000 100 0 0 10 0
`,
    );
    write(
      join(root, 'net/tcp6'),
      `  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 00000000000000000000000001000000:B2C3 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 4444 1 0000000000000000 100 0 0 10 0
   1: 20010DB8000000000000000001000000:C3D4 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 5555 1 0000000000000000 100 0 0 10 0
   2: 0000000000000000FFFF00000100007F:D4E5 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 6666 1 0000000000000000 100 0 0 10 0
`,
    );
    expect(await procPorts(root, 77)).toEqual([
      { host: '127.0.0.1', port: 0xa1b2 },
      { host: '::1', port: 0xb2c3 },
      { host: '127.0.0.1', port: 0xd4e5 },
    ]);
    expect(parseLsof('n127.0.0.1:4100\nn[::1]:4200\nn10.0.0.2:4300\nn[2001:db8::1]:4400\nn*:4500\n')).toEqual([
      { host: '127.0.0.1', port: 4100 },
      { host: '::1', port: 4200 },
      { host: '127.0.0.1', port: 4500 },
      { host: '::1', port: 4500 },
    ]);
    // Security invariant: localPost refuses non-loopback hosts.
    await expect(localPost(80, 'http', '/x', {}, '{}', 1000, undefined, '10.0.0.1' as never)).rejects.toMatchObject({ code: 'network' });
  });

  test('reaches an IPv6-only [::1] loopback language server', async () => {
    const server = Bun.serve({
      hostname: '::1',
      port: 0,
      fetch: (req) =>
        req.headers.get('X-Codeium-Csrf-Token') === 'tok-v6'
          ? new Response(lsBody('  V6@Example.com ', [{ label: 'Gemini 3 Pro', quotaInfo: { remainingFraction: 0.7 } }]), {
              headers: { 'Content-Type': 'application/json' },
            })
          : new Response(null, { status: 403 }),
    });
    try {
      const { e } = lsEnv({
        programs: true,
        ps: lsPsLine('tok-v6'),
        lsof: `p345\nf20\nn[::1]:${server.port}\n`,
      });
      const a = await one(e);
      expect(a).toMatchObject({
        status: 'ok',
        source: 'ls',
        email: 'V6@Example.com',
        id: hashId('v6@example.com'),
      });
      expect(a.windows?.[0]?.usedPct).toBe(30);
    } finally {
      server.stop(true);
    }
  });

  test('probes multiple LS ports concurrently without blocking on hanging non-RPC ports', async () => {
    const hangingPort = 11111;
    const fastPort = 22222;
    let hangingStarted = 0;
    let hangingAborted = 0;
    const fastBody = JSON.parse(lsBody('fast@example.com', [{ label: 'Gemini', quotaInfo: { remainingFraction: 0.5 } }])) as Record<
      string,
      unknown
    >;
    const { e } = lsEnv({
      programs: true,
      ps: lsPsLine('tok-fast'),
      // Put the hanging non-RPC port BEFORE the real LS port.
      lsof: `n127.0.0.1:${hangingPort}\nn127.0.0.1:${fastPort}\n`,
      localPost: (port, scheme, _path, headers, _body, _ms, signal) => {
        if (port === hangingPort) {
          hangingStarted++;
          return new Promise((_resolve, reject) => {
            const abort = () => {
              hangingAborted++;
              reject(new HttpError('network'));
            };
            if (signal?.aborted) return abort();
            signal?.addEventListener('abort', abort, { once: true });
          });
        }
        if (port === fastPort && scheme === 'http' && headers['X-Codeium-Csrf-Token'] === 'tok-fast') {
          return Promise.resolve(fastBody);
        }
        return Promise.reject(new HttpError('network'));
      },
    });
    const a = await one(e);
    expect(a).toMatchObject({ status: 'ok', email: 'fast@example.com' });
    // Hanging port probes were started concurrently and aborted once the RPC port answered.
    expect(hangingStarted).toBeGreaterThan(0);
    expect(hangingAborted).toBe(hangingStarted);
  });

  test.each<{
    name: string;
    code: string;
    csrf: string;
    lsof: () => Ran;
    localPost?: UsageEnv['localPost'];
  }>([
    {
      name: 'auth_failed on wrong CSRF token (403)',
      code: 'auth_failed',
      csrf: 'wrong',
      lsof: () => ({ ok: true, out: `n127.0.0.1:${languageServer('other-csrf', '{}').port}\n` }),
    },
    {
      name: 'http_error on 500 response',
      code: 'http_error',
      csrf: 'tok',
      lsof: () => {
        const ls500 = new FakeAPI();
        apis.push(ls500);
        ls500.status('/exa.language_server_pb.LanguageServerService/GetUserStatus', 500);
        return { ok: true, out: `n127.0.0.1:${ls500.port}\n` };
      },
    },
    {
      name: 'no_ports when lsof finds no listening port',
      code: 'no_ports',
      csrf: 'tok',
      lsof: () => ({ ok: false, out: '' }),
    },
    {
      name: 'no_answer when port refuses connections',
      code: 'no_answer',
      csrf: 'tok',
      lsof: () => ({ ok: true, out: 'n127.0.0.1:19999\n' }),
      localPost: () => Promise.reject(new HttpError('network')),
    },
  ])('distinguishes LS failure diagnostic: $name', async ({ code, csrf, lsof, localPost: post }) => {
    const { e } = lsEnv({ ps: lsPsLine(csrf), lsof, localPost: post });
    expect(await one(e)).toMatchObject({ status: 'error', code });
  });

  test('discovers all user-owned language servers and deduplicates by account id', async () => {
    const ls1 = languageServer('tok-a', lsBody('a@example.com', [{ label: 'Gemini', quotaInfo: { remainingFraction: 0.8 } }]));
    const ls2 = languageServer('tok-b', lsBody('b@example.com', [{ label: 'Gemini', quotaInfo: { remainingFraction: 0.4 } }]));
    const lsDup = languageServer('tok-a2', lsBody('a@example.com', [{ label: 'Gemini', quotaInfo: { remainingFraction: 0.8 } }]));
    const ports: Record<string, number> = { '345': ls1.port, '346': ls2.port, '347': lsDup.port };
    const { e } = lsEnv({
      ps: [lsPsLine('tok-a', 345), lsPsLine('tok-b', 346), lsPsLine('tok-a2', 347), lsPsLine('other', 348, 502)].join(''),
      lsof: (args) => {
        const pid = args[args.indexOf('-p') + 1] ?? '';
        return { ok: true, out: ports[pid] ? `n127.0.0.1:${ports[pid]}\n` : '' };
      },
    });
    const accs = await limits(e, { providers: ['antigravity'] });
    expect(accs.map((a) => [a.email, a.windows?.[0]?.usedPct])).toEqual([
      ['a@example.com', 20],
      ['b@example.com', 60],
    ]);
  });

  test('invalidates LS endpoint memo on auth state change or force refresh', async () => {
    const fx = switchableLs();
    const ls1 = languageServer('tok-1', lsBody('first@example.com'));
    const ls2 = languageServer('tok-2', lsBody('second@example.com'));
    fx.pointTo('tok-1', ls1.port);
    expect((await one(fx.e)).email).toBe('first@example.com');
    expect(fx.psRuns()).toBe(1);
    // Unchanged auth state reuses memoized LS endpoint, even when cli.log grows.
    write(join(fx.home, '.gemini/antigravity-cli/cli.log'), 'noisy message 1\n');
    expect((await one(fx.e)).email).toBe('first@example.com');
    expect(fx.psRuns()).toBe(1);
    write(join(fx.home, '.gemini/antigravity-cli/cli.log'), 'noisy message 1\nnoisy message 2\n');
    expect((await one(fx.e)).email).toBe('first@example.com');
    expect(fx.psRuns()).toBe(1);
    // Auth state file changes while ls1 is still alive: immediately re-discovers ls2.
    fx.pointTo('tok-2', ls2.port);
    write(join(fx.home, '.gemini/antigravity/antigravity_state.pbtxt'), 'account: "second@example.com"\n');
    expect((await one(fx.e)).email).toBe('second@example.com');
    expect(fx.psRuns()).toBe(2);
    // Explicit force bypasses memo even without file changes.
    fx.pointTo('tok-1', ls1.port);
    expect((await one(fx.e, { force: true })).email).toBe('first@example.com');
    expect(fx.psRuns()).toBe(3);

    // .gemini/antigravity-ide state file changes also invalidate the LS memo.
    fx.pointTo('tok-2', ls2.port);
    write(join(fx.home, '.gemini/antigravity-ide/antigravity_state.pbtxt'), 'account: "second@example.com"\n');
    expect((await one(fx.e)).email).toBe('second@example.com');
    expect(fx.psRuns()).toBe(4);
  });

  test('LS memo expires after LS_MEMO_MS and skipLocal does not skip named LS discovery', async () => {
    const fx = switchableLs();
    const ls1 = languageServer('tok-1', lsBody('named@example.com'));
    const ls2 = languageServer('tok-2', lsBody('fresh@example.com'));
    fx.pointTo('tok-1', ls1.port);

    // skipLocal: ['antigravity'] must NOT hide named LS accounts.
    const a = await one(fx.e, { skipLocal: ['antigravity'] });
    expect(a).toMatchObject({ status: 'ok', email: 'named@example.com', id: hashId('named@example.com') });
    expect(fx.psRuns()).toBe(1);

    // Advancing clock by LS_MEMO_MS (60s, well under 10m agyEveryMs) re-discovers newly started LS.
    fx.pointTo('tok-2', ls2.port);
    fx.advance(LS_MEMO_MS);
    expect((await one(fx.e)).email).toBe('fresh@example.com');
    expect(fx.psRuns()).toBe(2);
  });
});

const agyOut =
  '{"command":{"name":"usage","data":{"groups":[{"name":"Gemini Models","buckets":[{"name":"Weekly","window":"weekly","remaining_fraction":0.5}]}]}}}';

/** A home with agy on its PATH stubbed in memory, counting its runs and
 * keeping its environment. Seeds an Antigravity state file by default so
 * agyUsage knows the home has been initialized. */
function agyHome(
  out: string | null | ((ctx: { home: string; run: number; args: string[]; env: Record<string, string> }) => Ran),
  opts: {
    state?: boolean;
    ps?: (args: string[], env: Record<string, string>) => Ran;
    lsof?: (args: string[], env: Record<string, string>) => Ran;
    localPost?: UsageEnv['localPost'];
  } = {},
) {
  const { state = true, ps, lsof, localPost: post } = opts;
  const home = tempHome();
  let runCount = 0;
  let lastEnv: Record<string, string> = {};
  if (state) write(join(home, '.gemini/antigravity-cli/jetski_state.pbtxt'), 'installation_uuid: "test"\n');
  write(join(home, 'agybin/agy'), '', 0o700);
  let now = TEST_NOW;
  const e = testEnv(home, {
    env: { PATH: join(home, 'agybin') },
    now: () => now,
    ...(post ? { localPost: post } : {}),
    run: stubRun({
      ps,
      lsof,
      agy: (args, env) => {
        runCount++;
        lastEnv = env;
        if (typeof out === 'function') return out({ home, run: runCount, args, env });
        expect(args).toEqual(['usage', '--json']);
        return out === null ? { out: '', ok: false } : { out: `Loading…\n${out}\n`, ok: true };
      },
    }),
  });
  return { home, e, runs: () => runCount, env: () => lastEnv, at: (t: number) => (now = t) };
}

/** A manual refresh with the CLI fallback turned on (usage.antigravityCli);
 * the polls between refreshes pass antigravityCli without force. */
const cli = { antigravityCli: true, force: true };
const poll = { antigravityCli: true };

describe('agy', () => {
  test('never by default: neither a poll nor a manual refresh runs it', async () => {
    const h = agyHome(agyOut);
    for (const o of [{}, { force: true }, poll]) {
      // It says agy could read it here, which the UIs offer to do once.
      expect(await one(h.e, o)).toMatchObject({ status: 'missing', code: 'not_running', cli: true });
    }
    expect(h.runs()).toBe(0);
  });

  test('never beside a language server that runs but has no ports or does not answer', async () => {
    let lsofOut = '';
    const h = agyHome(agyOut, {
      ps: () => ({ ok: true, out: lsPsLine('tok', 345, h.e.uid) }),
      lsof: () => ({ ok: true, out: lsofOut }),
      localPost: () => Promise.reject(new HttpError('network')),
    });
    expect(await one(h.e, cli)).toMatchObject({ status: 'error', code: 'no_ports' });
    expect(h.runs()).toBe(0);
    // Also when a port is discovered but refuses connections -> no_answer, still never runs agy.
    h.e.platform = 'darwin';
    lsofOut = 'n127.0.0.1:19999\n';
    expect(await one(h.e, cli)).toMatchObject({ status: 'error', code: 'no_answer' });
    expect(h.runs()).toBe(0);
  });

  test('does not launch agy when no Antigravity state exists in HOME, avoiding browser OAuth prompts', async () => {
    const h = agyHome(agyOut, { state: false });
    const missing = await one(h.e, cli);
    expect(missing).toMatchObject({ status: 'missing', code: 'not_running' });
    // Nothing for agy to read with: not offered.
    expect(missing.cli).toBeUndefined();
    expect(h.runs()).toBe(0);
    // Once local Antigravity state appears (e.g. after the user signs in), a manual refresh runs agy.
    write(join(h.home, '.gemini/antigravity-cli/cache/onboarding.json'), '{"onboardingComplete":true}\n');
    expect(await one(h.e, cli)).toMatchObject({ status: 'ok', source: 'cli' });
    expect(h.runs()).toBe(1);
  });

  test('without a language server: agy’s numbers, with automatic updates off', async () => {
    const h = agyHome(
      '{"email":"ag@example.com","models":[{"model":"Gemini 3 Flash","remainingFraction":0.9,"resetTime":"2026-11-16T17:00:00Z"}]}',
    );
    const a = await one(h.e, cli);
    expect(a).toMatchObject({ status: 'ok', source: 'cli', email: 'ag@example.com', id: hashId('ag@example.com') });
    expect(a.windows).toEqual([
      { kind: 'model', label: 'Gemini 3 Flash', usedPct: 10, resetsAt: Date.UTC(2026, 10, 16, 17) / 1000, windowSec: 5 * 3600 },
    ]);
    expect(h.env().AGY_CLI_DISABLE_AUTO_UPDATE).toBe('true');
    expect(h.env().NO_COLOR).toBe('1');
    // Nothing runs and there is no agy: missing.
    expect(await one(testEnv(tempHome(), { run: stubRun({}) }), cli)).toMatchObject({ status: 'missing', code: 'not_running' });
  });

  test('watched polls run agy throttled by agyEveryMs while unattended polls never spawn agy', async () => {
    const h = agyHome(agyOut);
    const watched = { antigravityCli: true, watching: true };
    // Unattended poll (no watching, no force): never spawns agy.
    expect(await one(h.e, poll)).toMatchObject({ status: 'missing', code: 'not_running' });
    expect(h.runs()).toBe(0);
    // Watched poll with antigravityCli off: never spawns agy.
    expect(await one(h.e, { watching: true })).toMatchObject({ status: 'missing', code: 'not_running' });
    expect(h.runs()).toBe(0);
    // First watched poll with antigravityCli on: runs agy and caches answer.
    const first = await one(h.e, watched);
    expect(first).toMatchObject({ status: 'ok', source: 'cli', asOf: testNowSec });
    expect(h.runs()).toBe(1);
    // Subsequent watched poll within agyEveryMs reuses cached answer without spawning agy.
    h.at(TEST_NOW + h.e.t.agyEveryMs - 1000);
    expect((await one(h.e, watched)).asOf).toBe(testNowSec);
    expect(h.runs()).toBe(1);
    // After agyEveryMs elapses, next watched poll refreshes via agy.
    h.at(TEST_NOW + h.e.t.agyEveryMs);
    expect((await one(h.e, watched)).asOf).toBe((TEST_NOW + h.e.t.agyEveryMs) / 1000);
    expect(h.runs()).toBe(2);
    // Failure backs off for agyBackoffMs even on watched polls, then retries once backoff ends.
    const f = agyHome(null);
    expect(await one(f.e, watched)).toMatchObject({ status: 'error', code: 'agy_failed' });
    expect(f.runs()).toBe(1);
    f.at(TEST_NOW + f.e.t.agyEveryMs);
    expect(await one(f.e, watched)).toMatchObject({ status: 'error', code: 'agy_failed' });
    expect(f.runs()).toBe(1);
    f.at(TEST_NOW + f.e.t.agyBackoffMs);
    expect(await one(f.e, watched)).toMatchObject({ status: 'error', code: 'agy_failed' });
    expect(f.runs()).toBe(2);
  });

  test('a manual refresh runs it; the polls within agyEveryMs get its answer, later ones none', async () => {
    const h = agyHome(agyOut);
    const a = await one(h.e, cli);
    expect(a).toMatchObject({ status: 'ok', asOf: testNowSec });
    expect(a.windows?.[0]).toMatchObject({ kind: 'weekly', usedPct: 50 });
    h.at(TEST_NOW + h.e.t.agyEveryMs - 1000);
    expect((await one(h.e, poll)).asOf).toBe(testNowSec);
    expect(h.runs()).toBe(1);
    h.at(TEST_NOW + h.e.t.agyEveryMs);
    expect(await one(h.e, poll)).toMatchObject({ status: 'missing', code: 'not_running' });
    expect(h.runs()).toBe(1);
    expect((await one(h.e, cli)).asOf).toBe((TEST_NOW + h.e.t.agyEveryMs) / 1000);
    expect(h.runs()).toBe(2);
  });

  test('a failure stands for agyBackoffMs; a run cut short is not kept', async () => {
    const h = agyHome(null);
    expect(await one(h.e, cli)).toMatchObject({ status: 'error', code: 'agy_failed' });
    for (let i = 1; i < 3; i++) {
      h.at(TEST_NOW + i * h.e.t.agyEveryMs);
      expect(await one(h.e, poll)).toMatchObject({ status: 'error', code: 'agy_failed' });
    }
    h.at(TEST_NOW + h.e.t.agyBackoffMs);
    expect(await one(h.e, poll)).toMatchObject({ status: 'missing', code: 'not_running' });
    expect(h.runs()).toBe(1);
    const c = agyHome(agyOut);
    const ac = new AbortController();
    ac.abort();
    await one({ ...c.e, signal: ac.signal }, cli);
    expect(c.e.memo.agy.size).toBe(0);
  });

  test('its account from its log; skipped by it before agy runs', async () => {
    const h = agyHome(agyOut);
    write(
      join(h.home, '.gemini/antigravity-cli/cli.log'),
      'I1116 18:36:40.004176 1 server_oauth.go:221] applyAuthResult: email=old@example.com, authMethod=consumer\n' +
        'I1116 18:36:40.004185 1 server_oauth.go:226] OAuth: authenticated successfully as AG@Example.com\n',
    );
    const a = await one(h.e, cli);
    expect(a).toMatchObject({ status: 'ok', email: 'AG@Example.com', id: hashId('ag@example.com') });
    // Another machine reads it: not even a manual refresh runs agy for it.
    const b = await one(h.e, { ...cli, skip: [`antigravity:${hashId('ag@example.com')}`] });
    expect(b).toMatchObject({ status: 'skipped', id: a.id });
    expect(h.runs()).toBe(1);
    expect((await one(agyHome(agyOut).e, cli)).id).toBeUndefined();
    // This machine's account without an id: nothing runs.
    const c = agyHome(agyOut);
    expect((await one(c.e, { ...cli, skipLocal: ['antigravity'] })).status).toBe('skipped');
    expect(c.runs()).toBe(0);
  });

  test('agy 1.5’s groups of buckets and window normalization', () => {
    const out =
      '{"conversation_id":"","status":"SUCCESS","response":"Gemini Models\\tWeekly Limit Remaining\\t85%\\n","command":{"name":"usage","data":{"email":" AG@Example.com ","plan":"Google AI Pro","groups":[' +
      '{"name":"Gemini Models","buckets":[{"id":"gemini-weekly","name":"Weekly Limit Remaining","window":"weekly","remaining_fraction":0.85,"reset_time":"2026-11-21T06:22:44Z"},' +
      '{"id":"gemini-5h","name":"Five Hour Limit Remaining","window":"5h","remaining_fraction":0.65,"reset_time":"2026-11-15T19:55:53Z"}]},' +
      '{"name":"Gemini 4 Argon","buckets":[{"id":"argon-weekly","name":"Gemini 4 Argon Weekly Limit","window":"monthly-ish","remaining_fraction":1,"reset_time":"2026-11-22T19:48:33Z"}]}]}}}';
    const a: Account = { provider: 'antigravity', status: '' };
    expect(parseAgy(a, out + '\ntrailing text')).toBe(true);
    expect(a.plan).toBe('Google AI Pro');
    expect([a.email, a.id]).toEqual(['AG@Example.com', hashId('ag@example.com')]);
    expect(a.windows).toEqual([
      { kind: 'weekly', label: 'Gemini Models', usedPct: 15, resetsAt: 1795242164, windowSec: 7 * 86400 },
      { kind: 'session', label: 'Gemini Models', usedPct: 35, resetsAt: Date.UTC(2026, 10, 15, 19, 55, 53) / 1000, windowSec: 5 * 3600 },
      {
        kind: 'model',
        label: 'Gemini 4 Argon Weekly Limit',
        usedPct: 0,
        resetsAt: Date.UTC(2026, 10, 22, 19, 48, 33) / 1000,
        windowSec: 7 * 86400,
      },
    ]);
    expect(inferAntigravityWindowSec('Five Hour Limit', 0, 0)).toBe(5 * 3600);
    expect(inferAntigravityWindowSec('Gemini 3 Pro', testNowSec + 4 * 3600, testNowSec)).toBe(5 * 3600);
    expect(inferAntigravityWindowSec('Gemini 3 Pro', testNowSec + 3 * 86400, testNowSec)).toBe(7 * 86400);
  });

  test('cli.log growth does not churn cache; real auth state change invalidates it', async () => {
    const h = agyHome(agyOut);
    const log = join(h.home, '.gemini/antigravity-cli/cli.log');
    write(log, 'OAuth: authenticated successfully as first@example.com\n');
    expect((await one(h.e, cli)).email).toBe('first@example.com');
    h.at(TEST_NOW + 10_000);
    expect((await one(h.e, poll)).email).toBe('first@example.com');
    expect(h.runs()).toBe(1);
    // Appending to cli.log does NOT invalidate the agy cache.
    h.at(TEST_NOW + 20_000);
    write(log, 'OAuth: authenticated successfully as first@example.com\nextra CLI log line\n');
    expect((await one(h.e, poll)).email).toBe('first@example.com');
    expect(h.runs()).toBe(1);
    // Changing an actual auth/state file invalidates the cache at once.
    write(log, 'OAuth: authenticated successfully as second@example.com\n');
    write(join(h.home, '.gemini/antigravity-cli/jetski_state.pbtxt'), 'installation_uuid: "switched"\n');
    expect(await one(h.e, poll)).toMatchObject({ status: 'missing', code: 'not_running' });
    expect(h.runs()).toBe(1);
    expect((await one(h.e, cli)).email).toBe('second@example.com');
    expect(h.runs()).toBe(2);
  });

  test('agyEmail follows in-tree rotated cli.log symlinks, reads head on oversized logs, and keeps memo across agy’s own log rotation', async () => {
    // Real agy installs maintain cli.log -> log/cli-YYYYMMDD_HHMMSS.log.
    const h = agyHome(agyOut);
    const cliDir = join(h.home, '.gemini/antigravity-cli');
    const rotated = join(cliDir, 'log/cli-20261128_220500.log');
    write(rotated, 'I1128 22:05:00.502 1 server_oauth.go:226] OAuth: authenticated successfully as Symlink@Example.com\n');
    symlinkSync('log/cli-20261128_220500.log', join(cliDir, 'cli.log'));
    const a = await one(h.e, cli);
    expect(a).toMatchObject({ status: 'ok', email: 'Symlink@Example.com', id: hashId('symlink@example.com') });
    expect(await one(h.e, { ...poll, skip: [`antigravity:${hashId('symlink@example.com')}`] })).toMatchObject({
      status: 'skipped',
      id: a.id,
    });

    // Long per-session rotated log (>256 KiB) with OAuth line only at startup still resolves email.
    const hBig = agyHome(agyOut);
    const bigDir = join(hBig.home, '.gemini/antigravity-cli');
    const bigLog = join(bigDir, 'log/cli-20261128_220501.log');
    write(
      bigLog,
      'I1128 22:05:00.502 1 server_oauth.go:221] applyAuthResult: email=longsession@example.com, authMethod=consumer\n' +
        'x'.repeat(300 * 1024),
    );
    symlinkSync('log/cli-20261128_220501.log', join(bigDir, 'cli.log'));
    expect((await one(hBig.e, cli)).email).toBe('longsession@example.com');

    // When agy itself rotates cli.log during a run, the post-run stamp is memoized so
    // the polls within agyEveryMs get the answer without agy running again.
    const hRot = agyHome(({ home, run: n }) => {
      const agyDir = join(home, '.gemini/antigravity-cli');
      const f = `log/cli-run-${n}.log`;
      write(
        join(agyDir, f),
        `I1128 22:05:00.502 1 server_oauth.go:226] OAuth: authenticated successfully as rotate@example.com\nrun ${n}\n`,
      );
      rmSync(join(agyDir, 'cli.log'), { force: true });
      symlinkSync(f, join(agyDir, 'cli.log'));
      return { ok: true, out: `${agyOut}\n` };
    });
    expect((await one(hRot.e, cli)).email).toBe('rotate@example.com');
    expect(hRot.runs()).toBe(1);
    hRot.at(TEST_NOW + 60_000);
    expect((await one(hRot.e, poll)).email).toBe('rotate@example.com');
    expect(hRot.runs()).toBe(1);
    // An external account switch updating jetski_state.pbtxt drops the answer at once.
    write(join(hRot.home, '.gemini/antigravity-cli/jetski_state.pbtxt'), 'installation_uuid: "switched-account"\n');
    hRot.at(TEST_NOW + 70_000);
    expect(await one(hRot.e, poll)).toMatchObject({ status: 'missing', code: 'not_running' });
    expect(hRot.runs()).toBe(1);
  });

  test.each<{ name: string; setup: (home: string) => void; wrongUid?: boolean }>([
    {
      name: 'escaping symlink outside antigravity-cli',
      setup: (home) => {
        const outside = join(home, 'outside.log');
        write(outside, 'OAuth: authenticated successfully as leaked@example.com\n');
        symlinkSync(outside, join(home, '.gemini/antigravity-cli/cli.log'));
      },
    },
    {
      name: 'sibling prefix-collision directory escape',
      setup: (home) => {
        write(join(home, '.gemini/antigravity-cli-evil/x.log'), 'OAuth: authenticated successfully as sibling@example.com\n');
        symlinkSync('../antigravity-cli-evil/x.log', join(home, '.gemini/antigravity-cli/cli.log'));
      },
    },
    {
      name: 'intermediate symlinked log/ directory escape',
      setup: (home) => {
        const externalDir = join(home, 'external-logs');
        write(join(externalDir, 'cli-1.log'), 'OAuth: authenticated successfully as dirleak@example.com\n');
        symlinkSync(externalDir, join(home, '.gemini/antigravity-cli/log'));
        symlinkSync('log/cli-1.log', join(home, '.gemini/antigravity-cli/cli.log'));
      },
    },
    {
      name: 'wrong-uid regular cli.log',
      wrongUid: true,
      setup: (home) => {
        write(join(home, '.gemini/antigravity-cli/cli.log'), 'OAuth: authenticated successfully as other@example.com\n');
      },
    },
    {
      name: 'wrong-uid symlinked cli.log',
      wrongUid: true,
      setup: (home) => {
        write(join(home, '.gemini/antigravity-cli/log/cli-1.log'), 'OAuth: authenticated successfully as other-link@example.com\n');
        symlinkSync('log/cli-1.log', join(home, '.gemini/antigravity-cli/cli.log'));
      },
    },
  ])('agyEmail refuses $name', async ({ setup, wrongUid }) => {
    const h = agyHome(agyOut);
    setup(h.home);
    const env = wrongUid ? { ...h.e, uid: (process.getuid?.() ?? 0) + 999 } : h.e;
    expect((await one(env, cli)).email).toBeUndefined();
  });

  extended('agyEmail refuses FIFO cli.log files', async () => {
    if (process.platform === 'win32') return;
    // FIFO at cli.log (directly or via in-tree symlink) must not block (O_NONBLOCK + isFile check).
    for (const rel of ['cli.log', 'log/pipe.log']) {
      const h = agyHome(agyOut);
      const cliDir = join(h.home, '.gemini/antigravity-cli');
      mkdirSync(join(cliDir, 'log'), { recursive: true });
      if (Bun.spawnSync(['mkfifo', join(cliDir, rel)]).exitCode === 0) {
        if (rel !== 'cli.log') symlinkSync(rel, join(cliDir, 'cli.log'));
        const a = await one(h.e, cli);
        expect(a.status).toBe('ok');
        expect(a.email).toBeUndefined();
      }
    }
  });
});

extendedDescribe('a program’s process group', () => {
  /** A program that leaves sleep behind (recording its pid) and exits, or
   * waits for it. */
  function leaver(wait: boolean) {
    const home = tempHome();
    const pidFile = join(home, 'sleep.pid');
    const bin = script(join(home, 'agy'), `/bin/sleep 300 >/dev/null 2>&1 &\necho $! > ${pidFile}\n${wait ? 'wait' : 'echo done'}`);
    return { bin, pidFile };
  }

  async function gone(pidFile: string) {
    let pid = 0;
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline && !pid) {
      try {
        pid = Number(readFileSync(pidFile, 'utf8').trim());
      } catch {
        await Bun.sleep(20);
      }
    }
    expect(pid).toBeGreaterThan(0);
    while (Date.now() < deadline) {
      try {
        process.kill(pid, 0);
      } catch {
        return;
      }
      await Bun.sleep(20);
    }
    process.kill(pid, 'SIGKILL');
    throw new Error(`process ${pid} outlived the program`);
  }

  /** Aborts ac once the program recorded its helper. */
  async function abortWhenStarted(pidFile: string, ac: AbortController) {
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      try {
        if (readFileSync(pidFile, 'utf8').trim()) break;
      } catch {
        // not yet
      }
      await Bun.sleep(20);
    }
    ac.abort();
  }

  extended(
    'killed once the program exited',
    async () => {
      const { bin, pidFile } = leaver(false);
      const r = await run(bin, [], { env: {}, ms: 10_000 });
      expect(r).toEqual({ out: 'done\n', ok: true });
      await gone(pidFile);
    },
    30_000,
  );

  extended(
    'killed when it times out',
    async () => {
      const { bin, pidFile } = leaver(true);
      const start = Date.now();
      expect((await run(bin, [], { env: {}, ms: 3000 })).ok).toBe(false);
      expect(Date.now() - start).toBeLessThan(10_000);
      await gone(pidFile);
    },
    30_000,
  );

  extended(
    'killed when its request ends',
    async () => {
      const { bin, pidFile } = leaver(true);
      const ac = new AbortController();
      void abortWhenStarted(pidFile, ac);
      expect((await run(bin, [], { env: {}, ms: 30_000, signal: ac.signal })).ok).toBe(false);
      await gone(pidFile);
    },
    30_000,
  );
});
