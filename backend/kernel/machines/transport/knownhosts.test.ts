// The hub's own known hosts (knownhosts.ts) and ssh configuration
// (hubssh.ts): OpenSSH's matching of plain, wildcard and hashed names, the
// one-time import of what the user's files have for the hub's machines and
// their jump hosts (as ssh -G resolves them), listing and removing an
// entry, and the config file every ssh of the hub reads.
import { describe, expect, test } from 'bun:test';
import { createHmac, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { extended } from '#shared/testdata/extended.ts';
import { tempDir } from '#shared/testdata/tempdir.ts';
import { deployCode } from './errors.ts';
import { findSSH, HubSSH, requireSSH, resolveTargets, sshConfigText } from './hubssh.ts';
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

describe.skipIf(process.platform === 'win32')("the hub's ssh configuration", () => {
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

  test('is written private in the control directory, its known hosts beside the settings; -F names it', () => {
    const state = tempDir('hubssh-');
    const control = join(tempDir('ctl-'), 's');
    mkdirSync(control, { mode: 0o700 });
    const h = new HubSSH(join(state, 'settings.json'), control, discard);
    expect(h.config).toBe(join(control, 'ssh_config'));
    expect(h.knownHosts).toBe(join(state, 'known_hosts'));
    expect(h.args()).toEqual(['-F', h.config]);
    if (process.platform !== 'win32') expect(statSync(h.config).mode & 0o777).toBe(0o600);
    expect(readFileSync(h.config, 'utf8')).toContain(`UserKnownHostsFile "${h.knownHosts}"`);
    // Without settings: ssh as the user's.
    const none = new HubSSH('', control, discard);
    expect([none.config, none.args()]).toEqual(['', []]);
  });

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
    // ssh -G [-p port] -- host, as the user's configuration resolves it.
    const ssh = join(dir, 'ssh');
    writeFileSync(
      ssh,
      `#!/bin/sh
shift
port=22
if [ "$1" = -p ]; then port=$2; shift 2; fi
shift
case "$1" in
gpu) printf 'hostname 10.0.0.5\\nport 22\\nproxyjump admin@jump.example:2222\\nuserknownhostsfile ${user}\\nglobalknownhostsfile none\\n';;
jump.example) printf 'hostname jump.example\\nport %s\\nproxyjump admin@aliased:2200\\nuserknownhostsfile ~/kh\\n' "$port";;
aliased) printf 'hostname 10.0.0.7\\nport 2200\\nhostkeyalias box\\n';;
*) exit 255;;
esac
`,
    );
    chmodSync(ssh, 0o700);
    const r = await resolveTargets(ssh, ['gpu', 'unknown'], '/home/u');
    // A HostKeyAlias is the name, without the port.
    expect(r.names.sort()).toEqual(['10.0.0.5', '[jump.example]:2222', 'box']);
    expect(r.files.sort()).toEqual(['/home/u/kh', user]);
    expect(await resolveTargets(undefined, ['gpu'], '/home/u')).toEqual({ names: [], files: [] });
    const hub = join(dir, 'known_hosts');
    expect(importKnownHosts(hub, r, '# hub').lines).toBe(2);
    expect(existsSync(hub)).toBe(true);
  });

  test('-F comes first in every ssh arg builder: a script, a stop, and the terminal sign-in', () => {
    const config = ['-F', '/state/ssh_config'];
    const o = { controlDir: '/c', target: 'u@gpu', config };
    expect(runArgs(o, 'true').slice(0, 3)).toEqual(['-T', ...config]);
    expect(stopArgs(o).slice(0, 2)).toEqual(config);
    expect(authCommand('/c', 'u@gpu', config).slice(0, 3)).toEqual(['ssh', ...config]);
  });

  extended('-F comes first in the prompted askpass ssh run', async () => {
    const config = ['-F', '/state/ssh_config'];
    const ssh = fakeSSH(tempDir('fakessh-'));
    ssh.server('none');
    const askpass = new Askpass({ dir: tempDir('askpass-'), ssh: ssh.ssh, hubSSH: { args: () => config, ready: async () => {} } });
    expect((await askpass.login({ target: 'u@gpu', ask: async () => null })).ok).toBe(true);
    expect(ssh.args().slice(0, 2)).toEqual(config);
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
