// Antigravity: its language server found among the user's own processes
// (fake ps and lsof), asked on loopback only, remembered while it answers;
// agy never by default, and with antigravityCli only on a manual refresh
// (force) and never beside a language server, its answer kept for the
// polls within agyEveryMs, backed off after a failure, its account from
// its log, its process group killed.
import { afterAll, afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { extended } from '#shared/testdata/extended.ts';
import { mkdirSync, readFileSync, renameSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { FakeAPI, TEST_NOW, removeHomes, script, tempHome, testEnv, testNowSec, write } from '../testdata/machine.ts';
import { hashId, type Account, type UsageEnv } from './env.ts';
import { LS_MEMO_MS, parseAgy, parsePS, procPorts } from './antigravity.ts';
import { limits } from './limits.ts';
import { run } from './run.ts';

// Fake programs may start slowly on a loaded machine (a new script is
// assessed on its first run on macOS).
setDefaultTimeout(60_000);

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

describe('the language server', () => {
  test('found among the user’s own processes, asked on its loopback port', async () => {
    const ls = languageServer(
      'tok-1',
      `{"userStatus":{"email":"ag@example.com","planStatus":{"planInfo":{"planName":"Pro"}},
        "cascadeModelConfigData":{"clientModelConfigs":[
          {"label":"Gemini 3 Pro","quotaInfo":{"remainingFraction":0.25,"resetTime":"2026-11-16T17:00:00Z"}},
          {"label":"Claude Sonnet","quotaInfo":{"resetTime":"2026-11-16T18:00:00Z"}},
          {"label":"No quota"}]}}}`,
    );
    const home = tempHome();
    const e = testEnv(home, { platform: 'darwin', uid: 501 });
    e.programs.ps = script(
      join(home, 'bin/ps'),
      `[ "$*" = "-ax -o uid=,pid=,command=" ] || exit 9
cat <<'EOF'
  501    12 /usr/bin/zsh
  502   300 /Applications/Antigravity.app/Contents/Resources/bin/language_server_macos_arm --csrf_token other-user
  501   345 /Applications/Antigravity.app/Contents/Resources/bin/language_server_macos_arm --csrf_token tok-1 --random_port
EOF`,
    );
    e.programs.lsof = script(
      join(home, 'bin/lsof'),
      `[ "$*" = "-nP -a -p 345 -iTCP -sTCP:LISTEN -Fn" ] || exit 9
printf 'p345\\nf20\\nn127.0.0.1:${ls.port}\\nf21\\nn10.0.0.2:9999\\n'`,
    );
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
      { kind: 'model', label: 'Gemini 3 Pro', usedPct: 75, resetsAt: Date.UTC(2026, 10, 16, 17) / 1000 },
      { kind: 'model', label: 'Claude Sonnet', usedPct: 100, resetsAt: Date.UTC(2026, 10, 16, 18) / 1000 },
    ]);
  });

  extended('remembered while it answers; found again after it restarted elsewhere', async () => {
    const home = tempHome();
    const state = join(home, 'state');
    const runs = join(home, 'runs');
    const e = testEnv(home, { platform: 'darwin', uid: 501 });
    e.programs.ps = script(
      join(home, 'bin/ps'),
      `echo ps >> ${runs}.ps\nprintf '  501   345 /x/language_server_macos_arm --csrf_token %s antigravity\\n' "$(cut -d' ' -f1 ${state})"`,
    );
    e.programs.lsof = script(join(home, 'bin/lsof'), `echo lsof >> ${runs}.lsof\nprintf 'n127.0.0.1:%s\\n' "$(cut -d' ' -f2 ${state})"`);
    const body = (rem: number) =>
      `{"userStatus":{"email":"ag@example.com","cascadeModelConfigData":{"clientModelConfigs":[{"label":"M","quotaInfo":{"remainingFraction":${rem}}}]}}}`;
    const ls1 = languageServer('tok-1', body(0.6));
    write(state, `tok-1 ${ls1.port}`);
    expect((await one(e)).windows?.[0]?.usedPct).toBe(40);
    expect([count(`${runs}.ps`), count(`${runs}.lsof`)]).toEqual([1, 1]);
    expect((await one(e)).windows?.[0]?.usedPct).toBe(40);
    expect([count(`${runs}.ps`), count(`${runs}.lsof`)]).toEqual([1, 1]);
    ls1.stop();
    const ls2 = languageServer('tok-2', body(0.25));
    write(state, `tok-2 ${ls2.port}`);
    expect((await one(e)).windows?.[0]?.usedPct).toBe(75);
    expect([count(`${runs}.ps`), count(`${runs}.lsof`)]).toEqual([2, 2]);
    expect((await one(e)).windows?.[0]?.usedPct).toBe(75);
    expect([count(`${runs}.ps`), count(`${runs}.lsof`)]).toEqual([2, 2]);
  });

  test('ps: only the user’s own servers', () => {
    const out =
      '  0   10 /opt/antigravity/language_server_linux_x64 --csrf_token=root-tok\n' +
      '1001   20 /opt/antigravity/language_server_linux_x64 --csrf_token=other-tok\n' +
      '1000   30 /opt/antigravity/language_server_linux_x64 --csrf_token=mine\n' +
      'bad    40 /opt/antigravity/language_server_linux_x64 --csrf_token=junk\n';
    expect(parsePS(out, 1000)).toEqual([{ pid: 30, csrf: 'mine' }]);
  });

  test('/proc: the loopback ports the process listens on', async () => {
    const root = join(tempHome(), 'proc');
    const fd = join(root, '77/fd');
    mkdirSync(fd, { recursive: true });
    symlinkSync('socket:[1111]', join(fd, '3'));
    symlinkSync('socket:[2222]', join(fd, '4'));
    symlinkSync('/dev/null', join(fd, '5'));
    write(
      join(root, 'net/tcp'),
      `  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 0100007F:A1B2 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 1111 1 0000000000000000 100 0 0 10 0
   1: 0100007F:0050 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 3333 1 0000000000000000 100 0 0 10 0
   2: 0200000A:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 2222 1 0000000000000000 100 0 0 10 0
`,
    );
    expect(await procPorts(root, 77)).toEqual([0xa1b2]);
  });

  test('discovers all user-owned language servers and deduplicates by account id', async () => {
    const ls1 = languageServer(
      'tok-a',
      `{"userStatus":{"email":"a@example.com","cascadeModelConfigData":{"clientModelConfigs":[{"label":"Gemini","quotaInfo":{"remainingFraction":0.8}}]}}}`,
    );
    const ls2 = languageServer(
      'tok-b',
      `{"userStatus":{"email":"b@example.com","cascadeModelConfigData":{"clientModelConfigs":[{"label":"Gemini","quotaInfo":{"remainingFraction":0.4}}]}}}`,
    );
    const lsDup = languageServer(
      'tok-a2',
      `{"userStatus":{"email":"a@example.com","cascadeModelConfigData":{"clientModelConfigs":[{"label":"Gemini","quotaInfo":{"remainingFraction":0.8}}]}}}`,
    );
    const home = tempHome();
    const e = testEnv(home, { platform: 'darwin', uid: 501 });
    e.programs.ps = script(
      join(home, 'bin/ps'),
      `cat <<'EOF'
  501   345 /x/language_server_macos_arm --csrf_token tok-a antigravity
  501   346 /x/language_server_macos_arm --csrf_token tok-b antigravity
  501   347 /x/language_server_macos_arm --csrf_token tok-a2 antigravity
  502   348 /x/language_server_macos_arm --csrf_token other antigravity
EOF`,
    );
    e.programs.lsof = script(
      join(home, 'bin/lsof'),
      `case "$*" in
  *"-p 345"*) printf 'n127.0.0.1:${ls1.port}\\n' ;;
  *"-p 346"*) printf 'n127.0.0.1:${ls2.port}\\n' ;;
  *"-p 347"*) printf 'n127.0.0.1:${lsDup.port}\\n' ;;
esac`,
    );
    const accs = await limits(e, { providers: ['antigravity'] });
    expect(accs.map((a) => [a.email, a.windows?.[0]?.usedPct])).toEqual([
      ['a@example.com', 20],
      ['b@example.com', 60],
    ]);
  });

  test('invalidates LS endpoint memo on auth state change or force refresh', async () => {
    const home = tempHome();
    const state = join(home, 'state');
    const runs = join(home, 'runs');
    const e = testEnv(home, { platform: 'darwin', uid: 501 });
    e.programs.ps = script(
      join(home, 'bin/ps'),
      `echo ps >> ${runs}.ps\nprintf '  501   345 /x/language_server_macos_arm --csrf_token %s antigravity\\n' "$(cut -d' ' -f1 ${state})"`,
    );
    e.programs.lsof = script(join(home, 'bin/lsof'), `printf 'n127.0.0.1:%s\\n' "$(cut -d' ' -f2 ${state})"`);
    const body = (email: string) =>
      `{"userStatus":{"email":"${email}","cascadeModelConfigData":{"clientModelConfigs":[{"label":"M","quotaInfo":{"remainingFraction":0.5}}]}}}`;
    const ls1 = languageServer('tok-1', body('first@example.com'));
    const ls2 = languageServer('tok-2', body('second@example.com'));
    write(state, `tok-1 ${ls1.port}`);
    expect((await one(e)).email).toBe('first@example.com');
    expect(count(`${runs}.ps`)).toBe(1);
    // Unchanged auth state reuses memoized LS endpoint.
    expect((await one(e)).email).toBe('first@example.com');
    expect(count(`${runs}.ps`)).toBe(1);
    // Auth state file changes while ls1 is still alive: immediately re-discovers ls2.
    write(state, `tok-2 ${ls2.port}`);
    write(join(home, '.gemini/antigravity/antigravity_state.pbtxt'), 'account: "second@example.com"\n');
    expect((await one(e)).email).toBe('second@example.com');
    expect(count(`${runs}.ps`)).toBe(2);
    // Explicit force bypasses memo even without file changes.
    write(state, `tok-1 ${ls1.port}`);
    expect((await one(e, { force: true })).email).toBe('first@example.com');
    expect(count(`${runs}.ps`)).toBe(3);

    // .gemini/antigravity-ide state file changes also invalidate the LS memo.
    write(state, `tok-2 ${ls2.port}`);
    write(join(home, '.gemini/antigravity-ide/antigravity_state.pbtxt'), 'account: "second@example.com"\n');
    expect((await one(e)).email).toBe('second@example.com');
    expect(count(`${runs}.ps`)).toBe(4);
  });

  test('LS memo expires after LS_MEMO_MS and skipLocal does not skip named LS discovery', async () => {
    const home = tempHome();
    const state = join(home, 'state');
    const runs = join(home, 'runs');
    let now = TEST_NOW;
    const e = testEnv(home, { platform: 'darwin', uid: 501, now: () => now });
    e.programs.ps = script(
      join(home, 'bin/ps'),
      `echo ps >> ${runs}.ps\nprintf '  501   345 /x/language_server_macos_arm --csrf_token %s antigravity\\n' "$(cut -d' ' -f1 ${state})"`,
    );
    e.programs.lsof = script(join(home, 'bin/lsof'), `printf 'n127.0.0.1:%s\\n' "$(cut -d' ' -f2 ${state})"`);
    const body = (email: string) =>
      `{"userStatus":{"email":"${email}","cascadeModelConfigData":{"clientModelConfigs":[{"label":"M","quotaInfo":{"remainingFraction":0.5}}]}}}`;
    const ls1 = languageServer('tok-1', body('named@example.com'));
    const ls2 = languageServer('tok-2', body('fresh@example.com'));
    write(state, `tok-1 ${ls1.port}`);

    // skipLocal: ['antigravity'] must NOT hide named LS accounts.
    const a = await one(e, { skipLocal: ['antigravity'] });
    expect(a).toMatchObject({ status: 'ok', email: 'named@example.com', id: hashId('named@example.com') });
    expect(count(`${runs}.ps`)).toBe(1);

    // Advancing clock by LS_MEMO_MS (60s, well under 10m agyEveryMs) re-discovers newly started LS.
    write(state, `tok-2 ${ls2.port}`);
    now += LS_MEMO_MS;
    expect((await one(e)).email).toBe('fresh@example.com');
    expect(count(`${runs}.ps`)).toBe(2);
  });
});

