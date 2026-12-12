// Kept port-forwards lifecycle & Desktop SSH askpass / saved login secrets:
//   1. Kept remote forwards (`remote-forwards.json`) across BOTH a real
//      hublink disconnect/reconnect (`remoteHub.stopHub(false)` + `again()`)
//      AND a full Electron Desktop app restart (`keepHome: true`), verifying
//      exact local-port restoration, live HTTP proxying, and non-persistence
//      of `auto` forwards.
//   2. Real "same target changed host" host-key swap on the Desktop built-in
//      Hub (`sameHost: true`) against real Docker `sshd` containers: verifies
//      `Info.host_keys` fingerprint capture, kept-forward restore on the same
//      host key, and refusal (`unrestored` with `error: 'machine_changed'`)
//      when a different container with a rotated host key answers on the same
//      SSH target and port.
//   3. Desktop built-in Hub `ssh-askpass` self-invocation & saved SSH login
//      secrets UI flow against a password-enabled Docker `sshd` container:
//      unlocks Variable Vault, trusts unknown host key and answers password
//      prompt with "Remember password" in `SshPrompt`, verifies saved secret
//      in Machine Settings, verifies automatic re-authentication via saved
//      secret after `sshd` + ControlMaster reset, and forgets the secret via
//      Machine Settings confirmation.
//
// Extended: EXTENDED_TESTS=1 E2E_REQUIRE_DOCKER=1 make e2e E2E_ARGS='tests/forwards-lifecycle.spec.ts'

import { execFile, execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createServer as createTcpServer, type AddressInfo } from 'node:net';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { Page } from '@playwright/test';
import { Desktop, desktopUnavailable } from '../harness/desktop';
import { expect, test } from '../harness/fixtures';
import { Instance } from '../harness/instance';
import { paths } from '../harness/paths';
import { IMAGE, sshUnavailable } from '../harness/sshd';
import { showPanel } from '../harness/ui';
import { waitFor } from '../harness/wait';

const extended = process.env.EXTENDED_TESTS === '1';
const runExec = promisify(execFile);
const LABEL = `${paths.slug}.e2e`;
const PID_LABEL = `${paths.slug}.e2e.pid`;

function sshTool(name: string): string {
  const found = ['/usr/bin', '/usr/local/bin', '/opt/homebrew/bin'].map((d) => join(d, name)).find((p) => existsSync(p));
  if (!found) throw new Error(`missing OpenSSH tool: ${name}`);
  return found;
}

function dockerArch(): string {
  const out = execFileSync('docker', ['info', '--format', '{{.Architecture}}'], { encoding: 'utf8', timeout: 20_000 }).trim();
  const arch = { x86_64: 'amd64', amd64: 'amd64', aarch64: 'arm64', arm64: 'arm64' }[out];
  if (!arch) throw new Error(`unsupported Docker architecture: ${out}`);
  return arch;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createTcpServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = (srv.address() as AddressInfo).port;
      srv.close(() => resolve(port));
    });
  });
}

async function docker(...args: string[]): Promise<string> {
  const { stdout } = await runExec('docker', args, { timeout: 60_000, maxBuffer: 16 << 20 });
  return stdout;
}

function fingerprintOfPub(hostKeyLine: string): string {
  const b64 = hostKeyLine.trim().split(/\s+/)[1];
  if (!b64) throw new Error(`malformed host key line: ${hostKeyLine}`);
  return `SHA256:${createHash('sha256').update(Buffer.from(b64, 'base64')).digest('base64').replace(/=+$/, '')}`;
}

interface ThrowawaySshd {
  readonly container: string;
  readonly port: number;
  readonly hostKey: string;
  readonly fingerprint: string;
  execRoot(cmd: string): Promise<string>;
  remove(): Promise<void>;
}

/** Launches a throwaway container from the E2E sshd image (`IMAGE`),
 * optionally bound to a caller-chosen loopback port (for same-port host swaps)
 * and optionally configured for password-only authentication. */
