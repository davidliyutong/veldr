// Desktop Remote Mode end-to-end test (PLAN.md §6, §13 Step 3):
// Pairs the Electron desktop app over SSH against a second isolated backend Hub
// instance (`e2e-<random>`), switches the main window to that remote Hub, and
// verifies:
//   1. Remote Hub's machines appear in the remote window (distinct from local Hub).
//   2. UI settings stay on the local built-in Hub while backend settings come from
//      the remote Hub.
//   3. Remote loopback port forwards bind locally on 127.0.0.1 and tunnel HTTP
//      over the hublink `forward` stream to the remote Hub's machine.
//   4. Speech WebSocket (/api/p/ai/speech/ws) routes strictly to the local Hub.
//   5. Revoking the paired device on the remote Hub disconnects immediately,
//      closes local forward listeners, and surfaces the revoked disconnect banner.
//
// Skips when the desktop app or hub binary is not built or there is no display
// (same gating as desktop.spec.ts).

import { chmodSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { expect, test } from '../harness/fixtures';
import { paths } from '../harness/paths';
import { waitFor } from '../harness/wait';

test.use({
  instanceOptions: { settings: { 'plugins.browser.enabled': true } },
  desktopOptions: { settings: { 'plugins.browser.enabled': true } },
});

/** Installs an isolated `ssh` wrapper in the desktop test home's `bin/` (first
 * on PATH) that executes `<slug> pair` / `<slug> dial` inside the isolated
 * remote Hub instance's HOME with the built hub binary symlinked as `<slug>`. */
function installRemoteSshShim(desktopBinDir: string, remoteHomeDir: string): void {
  const remoteBin = join(remoteHomeDir, 'remote-hub-bin');
  mkdirSync(remoteBin, { recursive: true });
  const linkPath = join(remoteBin, paths.slug);
  if (!existsSync(linkPath)) symlinkSync(paths.hub, linkPath);

  const script = [
    '#!/bin/sh',
    'while [ "$#" -gt 0 ]; do',
    '  if [ "$1" = "--" ]; then',
    '    shift',
    '    break',
    '  fi',
    '  shift',
    'done',
    '# Skip ssh target argument',
    'if [ "$#" -gt 0 ]; then shift; fi',
    'cmd="$*"',
    `export HOME=${JSON.stringify(remoteHomeDir)}`,
    `export PATH=${JSON.stringify(`${remoteBin}:/usr/bin:/bin:/usr/sbin:/sbin`)}`,
    'exec /bin/sh -c "$cmd"',
    '',
  ].join('\n');

  const sshPath = join(desktopBinDir, 'ssh');
  writeFileSync(sshPath, script, { mode: 0o755 });
  chmodSync(sshPath, 0o755);
}

test('desktop remote mode pairs over SSH, routes ui/backend/speech/forwards accurately, and disconnects immediately on revoke', async ({
  desktop,
  instance: remoteHub,
}) => {
  test.setTimeout(180_000);

  // Add a distinctive disabled SSH machine on the remote Hub so we can prove
  // the remote window lists remote Hub machines rather than the local Hub's.
  const remoteMarkerLabel = `remote-only-${remoteHub.name}`;
  const addedMachine = await remoteHub.api<{ id: string }>('POST', '/api/machines', {
    target: 'ssh://nobody@127.0.0.1:9',
    label: remoteMarkerLabel,
  });

  // Start a small HTTP server on loopback so remote loopback forwarding has a
  // real backend service to reach through the remote Hub's local machine.
  const backendServer = createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, from: remoteHub.name, path: req.url }));
  });
  await new Promise<void>((resolve) => backendServer.listen(0, '127.0.0.1', () => resolve()));
  const backendPort = (backendServer.address() as AddressInfo).port;

  try {
    installRemoteSshShim(desktop.home.bin, remoteHub.home);

    // 1. Pair desktop with the isolated remote Hub via real SSH -> `<slug> pair --instance ...`.
    const pairResult = await desktop.win.evaluate(
      async ([instName]) => {
        const shell = (
          window as unknown as {
            desktopShell: {
              hubs: {
                pairSsh(args: {
                  target: string;
                  instance?: string;
                  name?: string;
                }): Promise<
                  | { ok: true; status: 'paired'; hub: { id: string; name: string; state: string } }
                  | { ok: true; status: 'pending_approval'; hubId: string; requestId: string }
                  | { ok: false; error: string; message?: string; stderr?: string }
                >;
              };
            };
          }
        ).desktopShell;
        return await shell.hubs.pairSsh({ target: 'remote-e2e', instance: instName, name: 'Remote E2E Hub' });
      },
      [remoteHub.name] as const,
    );
    expect(pairResult.ok, JSON.stringify(pairResult)).toBe(true);
    if (!pairResult.ok || pairResult.status !== 'paired') throw new Error(`unexpected pair result: ${JSON.stringify(pairResult)}`);
    const hubId = pairResult.hub.id;
    const expectedRemoteOrigin = `https://${hubId}.hub.${paths.slug}.localhost`;

    // Verify paired device is recorded on the remote Hub.
    const devicesBefore = await remoteHub.api<{ hubId: string; devices: Array<{ id: string; name: string }> }>('GET', '/api/devices');
    expect(devicesBefore.hubId).toBe(hubId);
    expect(devicesBefore.devices.length).toBe(1);
    const pairedDeviceId = devicesBefore.devices[0]!.id;

    // 2. Switch main window to the paired remote Hub (recreates window in `persist:hub-<hubId>`).
    const nextWindowPromise = desktop.app.waitForEvent('window', { timeout: 30_000 });
    const switched = await desktop.win.evaluate(async (id) => {
      const shell = (window as unknown as { desktopShell: { hubs: { switchWindowHub(hubId: string): Promise<boolean> } } }).desktopShell;
      return await shell.hubs.switchWindowHub(id);
    }, hubId);
    expect(switched).toBe(true);

    const remoteWin: Page = await nextWindowPromise;
    await remoteWin.waitForURL(`${expectedRemoteOrigin}/`, { timeout: 30_000 });
    await remoteWin.getByRole('tablist', { name: 'Tabs' }).waitFor({ timeout: 30_000 });

    // Confirm remote window origin, mode, and local-only port gating.
    const envCheck = await remoteWin.evaluate(() => {
      const sh = (window as unknown as { desktopShell: Record<string, unknown> }).desktopShell;
      return {
        origin: location.origin,
        mode: sh.mode,
        hasForwards: 'forwards' in sh,
        hasHubs: 'hubs' in sh,
        hasFolderQueue: 'onOpenFolders' in sh,
        hasPrivacy: 'privacy' in sh,
      };
    });
    expect(envCheck).toEqual({
      origin: expectedRemoteOrigin,
      mode: 'remote',
      hasForwards: true,
      hasHubs: true,
      hasFolderQueue: false,
      hasPrivacy: false,
    });

    // 3. Remote Hub's machines appear in the remote window.
    await waitFor(
      async () => {
        const list = await remoteWin.evaluate(async () => {
          const r = await fetch('/api/machines');
          return r.ok ? ((await r.json()) as Array<{ id: string; label?: string }>) : [];
        });
        return list.some((m) => m.id === addedMachine.id && m.label === remoteMarkerLabel);
      },
      { what: 'remote Hub machines to appear in remote window', timeout: 30_000 },
    );

    // 4. UI settings stay local (written to desktop's local built-in Hub, NOT the remote Hub).
    const putUiStatus = await remoteWin.evaluate(async () => {
      const r = await fetch('/api/ui/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key: 'appearance.theme', value: 'light', machine: '' }),
      });
      return r.status;
    });
    expect(putUiStatus).toBe(200);

    const desktopSettingsFile = join(desktop.home.dir, `.${paths.slug}-${desktop.home.name}`, 'settings.json');
    const remoteSettingsFile = join(remoteHub.home, `.${paths.slug}-${remoteHub.name}`, 'settings.json');
    await waitFor(
      () => {
        const raw = JSON.parse(readFileSync(desktopSettingsFile, 'utf8')) as Record<string, unknown>;
        return raw['appearance.theme'] === 'light';
      },
      { what: 'UI setting persisted to local built-in Hub', timeout: 10_000 },
    );
    const remoteStoredSettings = JSON.parse(readFileSync(remoteSettingsFile, 'utf8')) as Record<string, unknown>;
    expect(remoteStoredSettings['appearance.theme']).not.toBe('light');

    // 5. Remote loopback port forward listens locally on 127.0.0.1 and proxies over hublink.
    const openedFwd = await remoteWin.evaluate(async (port) => {
      const sh = (
        window as unknown as {
          desktopShell: {
            forwards: {
              open(args: {
                m: string;
                port: number;
              }): Promise<{ ok: true; forward: { m: string; port: number; local: number } } | { ok: false; error: string }>;
            };
          };
        }
      ).desktopShell;
      return await sh.forwards.open({ m: 'local', port });
    }, backendPort);
    expect(openedFwd.ok, JSON.stringify(openedFwd)).toBe(true);
    if (!openedFwd.ok) throw new Error(`forward open failed: ${openedFwd.error}`);

    const forwardedLocalPort = openedFwd.forward.local;
    const proxiedRes = await fetch(`http://127.0.0.1:${forwardedLocalPort}/hello-remote`);
    expect(proxiedRes.status).toBe(200);
    expect(await proxiedRes.json()).toEqual({ ok: true, from: remoteHub.name, path: '/hello-remote' });

    // 6. Speech WebSocket (/api/p/ai/speech/ws) routes to the local built-in Hub (reachable even
    //    when verified independently of backend routes, never returning hub_disconnected).
    const speechCheck = await remoteWin.evaluate(
      () =>
        new Promise<{ opened: boolean; closeReason: string }>((resolve) => {
          const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/api/p/ai/speech/ws`);
          let opened = false;
          const timer = setTimeout(() => {
            ws.close();
            resolve({ opened, closeReason: 'timeout' });
          }, 5000);
          ws.onopen = () => {
            opened = true;
            clearTimeout(timer);
            ws.close();
            resolve({ opened: true, closeReason: '' });
          };
          ws.onclose = (ev) => {
            clearTimeout(timer);
            resolve({ opened, closeReason: ev.reason || String(ev.code) });
          };
        }),
    );
    expect(speechCheck.closeReason).not.toContain('hub_disconnected');
    expect(speechCheck.closeReason).not.toContain('device_revoked');

    // 7. Revoking the paired device on the remote Hub disconnects immediately,
    //    surfaces the revoked disconnect banner, and closes local loopback forwards!
    const revoked = await remoteHub.api<{ revoked: string; disconnected: number }>(
      'DELETE',
      `/api/devices/${encodeURIComponent(pairedDeviceId)}`,
    );
    expect(revoked.revoked).toBe(pairedDeviceId);

    // Backend requests immediately fail with 401 device_revoked while UI routes still answer locally!
    await waitFor(
      async () => {
        const st = await remoteWin.evaluate(async () => {
          const r = await fetch('/api/machines');
          return r.status;
        });
        return st === 401;
      },
      { what: 'remote window to observe device revocation', timeout: 15_000 },
    );

    const uiStillAlive = await remoteWin.evaluate(async () => (await fetch('/api/ui/config')).status);
    expect(uiStillAlive).toBe(200);

    // Speech WS STILL reaches the local built-in Hub after remote revocation.
    const speechAfterRevoke = await remoteWin.evaluate(
      () =>
        new Promise<string>((resolve) => {
          const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/api/p/ai/speech/ws`);
          const timer = setTimeout(() => {
            ws.close();
            resolve('timeout');
          }, 5000);
          ws.onopen = () => {
            clearTimeout(timer);
            ws.close();
            resolve('opened');
          };
          ws.onclose = (ev) => {
            clearTimeout(timer);
            resolve(ev.reason || String(ev.code));
          };
        }),
    );
    expect(speechAfterRevoke).not.toContain('device_revoked');
    expect(speechAfterRevoke).not.toContain('hub_disconnected');

    await expect(remoteWin.getByTestId('remote-disconnect-banner')).toBeVisible({ timeout: 15_000 });
    await expect(remoteWin.getByTestId('remote-disconnect-banner')).toHaveAttribute('data-hub-state', 'revoked');

    // Local loopback forward listener closed immediately upon revocation.
    await waitFor(
      async () => {
        try {
          await fetch(`http://127.0.0.1:${forwardedLocalPort}/after-revoke`);
          return false;
        } catch {
          return true;
        }
      },
      { what: 'local loopback forward to close after device revocation', timeout: 10_000 },
    );
  } finally {
    await new Promise<void>((resolve) => backendServer.close(() => resolve()));
  }
});
