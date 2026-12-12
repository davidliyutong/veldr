// The hub's own known hosts (knownhosts.ts) and ssh configuration
// (hubssh.ts): OpenSSH's matching of plain, wildcard and hashed names, the
// one-time import of what the user's files have for the hub's machines and
// their jump hosts (as ssh -G resolves them), listing and removing an
// entry, and the config file every ssh of the hub reads.
import { describe, expect, test } from 'bun:test';
import { createHmac, randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { extended } from '#shared/testdata/extended.ts';
import { tempDir } from '#shared/testdata/tempdir.ts';
import { deployCode } from './errors.ts';
import {
  findSSH,
  hopArgs,
  HubSSH,
  requireSSH,
  resolveTargets,
  sshConfigNeedsRelative,
  sshConfigText,
  sshImportConfigText,
} from './hubssh.ts';
import { importKnownHosts, knownHosts, knownName, linesFor, patternsMatch, readKnownHosts, removeKnownHost } from './knownhosts.ts';
import { Askpass } from './askpass.ts';
import { authCommand, runArgs, stopArgs } from './ssh.ts';
import { fakeSSH, HOST_KEY_FINGERPRINT } from './testdata/fakessh.ts';

// A throwaway key (HOST_KEY_FINGERPRINT is what ssh-keygen -l said of it).
const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAICy+ptpqRdtV802acpc+GKEc8h9V3mNKyLJNgrQtg7tI';
const hashed = (name: string) => {
  const salt = randomBytes(20);
  return `|1|${salt.toString('base64')}|${createHmac('sha1', salt).update(name).digest('base64')}`;
};
const discard = () => {};

describe('known hosts', () => {
  test("match names as OpenSSH does: plain, wildcard, negated, hashed, with the port's form", () => {
    expect(knownName('gpu')).toBe('gpu');
    expect(knownName('gpu', 2222)).toBe('[gpu]:2222');
    expect(patternsMatch('gpu,10.0.0.5', 'GPU')).toBe(true);
    expect(patternsMatch('*.example,!bad.example', 'a.example')).toBe(true);
    expect(patternsMatch('*.example,!bad.example', 'bad.example')).toBe(false);
    // A pattern without the port's form is not for a name with one.
    expect(patternsMatch('*.example', '[a.example]:2222')).toBe(false);
    expect(patternsMatch('[a.example]:2222', '[a.example]:2222')).toBe(true);
    expect(patternsMatch('g?u', 'gpu')).toBe(true);
    const h = hashed('[jump]:2222');
    expect(patternsMatch(h, '[jump]:2222')).toBe(true);
    expect(patternsMatch(h, 'jump')).toBe(false);
    expect(patternsMatch('|1|nope', 'jump')).toBe(false);
  });

  test('lists entries by their key, hashed names unshown; one is removed by its id', () => {
    const file = join(tempDir('kh-'), 'known_hosts');
    const h = hashed('gpu');
    writeFileSync(
      file,
      [`# a comment`, `gpu,10.0.0.5 ${KEY} root@gpu`, `${h} ${KEY}`, `@revoked * ${KEY}`, 'garbage line', `x ssh-ed25519 !!!`, ''].join(
        '\n',
      ),
    );
    const list = knownHosts(readKnownHosts(file));
    expect(list.map((e) => [e.hosts, e.hashed, e.marker, e.keyType, e.fingerprint])).toEqual([
      [['gpu', '10.0.0.5'], false, undefined, 'ssh-ed25519', HOST_KEY_FINGERPRINT],
      [[], true, undefined, 'ssh-ed25519', HOST_KEY_FINGERPRINT],
      [['*'], false, 'revoked', 'ssh-ed25519', HOST_KEY_FINGERPRINT],
    ]);
    expect(removeKnownHost(file, list[1]!.id)).toBe(true);
    expect(removeKnownHost(file, list[1]!.id)).toBe(false);
    const left = readFileSync(file, 'utf8');
    expect(left).toContain('# a comment');
    expect(left).not.toContain(h);
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  test('take the lines the user has for the names, once, and nothing after', () => {
    const dir = tempDir('kh-');
    const user = join(dir, 'user_known_hosts');
    const hub = join(dir, 'known_hosts');
    writeFileSync(
      user,
      [
        `10.0.0.5 ${KEY}`,
        `${hashed('[jump.example]:2222')} ${KEY}`,
        `other.example ${KEY}`,
        `*.example ${KEY}`,
        `@revoked * ${KEY}`,
        `10.0.0.5 ${KEY}`,
      ].join('\n'),
    );
    expect(linesFor([readKnownHosts(user)], ['10.0.0.5', '[jump.example]:2222'])).toHaveLength(3);
    const r = importKnownHosts(hub, { names: ['10.0.0.5', '[jump.example]:2222'], files: [user, join(dir, 'none')] }, '# hub');
    expect(r).toEqual({ made: true, lines: 3 });
    const text = readFileSync(hub, 'utf8');
    expect(text.startsWith('# hub\n')).toBe(true);
    expect(text).not.toContain('other.example');
    if (process.platform !== 'win32') expect(statSync(hub).mode & 0o777).toBe(0o600);
    // Once: the user's file is not read again.
    writeFileSync(user, `new.example ${KEY}\n`);
    expect(importKnownHosts(hub, { names: ['new.example'], files: [user] }, '# hub')).toEqual({ made: false, lines: 0 });
    expect(readFileSync(hub, 'utf8')).toBe(text);
  });
});

describe("the hub's ssh configuration", () => {
  test('names the hub’s known hosts first, then the user’s and the system’s configuration', () => {
    const text = sshConfigText('/home/u/My Data/.app/known_hosts', 'linux', '/home/u/.ssh/config')!;
    expect(text.split('\n').filter((l) => !l.startsWith('#'))).toEqual([
      'Host *',
      '  UserKnownHostsFile "/home/u/My Data/.app/known_hosts"',
      '  GlobalKnownHostsFile none',
      '  StrictHostKeyChecking ask',
      'Include "/home/u/.ssh/config"',
      'Include /etc/ssh/ssh_config',
      '',
    ]);
    // ssh's tokens: a % is doubled; a path the file cannot hold is refused.
    expect(sshConfigText('/home/u/100%/known_hosts')).toContain('"/home/u/100%%/known_hosts"');
    expect(sshConfigText('/home/u/"q"/known_hosts')).toBeUndefined();
    expect(sshConfigText('C:\\Users\\A B\\.app\\known_hosts', 'win32')).toContain('"C:/Users/A B/.app/known_hosts"');
    expect(sshConfigText('C:\\x', 'win32')).toContain('Include __PROGRAMDATA__/ssh/ssh_config');
  });

  test('builds one-time import config with user/system includes and home-relative known_hosts fallback', () => {
    const text = sshImportConfigText('/tmp/Jane Doe', 'linux')!;
    expect(text.split('\n')).toEqual([
      'Include "/tmp/Jane Doe/.ssh/config"',
      'Include /etc/ssh/ssh_config',
      'Host *',
      '  UserKnownHostsFile "/tmp/Jane Doe/.ssh/known_hosts" "/tmp/Jane Doe/.ssh/known_hosts2"',
      '',
    ]);
    expect(sshImportConfigText('/tmp/100%', 'linux')).toContain('"/tmp/100%%/.ssh/known_hosts"');
    expect(sshImportConfigText('/tmp/"q"', 'linux')).toBeUndefined();
    expect(sshImportConfigText('C:\\Users\\A B', 'win32')).toContain('Include __PROGRAMDATA__/ssh/ssh_config');
    expect(sshImportConfigText('C:\\Users\\A B', 'win32')).toContain('"C:/Users/A B/.ssh/known_hosts"');
  });

  test('parses ProxyJump hops for ssh -G while preserving user@, ports, IPv6, and ssh:// URIs', () => {
    expect(hopArgs('jump.example')).toEqual(['--', 'jump.example']);
    expect(hopArgs('jump.example:2222')).toEqual(['-p', '2222', '--', 'jump.example']);
    expect(hopArgs('admin@jump.example')).toEqual(['-l', 'admin', '--', 'jump.example']);
    expect(hopArgs('admin@jump.example:2222')).toEqual(['-l', 'admin', '-p', '2222', '--', 'jump.example']);
    expect(hopArgs('ssh://admin@jump.example:2222')).toEqual(['-l', 'admin', '-p', '2222', '--', 'jump.example']);
    expect(hopArgs('[::1]')).toEqual(['--', '::1']);
    expect(hopArgs('admin@[::1]:2222')).toEqual(['-l', 'admin', '-p', '2222', '--', '::1']);
    for (const bad of ['', '[]', '-oProxyCommand=evil', '-bad@jump.example', 'bad host', 'u@h:abc', 'ssh://u@h/path']) {
      expect([bad, hopArgs(bad)]).toEqual([bad, undefined]);
    }
  });

  test('is written private in the control directory, its known hosts beside the settings; -F names it', () => {
    const state = tempDir('hubssh-');
    const control = join(tempDir('ctl-'), 's');
    mkdirSync(control, { mode: 0o700 });
    const h = new HubSSH(join(state, 'settings.json'), control, discard);
    expect(h.config).toBe(join(control, 'ssh_config'));
    expect(h.knownHosts).toBe(join(state, 'known_hosts'));
    expect(h.args()).toEqual(['-F', h.config]);
    expect(h.spawnConfig()).toEqual(
      process.platform === 'win32' ? { args: ['-F', 'ssh_config'], cwd: control } : { args: ['-F', h.config] },
    );
    if (process.platform !== 'win32') expect(statSync(h.config).mode & 0o777).toBe(0o600);
    expect(readFileSync(h.config, 'utf8')).toContain(`UserKnownHostsFile "${h.knownHosts.replaceAll('\\', '/')}"`);
    // Without settings: ssh as the user's.
    const none = new HubSSH('', control, discard);
    expect([none.config, none.args(), none.spawnConfig()]).toEqual(['', [], { args: [] }]);
  });

  test('uses relative -F ssh_config with cwd when the config path has spaces, backslashes or ProxyJump-unsafe characters', () => {
    expect(sshConfigNeedsRelative('/tmp/veldr-501/s/ssh_config')).toBe(false);
    expect(sshConfigNeedsRelative('C:/Users/Alice/.veldr/ssh_config')).toBe(false);
    expect(sshConfigNeedsRelative('C:\\Users\\Alice\\.veldr\\ssh_config')).toBe(true);
    expect(sshConfigNeedsRelative('C:\\Users\\Jane Doe\\.veldr\\ssh_config')).toBe(true);
    expect(sshConfigNeedsRelative('/Users/Jane Doe/.veldr/ssh_config')).toBe(true);
    expect(sshConfigNeedsRelative('C:/Users/100%/.veldr/ssh_config')).toBe(true);
    for (const unsafe of [
      '',
      '/tmp/a*b/ssh_config',
      '/tmp/a?b/ssh_config',
      '/tmp/[a]/ssh_config',
      '/tmp/{a,b}/ssh_config',
      '~/ssh_config',
      '/tmp/a#b/ssh_config',
      '/tmp/a=b/ssh_config',
      '/tmp/a$b/ssh_config',
      "/tmp/a'b/ssh_config",
    ]) {
      expect([unsafe, sshConfigNeedsRelative(unsafe)]).toEqual([unsafe, true]);
    }

    // State dir does not exist yet (first start on Windows without controlDir) and contains spaces.
    const root = tempDir('hubssh-space-');
    const stateDir = join(root, 'Jane Doe', '.veldr');
    const h = new HubSSH(join(stateDir, 'settings.json'), '', discard);
    expect(h.config).toBe(join(stateDir, 'ssh_config'));
    expect(existsSync(h.config)).toBe(true);
    const original = readFileSync(h.config, 'utf8');
    expect(h.spawnConfig()).toEqual({ args: ['-F', 'ssh_config'], cwd: stateDir });
    // Rewrites the config file if removed while the hub runs.
    rmSync(h.config);
    expect(h.spawnConfig()).toEqual({ args: ['-F', 'ssh_config'], cwd: stateDir });
    expect(readFileSync(h.config, 'utf8')).toBe(original);
    // Rewrites the config file in the non-privateDir branch when its content is modified.
    writeFileSync(h.config, 'Host *\n  ProxyCommand evil\n');
    expect(h.spawnConfig()).toEqual({ args: ['-F', 'ssh_config'], cwd: stateDir });
    expect(readFileSync(h.config, 'utf8')).toBe(original);
    if (process.platform !== 'win32') {
      const decoy = join(root, 'decoy');
      writeFileSync(decoy, original);
      rmSync(h.config);
      symlinkSync(decoy, h.config);
      expect(h.spawnConfig()).toEqual({ args: ['-F', 'ssh_config'], cwd: stateDir });
      expect(lstatSync(h.config).isFile()).toBe(true);
      expect(readFileSync(h.config, 'utf8')).toBe(original);
    }
  });

  test('-F comes first in every ssh arg builder: a script, a stop, and the terminal sign-in', () => {
    const config = ['-F', '/state/ssh_config'];
    const o = { controlDir: '/c', target: 'u@gpu', config };
    expect(runArgs(o, 'true').slice(0, 3)).toEqual(['-T', ...config]);
    expect(stopArgs(o).slice(0, 2)).toEqual(config);
    expect(authCommand('/c', 'u@gpu', config).slice(0, 3)).toEqual(['ssh', ...config]);
  });
});

describe.skipIf(process.platform === 'win32')("the hub's ssh configuration (POSIX)", () => {
  test('is checked before each ssh: written again when it changed or went, refused in a directory not the user’s alone', () => {
    const control = join(tempDir('ctl-'), 's');
    mkdirSync(control, { mode: 0o700 });
    const h = new HubSSH(join(tempDir('hubssh-'), 'settings.json'), control, discard);
    const text = readFileSync(h.config, 'utf8');
    writeFileSync(h.config, 'Host *\n  ProxyCommand evil\n');
    h.args();
    expect(readFileSync(h.config, 'utf8')).toBe(text);
    rmSync(control, { recursive: true });
    h.args();
    expect(readFileSync(h.config, 'utf8')).toBe(text);
    chmodSync(control, 0o755);
    expect(() => h.args()).toThrow('accessible by other users');
    chmodSync(control, 0o700);
  });

  extended("resolves the machines' targets and jump hosts as the user's ssh does, and imports their lines once", async () => {
    const dir = tempDir('resolve-');
    const user = join(dir, 'user_known_hosts');
    writeFileSync(user, [`10.0.0.5 ${KEY}`, `[jump.example]:2222 ${KEY}`, `other ${KEY}`].join('\n'));
    // ssh -G [-F cfg] [-J prior] [-l user] [-p port] -- host, as the user's configuration resolves it.
    const ssh = join(dir, 'ssh');
    writeFileSync(
      ssh,
      `#!/bin/sh
shift
port=22
login=
cfg=
while [ "$#" -gt 0 ]; do
  case "$1" in
  -p) port=$2; shift 2;;
  -l) login=$2; shift 2;;
  -F) cfg=$2; shift 2;;
  -J) shift 2;;
  --) shift; break;;
  *) break;;
  esac
done
case "$1" in
gpu) printf 'hostname 10.0.0.5\\nport 22\\nproxyjump admin@jump.example:2222\\nuserknownhostsfile ${user}\\nglobalknownhostsfile none\\n';;
jump.example)
  if [ "$login" = admin ]; then
    printf 'hostname jump.example\\nport %s\\nproxyjump ops@aliased:2200\\nuserknownhostsfile ~/kh\\n' "$port"
  else
    printf 'hostname wrong-user\\nport %s\\n' "$port"
  fi;;
aliased)
  if [ "$login" = ops ]; then
    printf 'hostname 10.0.0.7\\nport 2200\\nhostkeyalias box\\n'
  else
    printf 'hostname wrong-ops\\nport 2200\\n'
  fi;;
*) exit 255;;
esac
`,
    );
    chmodSync(ssh, 0o700);
    const r = await resolveTargets(ssh, ['gpu', 'unknown'], '/home/u', { args: ['-F', '/tmp/test_cfg'] });
    // A HostKeyAlias is the name, without the port; hop usernames are preserved via -l.
    expect(r.names.sort()).toEqual(['10.0.0.5', '[jump.example]:2222', 'box']);
    expect(r.files.sort()).toEqual(['/home/u/kh', user]);
    expect(await resolveTargets(undefined, ['gpu'], '/home/u')).toEqual({ names: [], files: [] });
    const hub = join(dir, 'known_hosts');
    expect(importKnownHosts(hub, r, '# hub').lines).toBe(2);
    expect(existsSync(hub)).toBe(true);
  });

  extended('real ssh -G resolves isolated -F config with Match user on ProxyJump, CanonicalizeHostname, and multi-hop -J', async () => {
    const ssh = findSSH();
    if (!ssh) return;
    const home = join(tempDir('sshg-home-'), 'Jane Doe');
    const sshDir = join(home, '.ssh');
    mkdirSync(sshDir, { recursive: true, mode: 0o700 });
    const userCfg = join(sshDir, 'config');
    writeFileSync(
      userCfg,
      [
        'CanonicalizeHostname yes',
        'CanonicalDomains localhost',
        '',
        'Host target-alias',
        '  HostName 10.20.30.40',
        '  Port 2222',
        '  ProxyJump hopuser@jump-alias:2200',
        '',
        'Match host jump-alias user hopuser',
        '  HostName 10.9.9.9',
        '  HostKeyAlias matched-jump',
        '',
        'Host canon-box',
        '  User alice',
        '',
        'Match canonical host canon-box.localhost',
        '  Port 2244',
        '',
        'Host hop1',
        '  Port 2201',
        '',
        'Host hop2',
        '  Port 2202',
        '',
        'Host multi-target',
        '  ProxyJump hop1,hop2',
        '  Port 2203',
        '',
      ].join('\n'),
      { mode: 0o600 },
    );

    const importCfg = join(home, 'import_cfg');
    writeFileSync(importCfg, sshImportConfigText(home)!, { mode: 0o600 });
    const cfg = { args: ['-F', 'import_cfg'], cwd: home };

    // 1. ProxyJump hop preserves hopuser@ so `Match host jump-alias user hopuser` fires.
    const rJump = await resolveTargets(ssh, ['target-alias'], home, cfg);
    expect(rJump.names.sort()).toEqual(['[10.20.30.40]:2222', 'matched-jump']);
    expect(rJump.files).toContain(join(sshDir, 'known_hosts'));

    // 2. CanonicalizeHostname yes + Match canonical resolves canonical hostname and port.
    const rCanon = await resolveTargets(ssh, ['canon-box'], home, cfg);
    expect(rCanon.names).toEqual(['[canon-box.localhost]:2244']);

    // 3. Multi-hop ProxyJump hop1,hop2: hop1 canonicalizes (no -J), hop2 gets -J hop1
    // (suppressing CanonicalizeHostname yes, matching real OpenSSH).
    const rMulti = await resolveTargets(ssh, ['multi-target'], home, cfg);
    expect(rMulti.names.sort()).toEqual(['[hop1.localhost]:2201', '[hop2]:2202', '[multi-target]:2203']);
  });

  extended('HubSSH.start imports from isolated HOME ssh config and known_hosts without reading host ~/.ssh', async () => {
    const ssh = findSSH();
    if (!ssh) return;
    const prevHome = process.env.HOME;
    const home = join(tempDir('hubssh-iso-'), 'Isolated User');
    const sshDir = join(home, '.ssh');
    const stateDir = join(home, '.state');
    const ctlDir = join(tempDir('hubssh-ctl-'), 's');
    mkdirSync(sshDir, { recursive: true, mode: 0o700 });
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    mkdirSync(ctlDir, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(sshDir, 'config'),
      [
        'Host my-target',
        '  HostName 10.50.60.70',
        '  Port 2299',
        '  ProxyJump jumpu@my-jump:2288',
        '',
        'Match host my-jump user jumpu',
        '  HostName 10.50.60.1',
        '',
      ].join('\n'),
      { mode: 0o600 },
    );
    writeFileSync(
      join(sshDir, 'known_hosts'),
      [`[10.50.60.70]:2299 ${KEY}`, `${hashed('[10.50.60.1]:2288')} ${KEY}`, `unrelated.example ${KEY}`, ''].join('\n'),
      { mode: 0o600 },
    );
    process.env.HOME = home;
    try {
      const h = new HubSSH(join(stateDir, 'settings.json'), ctlDir, discard);
      h.start(() => ['my-target']);
      await h.ready();
      const imported = readFileSync(h.knownHosts, 'utf8');
      expect(imported).toContain('[10.50.60.70]:2299');
      expect(knownHosts(imported)).toHaveLength(2);
      expect(imported).not.toContain('unrelated.example');
      expect(readdirSync(ctlDir)).toEqual(['ssh_config']);
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
    }
  });

  extended('Askpass ownHost passes hubSSH -F config so isolated HOME aliases are accepted', async () => {
    const ssh = findSSH();
    if (!ssh) return;
    const prevHome = process.env.HOME;
    const home = join(tempDir('ap-ownhost-'), 'Jane Doe');
    const sshDir = join(home, '.ssh');
    const stateDir = join(home, '.state');
    mkdirSync(sshDir, { recursive: true, mode: 0o700 });
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(sshDir, 'config'), ['Host custom-alias', '  HostName resolved-box.internal', '  Port 2233', ''].join('\n'), {
      mode: 0o600,
    });
    // Wrapper ssh script: delegates `-G` to real ssh (so -F and cwd are verified by OpenSSH),
    // and on a login run prompts for the resolved host key name via SSH_ASKPASS.
    const binDir = tempDir('ap-ownhost-bin-');
    const sshBin = join(binDir, 'ssh');
    writeFileSync(
      sshBin,
      `#!/bin/sh
if [ "$1" = -G ]; then exec ${JSON.stringify(ssh)} "$@"; fi
a=$(SSH_ASKPASS_PROMPT=confirm "$SSH_ASKPASS" "The authenticity of host '[resolved-box.internal]:2233 ([10.0.0.8]:2233)' can't be established.
ED25519 key fingerprint is ${HOST_KEY_FINGERPRINT}.
Are you sure you want to continue connecting (yes/no/[fingerprint])? ") || { echo "Host key verification failed." >&2; exit 255; }
[ "$a" = yes ] || { echo "Host key verification failed." >&2; exit 255; }
exit 0
`,
      { mode: 0o700 },
    );
    chmodSync(sshBin, 0o700);
    process.env.HOME = home;
    try {
      const hubSSH = new HubSSH(join(stateDir, 'settings.json'), '', discard);
      const askpass = new Askpass({ dir: tempDir('ap-ctl-'), ssh: sshBin, hubSSH });
      const seen: string[] = [];
      const r = await askpass.login({
        target: 'u@custom-alias',
        hostKeys: true,
        ask: async (p) => {
          if (p.hostKey) seen.push(p.hostKey.host);
          return p.kind === 'hostkey' ? 'yes' : null;
        },
      });
      expect(r).toEqual({ ok: true });
      expect(seen).toEqual(['[resolved-box.internal]:2233 ([10.0.0.8]:2233)']);
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
    }
  });

  extended('-F comes first in the prompted askpass ssh run', async () => {
    const config = ['-F', '/state/ssh_config'];
    const ssh = fakeSSH(tempDir('fakessh-'));
    ssh.server('none');
    const askpass = new Askpass({ dir: tempDir('askpass-'), ssh: ssh.ssh, hubSSH: { args: () => config, ready: async () => {} } });
    expect((await askpass.login({ target: 'u@gpu', ask: async () => null })).ok).toBe(true);
    expect(ssh.args().slice(0, 2)).toEqual(config);
  });

  test('Askpass uses hubSSH.spawnConfig() relative -F and cwd when config path has spaces', async () => {
    const stateDir = join(tempDir('hubssh-ap-'), 'Jane Doe', '.veldr');
    const hubSSH = new HubSSH(join(stateDir, 'settings.json'), '', discard);
    const binDir = tempDir('ssh-ap-bin-');
    const sshBin = join(binDir, 'ssh');
    writeFileSync(
      sshBin,
      `#!/bin/sh
d=$(dirname "$0")
pwd -P > "$d/cwd"
printf '%s\\n' "$@" > "$d/args"
exit 0
`,
      { mode: 0o700 },
    );
    chmodSync(sshBin, 0o700);
    const askpass = new Askpass({ dir: tempDir('ap-'), ssh: sshBin, hubSSH });
    const r = await askpass.login({ target: 'u@gpu', ask: async () => null });
    expect(r.ok).toBe(true);
    expect(readFileSync(join(binDir, 'args'), 'utf8').split('\n').slice(0, 2)).toEqual(['-F', 'ssh_config']);
    expect(readFileSync(join(binDir, 'cwd'), 'utf8').trim()).toBe(realpathSync(stateDir));
  });

  test('finds ssh on PATH, or says there is none', () => {
    const dir = tempDir('path-');
    expect(findSSH({ PATH: dir })).toBeUndefined();
    writeFileSync(join(dir, 'ssh'), '#!/bin/sh\n');
    expect(findSSH({ PATH: dir })).toBeUndefined();
    chmodSync(join(dir, 'ssh'), 0o700);
    expect(findSSH({ PATH: `/nonexistent:${dir}` })).toBe(join(dir, 'ssh'));
    // A dial without it fails by its code.
    let err: unknown;
    try {
      requireSSH({ PATH: '/nonexistent' });
    } catch (e) {
      err = e;
    }
    expect(deployCode(err)).toBe('ssh_missing');
    expect(() => requireSSH({ PATH: dir })).not.toThrow();
  });
});