async function startThrowawaySshd(opts: {
  authorizedKey: string;
  fixedPort?: number;
  password?: string;
  installHttp?: boolean;
}): Promise<ThrowawaySshd> {
  const id = randomBytes(4).toString('hex');
  const container = `${paths.slug}-e2e-fl-${id}`;
  let port = opts.fixedPort ?? 0;

  for (let attempt = 0; ; attempt++) {
    if (!opts.fixedPort) port = await freePort();
    try {
      await docker(
        'run',
        '-d',
        '--init',
        '--name',
        container,
        '--hostname',
        `sshd-fl-${id}`,
        '--label',
        `${LABEL}=1`,
        '--label',
        `${PID_LABEL}=${process.pid}`,
        '-p',
        `127.0.0.1:${port}:22`,
        '-e',
        `E2E_AUTHORIZED_KEY=${opts.authorizedKey}`,
        IMAGE,
      );
      break;
    } catch (e) {
      await docker('rm', '-f', '-v', container).catch(() => '');
      if (opts.fixedPort || attempt >= 2 || !/port is already allocated|address already in use/i.test(String(e))) throw e;
    }
  }

  let removed = false;
  const remove = async () => {
    if (removed) return;
    removed = true;
    await docker('rm', '-f', '-v', container).catch(() => '');
  };
  const execRoot = (cmd: string) => docker('exec', container, 'sh', '-c', cmd);

  try {
    if (opts.installHttp) {
      await docker('cp', paths.linuxHttp(dockerArch()), `${container}:/usr/local/bin/e2e-http`);
    }
    await waitFor(async () => (await execRoot('test -f /run/e2e-ready && echo ok')).trim() === 'ok', {
      what: `sshd ready in ${container}`,
      timeout: 20_000,
    });
    if (opts.password) {
      // Enable password-only auth for user `e2e` and reload sshd cleanly.
      const pass = opts.password.replace(/'/g, `'\\''`);
      await execRoot(
        [
          `printf 'e2e:%s\\n' '${pass}' | chpasswd`,
          `sed -i 's/PasswordAuthentication no/PasswordAuthentication yes/' /etc/ssh/sshd_config`,
          `sed -i 's/PubkeyAuthentication yes/PubkeyAuthentication no/' /etc/ssh/sshd_config`,
          `kill $(cat /run/sshd.pid 2>/dev/null || pidof sshd) 2>/dev/null || true`,
          `for i in 1 2 3 4 5 6 7 8 9 10; do pidof sshd >/dev/null 2>&1 || break; sleep 0.1; done`,
          `/usr/sbin/sshd -E /var/log/sshd.log`,
        ].join(' && '),
      );
    }
    const hostKey = (await execRoot('cat /etc/ssh/ssh_host_ed25519_key.pub')).trim().split(/\s+/).slice(0, 2).join(' ');
    const fingerprint = fingerprintOfPub(hostKey);
    return { container, port, hostKey, fingerprint, execRoot, remove };
  } catch (e) {
    await remove();
    throw e;
  }
}

async function fetchOkJson<T>(url: string): Promise<T> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`GET ${url}: ${res.status}`);
  return (await res.json()) as T;
}

async function fetchRefused(url: string): Promise<boolean> {
  try {
    await fetch(url, { signal: AbortSignal.timeout(2_000) });
    return false;
  } catch {
    return true;
  }
}

(extended ? test : test.skip)(
  'kept remote forwards survive real hublink reconnect AND full Electron app restart (keepHome: true)',
  async ({}, info) => {
    test.setTimeout(240_000);
    const why = desktopUnavailable();
    info.skip(!!why, why);

    // Local HTTP backend service reached through the remote Hub's local machine.
    let hits = 0;
    const backend = createServer((req, res) => {
      hits++;
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: true, path: req.url, hits }));
    });
    await new Promise<void>((resolve) => backend.listen(0, '127.0.0.1', resolve));
    const backendPort = (backend.address() as AddressInfo).port;
    const manualLocalPort = await freePort();

    // Separate backend for an `auto` forward to verify auto forwards are NOT persisted.
    const autoBackend = createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ kind: 'auto' }));
    });
    await new Promise<void>((resolve) => autoBackend.listen(0, '127.0.0.1', resolve));
    const autoBackendPort = (autoBackend.address() as AddressInfo).port;

    const remoteHub = await Instance.start({ settings: { 'plugins.browser.enabled': true } });
    let remoteHubAgain: Instance | undefined;
    let desktop = await Desktop.launch({ settings: { 'plugins.browser.enabled': true } });
    let target = '';

    try {
      const paired = await desktop.connectRemote(remoteHub, { name: 'Forwards Hub' });
      target = paired.target;
      const hubId = paired.hubId;
      const remoteWin = paired.win;

      type ForwardsShell = {
        set(args: {
          m: string;
          port: number;
          local?: number;
          label?: string;
          mode?: 'manual' | 'auto';
        }): Promise<
          { ok: true; forward: { m: string; port: number; local: number; mode: string; label?: string } } | { ok: false; error: string }
        >;
        open(args: {
          m: string;
          port: number;
        }): Promise<{ ok: true; forward: { m: string; port: number; local: number; mode: string } } | { ok: false; error: string }>;
        list(): Promise<{
          ok: boolean;
          available: boolean;
          forwards: Array<{ m: string; port: number; local: number; mode: string; label?: string }>;
          unrestored?: Array<{ m: string; port: number; local: number; error: string }>;
        }>;
      };

      // 1. Create a kept manual forward on an explicit local port AND an auto forward.
      const manualRes = await remoteWin.evaluate(
        ([port, local]) =>
          (window as unknown as { desktopShell: { forwards: ForwardsShell } }).desktopShell.forwards.set({
            m: 'local',
            port,
            local,
            label: 'kept-api',
            mode: 'manual',
          }),
        [backendPort, manualLocalPort] as const,
      );
      expect(manualRes.ok, JSON.stringify(manualRes)).toBe(true);
      if (!manualRes.ok) throw new Error(manualRes.error);
      expect(manualRes.forward).toMatchObject({ m: 'local', port: backendPort, local: manualLocalPort, mode: 'manual', label: 'kept-api' });

      const autoRes = await remoteWin.evaluate(
        (port) => (window as unknown as { desktopShell: { forwards: ForwardsShell } }).desktopShell.forwards.open({ m: 'local', port }),
        autoBackendPort,
      );
      expect(autoRes.ok, JSON.stringify(autoRes)).toBe(true);

      // Verify `remote-forwards.json` persists ONLY the manual forward.
      const userDataDir = await desktop.app.evaluate(({ app }) => app.getPath('userData'));
      const savedFile = join(userDataDir, 'remote-forwards.json');
      await waitFor(() => existsSync(savedFile), { what: 'remote-forwards.json written', timeout: 10_000 });
      const savedDoc = JSON.parse(readFileSync(savedFile, 'utf8')) as {
        forwards: Array<{ hubId: string; m: string; port: number; local: number; label?: string }>;
      };
      expect(savedDoc.forwards).toHaveLength(1);
      expect(savedDoc.forwards[0]).toMatchObject({ hubId, m: 'local', port: backendPort, local: manualLocalPort, label: 'kept-api' });

      // Live HTTP traffic flows before disconnect.
      const before = await fetchOkJson<{ ok: boolean; path: string }>(`http://127.0.0.1:${manualLocalPort}/before`);
      expect(before).toMatchObject({ ok: true, path: '/before' });

      // 2. Real hublink disconnect & reconnect: stop remote Hub process (keep home),
      //    verify forwarded traffic fails cleanly while disconnected, restart remote Hub
      //    in the same home, reconnect hublink, and verify forward resumes on same port!
      await remoteHub.stopHub(false);

      await waitFor(() => fetchRefused(`http://127.0.0.1:${manualLocalPort}/during-outage`), {
        what: 'forwarded port to reject connections during hublink outage',
        timeout: 15_000,
      });

      remoteHubAgain = await remoteHub.again();
      // Trigger immediate reconnect rather than waiting for exponential backoff.
      await waitFor(
        async () => {
          const ok = await remoteWin.evaluate(
            (id) =>
              (window as unknown as { desktopShell: { hubs: { reconnect(hubId: string): Promise<boolean> } } }).desktopShell.hubs.reconnect(
                id,
              ),
            hubId,
          );
          return ok;
        },
        { what: 'desktop hublink reconnect to restarted remote Hub', timeout: 30_000 },
      );

      await waitFor(
        async () => {
          try {
            const res = await fetchOkJson<{ ok: boolean; path: string }>(`http://127.0.0.1:${manualLocalPort}/after-reconnect`);
            return res.ok && res.path === '/after-reconnect';
          } catch {
            return false;
          }
        },
        { what: 'kept forward to resume proxying after hublink reconnect', timeout: 20_000 },
      );

      // 3. Full Electron app restart with `keepHome: true`:
      //    close Electron completely (all loopback listeners end), relaunch against the
      //    same TestHome, switch to the paired remote Hub, and verify the kept manual
      //    forward automatically restores on the EXACT same local port and proxies HTTP!
      const sharedHome = desktop.home;
      await desktop.close({ keepHome: true });

      expect(await fetchRefused(`http://127.0.0.1:${manualLocalPort}/while-app-stopped`)).toBe(true);

      desktop = await Desktop.launch({ home: sharedHome });
      // Wait for `RemoteHubManager.start()` to load `hubs.json` before switching windows.
      await waitFor(
        async () => {
          const snap = await desktop.win.evaluate(() =>
            (
              window as unknown as { desktopShell: { hubs: { list(): Promise<{ hubs: Array<{ id: string }> }> } } }
            ).desktopShell.hubs.list(),
          );
          return snap.hubs.some((h) => h.id === hubId);
        },
        { what: 'restarted Electron app to load paired remote Hub from hubs.json', timeout: 20_000 },
      );

      const restartedWin: Page = await desktop.switchHub(hubId);
      await expect(restartedWin.locator('.statusbar .conn.on')).toBeVisible({ timeout: 30_000 });

      const restoredList = await waitFor(
        async () => {
          const r = await restartedWin.evaluate(() =>
            (window as unknown as { desktopShell: { forwards: ForwardsShell } }).desktopShell.forwards.list(),
          );
          return r.forwards.some((f) => f.m === 'local' && f.port === backendPort && f.local === manualLocalPort) ? r : undefined;
        },
        { what: 'kept manual forward restored on exact local port after Electron restart', timeout: 25_000 },
      );
      expect(restoredList.forwards).toEqual([
        expect.objectContaining({ m: 'local', port: backendPort, local: manualLocalPort, mode: 'manual', label: 'kept-api' }),
      ]);
      // Confirm the earlier `auto` forward was NOT restored across restart.
      expect(restoredList.forwards.some((f) => f.port === autoBackendPort)).toBe(false);

      // Live HTTP traffic proxies through the restored forward!
      const afterRestart = await fetchOkJson<{ ok: boolean; path: string }>(`http://127.0.0.1:${manualLocalPort}/after-restart`);
      expect(afterRestart).toMatchObject({ ok: true, path: '/after-restart' });
    } finally {
      if (target) desktop.unregisterRemoteTarget(target);
      await desktop.close().catch(() => {});
      await remoteHubAgain?.stop().catch(() => {});
      await remoteHub.stop().catch(() => {});
      await new Promise<void>((resolve) => backend.close(() => resolve()));
      await new Promise<void>((resolve) => autoBackend.close(() => resolve()));
    }
  },
);

(extended ? test : test.skip)(
  'real "same target changed host" host-key swap detects Info.host_keys mismatch and refuses to restore kept forward',
  async ({ desktop }, info) => {
    test.setTimeout(240_000);
    const whySsh = sshUnavailable();
    info.skip(!!whySsh, whySsh);
    await desktop.localReady();

    // Generate throwaway key pair inside the isolated desktop home.
    const sshDir = join(desktop.home.dir, '.ssh');
    mkdirSync(sshDir, { recursive: true, mode: 0o700 });
    const keyPath = join(sshDir, 'id_ed25519_swap');
    execFileSync(sshTool('ssh-keygen'), ['-q', '-t', 'ed25519', '-N', '', '-C', 'e2e-swap', '-f', keyPath]);
    const pubKey = readFileSync(`${keyPath}.pub`, 'utf8').trim();

    const alias = 'e2e-swap-sshd';
    const host1 = await startThrowawaySshd({ authorizedKey: pubKey, installHttp: true });
    let host2: ThrowawaySshd | undefined;

    try {
      const hubDataDir = join(desktop.home.dir, `.${paths.slug}-${desktop.home.name}`);
      const hubKnownHosts = join(hubDataDir, 'known_hosts');
      await waitFor(() => existsSync(hubKnownHosts), { what: "desktop hub's known_hosts file", timeout: 20_000 });
      appendFileSync(hubKnownHosts, `${alias} ${host1.hostKey}\n`);

      writeFileSync(
        join(sshDir, 'config'),
        [
          `Host ${alias}`,
          `  HostName 127.0.0.1`,
          `  Port ${host1.port}`,
          `  User e2e`,
          `  HostKeyAlias ${alias}`,
          `  IdentityFile ${keyPath}`,
          `  IdentitiesOnly yes`,
          `  IdentityAgent none`,
          `  StrictHostKeyChecking yes`,
          `  UpdateHostKeys no`,
          `  PasswordAuthentication no`,
          `  KbdInteractiveAuthentication no`,
          `  LogLevel ERROR`,
          '',
        ].join('\n'),
        { mode: 0o600 },
      );

      // 1. Add host1 as an SSH machine on the Desktop built-in Hub (`sameHost: true`).
      const added = await desktop.api<{ id: string }>('POST', '/api/machines', { target: alias, label: 'swap-box' });
      const sshId = added.id;

      type MachineResp = { id: string; status: string; info?: { host_keys?: string[] } };
      const ready1 = await waitFor(
        async () => {
          const list = await desktop.api<MachineResp[]>('GET', '/api/machines');
          const m = list.find((x) => x.id === sshId);
          return m?.status === 'ready' ? m : undefined;
        },
        { what: 'host1 SSH machine ready', timeout: 60_000 },
      );
      // Verify the Linux node inside host1 reported its real SSH host key fingerprint!
      expect(ready1.info?.host_keys).toEqual(expect.arrayContaining([host1.fingerprint]));

      // Start loopback HTTP server inside host1 on 127.0.0.1:3000 (`e2e-http`).
      await host1.execRoot(`printf 'HOST1-PAYLOAD' > /home/e2e/index.html && chown e2e:e2e /home/e2e/index.html`);
      await host1.execRoot(`su - e2e -c 'nohup /usr/local/bin/e2e-http >/tmp/http.log 2>&1 </dev/null &'`);
      await waitFor(async () => (await host1.execRoot('cat /tmp/http.log 2>/dev/null || true')).includes('ready'), {
        what: 'e2e-http running in host1',
        timeout: 15_000,
      });

      // 2. Create a manual (kept) forward on the built-in Hub (persisted to SQLite with host1's Info.host_keys).
      const localPort = await freePort();
      const created = await desktop.api<{ m: string; port: number; local: number; mode: string }>(
        'PUT',
        `/api/m/${encodeURIComponent(sshId)}/p/browser/forwards/3000`,
        { local: localPort, label: 'host-pinned', mode: 'manual' },
      );
      expect(created).toMatchObject({ m: sshId, port: 3000, local: localPort, mode: 'manual' });
      expect(await (await fetch(`http://127.0.0.1:${localPort}/`)).text()).toBe('HOST1-PAYLOAD');

      // 3. Sanity-check positive restore on the SAME host key (browser feature off -> on triggers SavedForwards restore).
      await desktop.api('PUT', '/api/settings', { key: 'plugins.browser.enabled', value: false });
      await waitFor(() => fetchRefused(`http://127.0.0.1:${localPort}/`), {
        what: 'forward closed when browser plugin disabled',
        timeout: 10_000,
      });
      await desktop.api('PUT', '/api/settings', { key: 'plugins.browser.enabled', value: true });
      await waitFor(
        async () => {
          const r = await desktop.api<{ forwards: Array<{ m: string; port: number; local: number }> }>('GET', '/api/p/browser/forwards');
          return r.forwards.some((f) => f.m === sshId && f.port === 3000 && f.local === localPort);
        },
        { what: 'kept forward restored with unchanged host key', timeout: 15_000 },
      );
      expect(await (await fetch(`http://127.0.0.1:${localPort}/`)).text()).toBe('HOST1-PAYLOAD');

      // 4. Simulate "same target changed host":
      //    Turn browser plugin off (keeps SQLite forward record pinned to host1.fingerprint),
      //    remove host1, launch a BRAND-NEW container host2 on the EXACT SAME port with a fresh
      //    ed25519 host key, update hub known_hosts so SSH connects to host2, wait for host2's
      //    node to report its new Info.host_keys, then re-enable browser plugin to trigger restore!
      await desktop.api('PUT', '/api/settings', { key: 'plugins.browser.enabled', value: false });
      await waitFor(() => fetchRefused(`http://127.0.0.1:${localPort}/`), {
        what: 'forward closed before host swap',
        timeout: 10_000,
      });

      const sharedPort = host1.port;
      await host1.remove();
      host2 = await startThrowawaySshd({ authorizedKey: pubKey, fixedPort: sharedPort, installHttp: true });
      expect(host2.fingerprint).not.toBe(host1.fingerprint);

      // Replace host1's entry in hub known_hosts with host2's key (as if another host now
      // answers at this target with an accepted key).
      const oldKnown = readFileSync(hubKnownHosts, 'utf8')
        .split('\n')
        .filter((line) => !line.startsWith(`${alias} `))
        .join('\n');
      writeFileSync(hubKnownHosts, `${oldKnown.trimEnd()}\n${alias} ${host2.hostKey}\n`, { mode: 0o600 });

      // Wait for the machine to observe host1 gone / reconnect to host2 and report host2's new host_keys!
      await desktop.api('POST', '/api/machines/resume').catch(() => {});
      const ready2 = await waitFor(
        async () => {
          const list = await desktop.api<MachineResp[]>('GET', '/api/machines');
          const m = list.find((x) => x.id === sshId);
          if (m?.status !== 'ready') return undefined;
          const keys = m.info?.host_keys ?? [];
          return keys.includes(host2!.fingerprint) && !keys.includes(host1.fingerprint) ? m : undefined;
        },
        { what: 'host2 SSH machine ready with rotated Info.host_keys', timeout: 60_000 },
      );
      expect(ready2.info?.host_keys).toContain(host2.fingerprint);
      expect(ready2.info?.host_keys).not.toContain(host1.fingerprint);

      // Re-enable browser plugin -> `Forwards.restore()` checks saved `hostKeys` vs live `Info.host_keys`
      // and MUST REFUSE to restore the forward with `error: 'machine_changed'`!
      await desktop.api('PUT', '/api/settings', { key: 'plugins.browser.enabled', value: true });

      type ForwardsResp = {
        forwards: Array<{ m: string; port: number; local: number }>;
        unrestored: Array<{ m: string; port: number; local: number; error: string; detail?: string; retrying: boolean }>;
      };
      const afterSwap = await waitFor(
        async () => {
          const r = await desktop.api<ForwardsResp>('GET', '/api/p/browser/forwards');
          return r.unrestored.some((u) => u.m === sshId && u.port === 3000 && u.error === 'machine_changed') ? r : undefined;
        },
        { what: 'kept forward refused with error=machine_changed after host-key swap', timeout: 15_000 },
      );
      expect(afterSwap.forwards.some((f) => f.m === sshId && f.port === 3000)).toBe(false);
      expect(afterSwap.unrestored).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            m: sshId,
            port: 3000,
            local: localPort,
            error: 'machine_changed',
            retrying: false,
          }),
        ]),
      );
      // Confirm the local port is NOT listening (refused connection).
      expect(await fetchRefused(`http://127.0.0.1:${localPort}/`)).toBe(true);

      // Verify the Port Forwards UI panel surfaces the unrestored forward row.
      const panel = await showPanel(desktop.win, 'Port Forwards');
      await expect(panel).toContainText('3000');
      await expect(panel).toContainText('host-pinned');
    } finally {
      await host1.remove();
      await host2?.remove();
    }
  },
);