const agyOut =
  '{"command":{"name":"usage","data":{"groups":[{"name":"Gemini Models","buckets":[{"name":"Weekly","window":"weekly","remaining_fraction":0.5}]}]}}}';

/** A home with agy on its PATH printing out (or failing), counting its
 * runs and keeping its environment. Seeds an Antigravity state file by
 * default so agyUsage knows the home has been initialized. */
function agyHome(out: string | null, { state = true }: { state?: boolean } = {}) {
  const home = tempHome();
  const runs = join(home, 'runs');
  if (state) write(join(home, '.gemini/antigravity-cli/jetski_state.pbtxt'), 'installation_uuid: "test"\n');
  script(
    join(home, 'agybin/agy'),
    `echo run >> ${runs}\n/usr/bin/env > ${home}/env\n[ "$*" = "-p /usage --output-format json" ] || exit 9\n${out === null ? 'exit 1' : `echo 'Loading…'\necho '${out}'`}`,
  );
  let now = TEST_NOW;
  const e = testEnv(home, { env: { PATH: join(home, 'agybin') }, now: () => now });
  return { home, e, runs: () => count(runs), at: (t: number) => (now = t) };
}

/** A manual refresh with the CLI fallback turned on (usage.antigravityCli);
 * the polls between refreshes pass antigravityCli without force. */
