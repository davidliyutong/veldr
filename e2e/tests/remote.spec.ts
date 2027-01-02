// Desktop Remote Mode end-to-end test (PLAN.md §6, §13 Step 3):
// Pairs the Electron desktop app over SSH against a second isolated backend Hub
// instance (`e2e-<random>`), switches the main window to that remote Hub, and
// verifies:
//   1. Remote Hub's machines appear in the remote window (distinct from local Hub).
//   2. UI settings stay on the local built-in Hub while backend settings come from
//      the remote Hub.
//   3. Remote loopback port forwards bind locally on 127.0.0.1 and tunnel HTTP
//      over the hublink `forward` stream to the remote Hub's machine.
//   4. Speech WebSocket (/api/ui/p/ai/speech/ws) routes strictly to the local Hub.
//   5. Revoking the paired device on the remote Hub disconnects immediately,
//      closes local forward listeners, and surfaces the revoked disconnect banner.
//
// Skips when the desktop app or hub binary is not built or there is no display
// (same gating as desktop.spec.ts).

import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { expect, test } from '../harness/fixtures';
import { paths } from '../harness/paths';
import { newTerminalTab } from '../harness/ui';
import { waitFor } from '../harness/wait';

test.use({
  instanceOptions: { settings: { 'plugins.browser.enabled': true } },
  desktopOptions: {
    settings: {
      'plugins.browser.enabled': true,
      // Enable local AI dictation on the desktop's built-in Hub (while leaving
      // it off on the remote Hub) so `/api/ui/p/ai/speech/ws` positively opens on
      // the local built-in Hub both before and after remote revocation.
      'plugins.ai.enabled': true,
      'purpose.ai.speech': 'local/sensevoice-int8',
    },
  },
});

/** Opens a channel through the desktop app's `desktopChannels` IPC MessagePort
 * bridge (same path as `openChannel()` in `renderer/src/host/transport.ts`) and waits
 * for either `{ t: 'open' }` or `{ t: 'close' }`. */
async function probeDesktopChannel(page: Page, path: string): Promise<{ opened: boolean; closeCode?: number; closeReason?: string }> {
  return page.evaluate(
    (p) =>
      new Promise<{ opened: boolean; closeCode?: number; closeReason?: string }>((resolve) => {
        const channels = (window as unknown as { desktopChannels: { open(path: string, protocols: string[]): string } }).desktopChannels;
        const id = channels.open(p, []);
        let settled = false;
        const finish = (res: { opened: boolean; closeCode?: number; closeReason?: string }) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          window.removeEventListener('message', onMsg);
          resolve(res);
        };
        const timer = setTimeout(() => finish({ opened: false, closeReason: 'timeout' }), 10_000);
        const onMsg = (ev: MessageEvent) => {
          if ((ev.data as Record<string, unknown> | null)?.desktopChannelPort !== id) return;
          const port = ev.ports[0];
          if (!port) {
            finish({ opened: false, closeReason: 'no_port' });
            return;
          }
          const dec = new TextDecoder('utf-8', { ignoreBOM: true });
          const handleCtrl = (ctrl: { t?: string; code?: number; reason?: string } | null) => {
            if (ctrl && typeof ctrl === 'object' && ctrl.t === 'open') {
              try {
                port.postMessage({ t: 'close', code: 1000, reason: '' });
              } catch {
                // ignore
              }
              port.close();
              finish({ opened: true });
              return true;
            }
            if (ctrl && typeof ctrl === 'object' && ctrl.t === 'close') {
              port.close();
              finish({ opened: false, closeCode: ctrl.code, closeReason: ctrl.reason ?? '' });
              return true;
            }
            return false;
          };
          port.onmessage = (e) => {
            const d = e.data as { t?: string; b?: unknown; code?: number; reason?: string } | null;
            if (d && typeof d === 'object' && d.t === 'raw') {
              const raw = d.b;
              const b =
                raw instanceof ArrayBuffer
                  ? new Uint8Array(raw)
                  : ArrayBuffer.isView(raw)
                    ? new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
                    : null;
              if (!b) return;
              const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
              let off = 0;
              while (off + 5 <= b.byteLength) {
                const aux = b[off]!;
                const len = view.getUint32(off + 1, true);
                off += 5;
                if (off + len > b.byteLength) break;
                if (aux === 0) {
                  try {
                    const ctrl = JSON.parse(dec.decode(b.subarray(off, off + len))) as {
                      t?: string;
                      code?: number;
                      reason?: string;
                    } | null;
                    if (handleCtrl(ctrl)) return;
                  } catch {
                    // ignore
                  }
                }
                off += len;
              }
              return;
            }
            handleCtrl(d);
          };
        };
        window.addEventListener('message', onMsg);
      }),
    path,
  );
}