(extended ? test : test.skip)(
  'desktop ssh-askpass UI flow trusts host key, saves password in Variable Vault, auto-signs-in on reconnect, and forgets secret',
  async ({ desktop }, info) => {
    test.setTimeout(240_000);
    const whySsh = sshUnavailable();
    info.skip(!!whySsh, whySsh);
    await desktop.localReady();

    // Create a throwaway dummy public key (required by container entrypoint) and enable password-only auth.
    const sshDir = join(desktop.home.dir, '.ssh');
    mkdirSync(sshDir, { recursive: true, mode: 0o700 });
    const dummyKey = join(sshDir, 'id_ed25519_unused');
    execFileSync(sshTool('ssh-keygen'), ['-q', '-t', 'ed25519', '-N', '', '-C', 'unused', '-f', dummyKey]);
    const dummyPub = readFileSync(`${dummyKey}.pub`, 'utf8').trim();
    const password = 'e2e-askpass-secret-941';
    const alias = 'e2e-pwd-sshd';
    const pwdHost = await startThrowawaySshd({ authorizedKey: dummyPub, password });

    try {
      // Configure SSH alias WITHOUT trusting its host key in hub known_hosts yet,
      // so the real Desktop `SshPrompt` dialog exercises BOTH host-key trust AND password askpass!
      writeFileSync(
        join(sshDir, 'config'),
        [
          `Host ${alias}`,
          `  HostName 127.0.0.1`,
          `  Port ${pwdHost.port}`,
          `  User e2e`,
          `  HostKeyAlias ${alias}`,
          `  PubkeyAuthentication no`,
          `  PreferredAuthentications password`,
          `  PasswordAuthentication yes`,
          `  KbdInteractiveAuthentication no`,
          `  IdentityAgent none`,
          `  LogLevel ERROR`,
          '',
        ].join('\n'),
        { mode: 0o600 },
      );

      // 1. Create and unlock the Variable Vault via UI so SSH sign-in can remember the password.
      const vaultPanel = await showPanel(desktop.win, 'Variable Vault');
      await vaultPanel.getByRole('textbox', { name: 'New passphrase' }).fill('askpass vault passphrase');
      await vaultPanel.getByRole('textbox', { name: 'Repeat the passphrase' }).fill('askpass vault passphrase');
      await vaultPanel.getByRole('button', { name: 'Create Vault' }).click();
      await expect(vaultPanel).toContainText('Unlocked on this page', { timeout: 15_000 });

      // 2. Add the password-only SSH machine on the Desktop built-in Hub.
      const added = await desktop.api<{ id: string }>('POST', '/api/machines', { target: alias, label: 'pwd-box' });
      const sshId = added.id;

      type MachineResp = { id: string; status: string };
      const waitStatus = (want: string, timeout = 60_000) =>
        waitFor(
          async () => {
            const list = await desktop.api<MachineResp[]>('GET', '/api/machines');
            return list.find((m) => m.id === sshId)?.status === want ? true : undefined;
          },
          { what: `pwd-box status=${want}`, timeout },
        );

      await waitStatus('auth_required');

      // 3. Open the native `SshPrompt` dialog from the sidebar's "Sign in…" button.
      const machineRow = desktop.win.locator('.machine').filter({ has: desktop.win.locator('.machine-label', { hasText: 'pwd-box' }) });
      await machineRow.getByRole('button', { name: 'Sign in…' }).click();

      // Step A: Unknown host key prompt (real OpenSSH via compiled binary `ssh-askpass` self-call!).
      const hostKeyDialog = desktop.win.getByRole('dialog', { name: 'New host key · pwd-box' });
      await expect(hostKeyDialog.locator('[data-fingerprint]')).toHaveText(pwdHost.fingerprint, { timeout: 20_000 });
      await hostKeyDialog.getByRole('button', { name: 'Trust Key and Continue' }).click();

      // Step B: Password prompt -> type password, tick "Remember this password", and submit.
      const pwdDialog = desktop.win.getByRole('dialog', { name: 'SSH password · pwd-box' });
      const pwdInput = pwdDialog.locator('input[type="password"]');
      await expect(pwdInput).toBeVisible({ timeout: 20_000 });
      await pwdInput.fill(password);
      const rememberBox = pwdDialog.locator('[data-row="remember"] input[type="checkbox"]');
      await expect(rememberBox).toBeEnabled();
      await expect(rememberBox).not.toBeChecked();
      await rememberBox.check();
      await pwdDialog.getByRole('button', { name: 'Connect' }).click();

      await expect(pwdDialog).toHaveCount(0, { timeout: 30_000 });
      await expect(desktop.win.locator('[data-toasts]')).toContainText('pwd-box');

      // Machine deploys node and reaches `ready`!
      await waitStatus('ready');

      // Verify saved-secret API metadata (never leaking the plaintext password).
      type SecretResp = { saved: { kind: string; updated: string } | null; secrets: Array<{ kind: string }>; vault: string };
      const secretBefore = await desktop.api<SecretResp>('GET', `/api/m/${encodeURIComponent(sshId)}/auth/secret`);
      expect(secretBefore.saved?.kind).toBe('password');
      expect(secretBefore.vault).toBe('unlocked');
      expect(JSON.stringify(secretBefore)).not.toContain(password);

      // 4. Verify automatic re-authentication using the saved password via `ssh-askpass`:
      //    End all sshd listener + session processes inside the container (terminating the
      //    Hub's ControlMaster and active SSH connection), wait for `pwd-box` to leave `ready`,
      //    start sshd again, trigger reconnect, and assert the machine re-authenticates
      //    automatically via the saved Vault password with ZERO user prompt!
      const psOut = await pwdHost.execRoot('ps -o pid,args');
      const sshdPids = psOut
        .split('\n')
        .map((line) => /^\s*(\d+)\s+(.*)$/.exec(line))
        .flatMap((m) => (m && /^\S*sshd(-session)?(\s|:|$)/.test(m[2]!) ? [m[1]!] : []));
      if (sshdPids.length) await pwdHost.execRoot(`kill ${sshdPids.join(' ')}; true`);
      await waitFor(
        async () => {
          const list = await desktop.api<MachineResp[]>('GET', '/api/machines');
          const st = list.find((m) => m.id === sshId)?.status;
          return st && st !== 'ready' ? st : undefined;
        },
        { what: 'pwd-box to disconnect when sshd stops', timeout: 30_000 },
      );

      await pwdHost.execRoot('/usr/sbin/sshd -E /var/log/sshd.log');
      await desktop.api('POST', '/api/machines/resume').catch(() => {});
      await waitStatus('ready', 60_000);
      await expect(desktop.win.locator('.ssh-prompt')).toHaveCount(0);

      // 5. Verify saved secret row in Machine Settings and forget it via confirmation dialog.
      await machineRow.locator('.machine-label').click({ button: 'right' });
      await desktop.win.getByRole('menuitem', { name: 'Machine Settings…' }).click();
      const secretRow = desktop.win.locator('.setting[data-row="ssh-secret"]');
      await expect(secretRow).toBeVisible({ timeout: 15_000 });
      await expect(secretRow).toHaveAttribute('data-saved', 'password');
      await expect(secretRow.locator('.ui-badge')).toContainText('Password');

      await secretRow.getByRole('button', { name: 'Forget' }).click();
      const confirmForget = desktop.win.getByRole('dialog');
      await expect(confirmForget).toBeVisible();
      await confirmForget.getByRole('button', { name: 'Forget' }).click();
      await expect(confirmForget).toHaveCount(0);
      await expect(secretRow).toHaveAttribute('data-saved', '');

      const secretAfter = await desktop.api<SecretResp>('GET', `/api/m/${encodeURIComponent(sshId)}/auth/secret`);
      expect(secretAfter.saved).toBeNull();
    } finally {
      await pwdHost.remove();
    }
  },
);