const cli = { antigravityCli: true, force: true };
const poll = { antigravityCli: true };

describe('agy', () => {
  test('never by default: neither a poll nor a manual refresh runs it', async () => {
    const h = agyHome(agyOut);
    for (const o of [{}, { force: true }, poll]) {
      expect(await one(h.e, o)).toMatchObject({ status: 'missing', code: 'not_running' });
    }
    expect(h.runs()).toBe(0);
  });

  test('never beside a language server that runs but does not answer', async () => {
    const h = agyHome(agyOut);
    h.e.programs.ps = script(
      join(h.home, 'bin/ps'),
      `printf '  %s   345 /x/language_server_macos_arm --csrf_token tok antigravity\\n' ${h.e.uid}`,
    );
    expect(await one(h.e, cli)).toMatchObject({ status: 'error', code: 'no_answer' });
    expect(h.runs()).toBe(0);
  });

  test('does not launch agy when no Antigravity state exists in HOME, avoiding browser OAuth prompts', async () => {
    const h = agyHome(agyOut, { state: false });
    expect(await one(h.e, cli)).toMatchObject({ status: 'missing', code: 'not_running' });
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
    expect(a.windows).toEqual([{ kind: 'model', label: 'Gemini 3 Flash', usedPct: 10, resetsAt: Date.UTC(2026, 10, 16, 17) / 1000 }]);
    const env = readFileSync(join(h.home, 'env'), 'utf8');
    expect(env).toContain('AGY_CLI_DISABLE_AUTO_UPDATE=true');
    expect(env).toContain('NO_COLOR=1');
    // Nothing runs and there is no agy: missing.
    expect(await one(testEnv(tempHome()), cli)).toMatchObject({ status: 'missing', code: 'not_running' });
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

  test('its account from its log; skipped by it', async () => {
    const h = agyHome(agyOut);
    write(
      join(h.home, '.gemini/antigravity-cli/cli.log'),
      'I1116 18:36:40.004176 1 server_oauth.go:221] applyAuthResult: email=old@example.com, authMethod=consumer\n' +
        'I1116 18:36:40.004185 1 server_oauth.go:226] OAuth: authenticated successfully as AG@Example.com\n',
    );
    const a = await one(h.e, cli);
    expect(a).toMatchObject({ status: 'ok', email: 'AG@Example.com', id: hashId('ag@example.com') });
    const b = await one(h.e, { ...poll, skip: [`antigravity:${hashId('ag@example.com')}`] });
    expect(b).toMatchObject({ status: 'skipped', id: a.id });
    expect((await one(agyHome(agyOut).e, cli)).id).toBeUndefined();
    // This machine's account without an id: nothing runs.
    const c = agyHome(agyOut);
    expect((await one(c.e, { ...cli, skipLocal: ['antigravity'] })).status).toBe('skipped');
    expect(c.runs()).toBe(0);
  });

  test('agy 1.5’s groups of buckets', () => {
    const out =
      '{"conversation_id":"","status":"SUCCESS","response":"Gemini Models\\tWeekly Limit Remaining\\t85%\\n","command":{"name":"usage","data":{"plan":"Google AI Pro","groups":[' +
      '{"name":"Gemini Models","buckets":[{"id":"gemini-weekly","name":"Weekly Limit Remaining","window":"weekly","remaining_fraction":0.85,"reset_time":"2026-11-21T06:22:44Z"},' +
      '{"id":"gemini-5h","name":"Five Hour Limit Remaining","window":"5h","remaining_fraction":0.65,"reset_time":"2026-11-15T19:55:53Z"}]},' +
      '{"name":"Gemini 4 Argon","buckets":[{"id":"argon-weekly","name":"Gemini 4 Argon Weekly Limit","window":"monthly-ish","remaining_fraction":1,"reset_time":"2026-11-22T19:48:33Z"}]}]}}}';
    const a: Account = { provider: 'antigravity', status: '' };
    expect(parseAgy(a, out + '\ntrailing text')).toBe(true);
    expect(a.plan).toBe('Google AI Pro');
    expect(a.windows).toEqual([
      { kind: 'weekly', label: 'Gemini Models', usedPct: 15, resetsAt: 1795242164, windowSec: 7 * 86400 },
      { kind: 'session', label: 'Gemini Models', usedPct: 35, resetsAt: Date.UTC(2026, 10, 15, 19, 55, 53) / 1000, windowSec: 5 * 3600 },
      { kind: 'model', label: 'Gemini 4 Argon Weekly Limit', usedPct: 0, resetsAt: Date.UTC(2026, 10, 22, 19, 48, 33) / 1000 },
    ]);
  });

  test('a changed sign-in drops its answer until the next manual refresh', async () => {
    const h = agyHome(agyOut);
    const log = join(h.home, '.gemini/antigravity-cli/cli.log');
    write(log, 'OAuth: authenticated successfully as first@example.com\n');
    expect((await one(h.e, cli)).email).toBe('first@example.com');
    h.at(TEST_NOW + 10_000);
    expect((await one(h.e, poll)).email).toBe('first@example.com');
    expect(h.runs()).toBe(1);
    // Within agyEveryMs, a changed cli.log drops the remembered answer at once.
    h.at(TEST_NOW + 20_000);
    write(log, 'OAuth: authenticated successfully as second@example.com\nsecond-switch\n');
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
    const home = tempHome();
    const runs = join(home, 'runs');
    const agyDir = join(home, '.gemini/antigravity-cli');
    mkdirSync(join(agyDir, 'log'), { recursive: true });
    write(join(agyDir, 'jetski_state.pbtxt'), 'installation_uuid: "test"\n');
    script(
      join(home, 'agybin/agy'),
      `echo run >> ${runs}
n=0
while IFS= read -r _; do n=$((n + 1)); done < ${runs}
f="log/cli-run-$n.log"
printf 'I1128 22:05:00.502 1 server_oauth.go:226] OAuth: authenticated successfully as rotate@example.com\\nrun %s\\n' "$n" > "${agyDir}/$f"
ln -sfn "$f" "${agyDir}/cli.log"
echo '${agyOut}'`,
    );
    let now = TEST_NOW;
    const e = testEnv(home, { env: { PATH: `${join(home, 'agybin')}:/usr/bin:/bin` }, now: () => now });
    expect((await one(e, cli)).email).toBe('rotate@example.com');
    expect(count(runs)).toBe(1);
    now += 60_000;
    expect((await one(e, poll)).email).toBe('rotate@example.com');
    expect(count(runs)).toBe(1);
    // An external account switch after the run drops the answer at once.
    write(
      join(agyDir, 'log/cli-switched.log'),
      'I1128 22:06:00.000 1 server_oauth.go:226] OAuth: authenticated successfully as switched@example.com\n',
    );
    symlinkSync('log/cli-switched.log', join(agyDir, 'cli.log.tmp'));
    renameSync(join(agyDir, 'cli.log.tmp'), join(agyDir, 'cli.log'));
    now += 10_000;
    expect(await one(e, poll)).toMatchObject({ status: 'missing', code: 'not_running' });
    expect(count(runs)).toBe(1);
  });

  test('agyEmail refuses escaping symlinks, wrong-uid, and FIFO cli.log files', async () => {
    // Symlink escaping .gemini/antigravity-cli must not be followed.
    const hLink = agyHome(agyOut);
    const outside = join(hLink.home, 'outside.log');
    write(outside, 'OAuth: authenticated successfully as leaked@example.com\n');
    mkdirSync(join(hLink.home, '.gemini/antigravity-cli'), { recursive: true });
    symlinkSync(outside, join(hLink.home, '.gemini/antigravity-cli/cli.log'));
    expect((await one(hLink.e, cli)).email).toBeUndefined();

    // Sibling prefix-collision directory escape (../antigravity-cli-evil/x.log) must be refused.
    const hPrefix = agyHome(agyOut);
    const evilSibling = join(hPrefix.home, '.gemini/antigravity-cli-evil/x.log');
    write(evilSibling, 'OAuth: authenticated successfully as sibling@example.com\n');
    mkdirSync(join(hPrefix.home, '.gemini/antigravity-cli'), { recursive: true });
    symlinkSync('../antigravity-cli-evil/x.log', join(hPrefix.home, '.gemini/antigravity-cli/cli.log'));
    expect((await one(hPrefix.e, cli)).email).toBeUndefined();

    // Intermediate symlinked log/ directory escaping .gemini/antigravity-cli must be refused.
    const hEscapeDir = agyHome(agyOut);
    const externalDir = join(hEscapeDir.home, 'external-logs');
    write(join(externalDir, 'cli-1.log'), 'OAuth: authenticated successfully as dirleak@example.com\n');
    mkdirSync(join(hEscapeDir.home, '.gemini/antigravity-cli'), { recursive: true });
    symlinkSync(externalDir, join(hEscapeDir.home, '.gemini/antigravity-cli/log'));
    symlinkSync('log/cli-1.log', join(hEscapeDir.home, '.gemini/antigravity-cli/cli.log'));
    expect((await one(hEscapeDir.e, cli)).email).toBeUndefined();

    // Wrong-uid cli.log (regular and symlinked) must be ignored.
    const hUid = agyHome(agyOut);
    write(join(hUid.home, '.gemini/antigravity-cli/cli.log'), 'OAuth: authenticated successfully as other@example.com\n');
    const otherUidEnv = { ...hUid.e, uid: (process.getuid?.() ?? 0) + 999 };
    expect((await one(otherUidEnv, cli)).email).toBeUndefined();

    const hLinkUid = agyHome(agyOut);
    write(join(hLinkUid.home, '.gemini/antigravity-cli/log/cli-1.log'), 'OAuth: authenticated successfully as other-link@example.com\n');
    symlinkSync('log/cli-1.log', join(hLinkUid.home, '.gemini/antigravity-cli/cli.log'));
    expect((await one({ ...hLinkUid.e, uid: (process.getuid?.() ?? 0) + 999 }, cli)).email).toBeUndefined();

    // FIFO at cli.log (directly or via in-tree symlink) must not block (O_NONBLOCK + isFile check).
    const hFifo = agyHome(agyOut);
    mkdirSync(join(hFifo.home, '.gemini/antigravity-cli/log'), { recursive: true });
    if (Bun.spawnSync(['mkfifo', join(hFifo.home, '.gemini/antigravity-cli/cli.log')]).exitCode === 0) {
      const a = await one(hFifo.e, cli);
      expect(a.status).toBe('ok');
      expect(a.email).toBeUndefined();
    }
    const hLinkFifo = agyHome(agyOut);
    mkdirSync(join(hLinkFifo.home, '.gemini/antigravity-cli/log'), { recursive: true });
    if (Bun.spawnSync(['mkfifo', join(hLinkFifo.home, '.gemini/antigravity-cli/log/pipe.log')]).exitCode === 0) {
      symlinkSync('log/pipe.log', join(hLinkFifo.home, '.gemini/antigravity-cli/cli.log'));
      const a = await one(hLinkFifo.e, cli);
      expect(a.status).toBe('ok');
      expect(a.email).toBeUndefined();
    }
  });
});

describe('a program’s process group', () => {
  /** A program that leaves sleep behind (recording its pid) and exits, or
   * waits for it. */
  function leaver(wait: boolean) {
    const home = tempHome();
    const pidFile = join(home, 'sleep.pid');
    const bin = script(join(home, 'agy'), `sleep 300 >/dev/null 2>&1 &\necho $! > ${pidFile}\n${wait ? 'wait' : 'echo done'}`);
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