// Fixture order: `instance` first, `desktop` second so Playwright tears down
// `desktop` (stopping any SSH shim child) BEFORE `remoteHub.stop()` checks
// `processesOf(remoteHub.home)` for lingering processes.
test('desktop remote mode pairs over SSH, routes ui/backend/speech/forwards accurately, and disconnects immediately on revoke', async ({
  instance: remoteHub,
  desktop,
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
  const target = desktop.registerRemoteTarget(remoteHub);

  try {
    // 1. Pair desktop with the isolated remote Hub via real SSH -> `<slug> pair --instance ...`.
    const pairResult = await desktop.win.evaluate(
      async ([sshTarget, instName]) => {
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
        return await shell.hubs.pairSsh({ target: sshTarget, instance: instName, name: 'Remote E2E Hub' });
      },
      [target, remoteHub.name] as const,
    );
    expect(pairResult.ok, JSON.stringify(pairResult)).toBe(true);
    if (!pairResult.ok || pairResult.status !== 'paired') throw new Error(`unexpected pair result: ${JSON.stringify(pairResult)}`);
    const hubId = pairResult.hub.id;
    const expectedRemoteOrigin = `https://${hubId}.hub.${paths.slug}.localhost`;
    const desktopPubkey = await desktop.devicePubkey();

    // Verify paired device is recorded on the remote Hub.
    const devicesBefore = await remoteHub.api<{ hubId: string; devices: Array<{ id: string; pubkey: string; name: string }> }>(
      'GET',
      '/api/devices',
    );
    expect(devicesBefore.hubId).toBe(hubId);
    const desktopDevice = devicesBefore.devices.find((d) => d.pubkey === desktopPubkey);
    expect(desktopDevice).toBeDefined();
    const pairedDeviceId = desktopDevice!.id;

    // 2. Switch main window to the paired remote Hub (recreates window in `persist:hub-<hubId>`).
    const nextWindowPromise = desktop.app.waitForEvent('window', { timeout: 30_000 });
    const switched = await desktop.win
      .evaluate(async (id) => {
        const shell = (window as unknown as { desktopShell: { hubs: { switchWindowHub(hubId: string): Promise<boolean> } } }).desktopShell;
        return await shell.hubs.switchWindowHub(id);
      }, hubId)
      .catch((err) => {
        // switchWindowHub destroys the old window immediately after creating the new one.
        if (String(err).includes('has been closed')) return true;
        throw err;
      });
    expect(switched).toBe(true);

    const remoteWin: Page = await nextWindowPromise;
    await remoteWin.waitForURL(`${expectedRemoteOrigin}/`, { timeout: 30_000 });
    await remoteWin.getByRole('button', { name: 'New tab menu' }).waitFor({ timeout: 30_000 });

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
        headers: {
          'Content-Type': 'application/json',
          'X-Settings-Defs-Rev': String((await (await fetch('/api/ui/settings')).json()).defsRev),
        },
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

    // 6. Speech WebSocket (/api/ui/p/ai/speech/ws) routes strictly to the local
    //    built-in Hub through `desktopChannels` and receives `{ t: 'open' }`
    //    (even though AI is disabled on the remote Hub).
    await newTerminalTab(remoteWin);
    const microphone = remoteWin.locator('[data-speech="terminal"]').first();
    await expect(microphone).toBeVisible();
    const speechCheck = await probeDesktopChannel(remoteWin, '/api/ui/p/ai/speech/ws');
    expect(speechCheck).toEqual({ opened: true });

    const localView = () =>
      remoteWin.evaluate(async () => {
        const response = await fetch('/api/ui/capabilities');
        return response.ok ? ((await response.json()) as { bootId: string; available: Record<string, number> }) : undefined;
      });
    const before = await localView();
    expect(before?.available.speech).toBeGreaterThan(0);
    expect(before).not.toHaveProperty('plugins');
    const remoteBoot = await remoteHub.api<{ bootId: string }>('GET', '/api/plugins');
    expect(await remoteWin.evaluate(async () => (await (await fetch('/api/plugins')).json()).bootId)).toBe(remoteBoot.bootId);
    expect(await remoteWin.evaluate(async () => (await fetch('/api/ui/plugins/restart', { method: 'POST' })).status)).toBe(404);
    expect(await remoteWin.evaluate(async () => (await fetch('/api/%75i/settings')).status)).toBe(400);
    // The test's built-in hub restarts while the remote connection stays bound.
    const child = await desktop.hubPid();
    process.kill(child, 'SIGKILL');
    await waitFor(
      async () =>
        remoteWin.evaluate(async () => {
          try {
            return (await fetch('/api/ui/settings')).status === 503;
          } catch {
            return false;
          }
        }),
      { what: 'a local refusal during restart', interval: 25, timeout: 3_000 },
    );
    await desktop.hubPid(child);
    await waitFor(
      async () => {
        const view = await localView();
        return view?.bootId !== before?.bootId && view?.available.speech;
      },
      { what: 'the replacement local speech service' },
    );
    expect(await remoteWin.evaluate(async () => (await (await fetch('/api/plugins')).json()).bootId)).toBe(remoteBoot.bootId);

    await expect(microphone).toBeVisible();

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

    // Speech WS STILL opens on the local built-in Hub after remote revocation.
    const speechAfterRevoke = await probeDesktopChannel(remoteWin, '/api/ui/p/ai/speech/ws');
    expect(speechAfterRevoke).toEqual({ opened: true });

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
    desktop.unregisterRemoteTarget(target);
    await new Promise<void>((resolve) => backendServer.close(() => resolve()));
  }
});
