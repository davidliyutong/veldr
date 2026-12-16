// The desktop app with its hub in its utility process (harness/desktop.ts):
// the UI loads from the app's origin with nothing of the hub listening on
// TCP until a paired device turns its WSS endpoint on, the local machine
// gets ready, a terminal runs a command, a file
// downloads, an ssh login runs in a terminal of the hub's host
// (node-pty), the hub comes back after a crash with the window kept, and
// a VS Code window loads when a code-server release is at hand
// (E2E_CODE_SERVER_SEED: a directory with
// code-server-<version>-<os>-<arch>.tar.gz). Skips without the desktop
// app built (pnpm -C desktop install && pnpm -C desktop build) or a
// display.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { APP_PARTITION, Desktop, desktopUnavailable, ORIGIN, tcpListeners } from '../harness/desktop';
import { expect, test } from '../harness/fixtures';
import { newTerminalTab } from '../harness/ui';
import { waitFor } from '../harness/wait';

// The code-server release, with which the desktop app opens a VS Code
// window (either machine build serves it).
const seed = process.env.E2E_CODE_SERVER_SEED;

// VS Code (off by default) is on when it can be installed.
test.use({ desktopOptions: { settings: seed ? { 'plugins.vscode.enabled': true } : {}, codeServerSeed: seed } });

test('the desktop app runs its hub in process, without a listener', async ({ desktop }) => {
  test.setTimeout(seed ? 300_000 : 180_000);
  const { win, home } = desktop;
  expect(
    await win.evaluate(() => ({
      origin: location.origin,
      secure: isSecureContext,
      shell: 'desktopShell' in window,
      channels: 'desktopChannels' in window,
    })),
  ).toEqual({ origin: ORIGIN, secure: true, shell: true, channels: true });

  // Nothing of the hub listens on TCP; nor any of the app's processes
  // but the main one, where only the debugging ports Playwright drives it
  // through are (loopback).
  const hub = await desktop.hubPid();
  expect(tcpListeners(hub)).toEqual([]);
  for (const p of await desktop.processes()) {
    const lines = tcpListeners(p.pid);
    test.info().annotations.push({
      type: 'process',
      description: `${p.type} ${p.name} ${p.pid}: ${lines.length ? lines.join('; ') : 'no TCP listener'}`,
    });
    if (p.type === 'Browser') for (const l of lines) expect(l).toMatch(/127\.0\.0\.1:\d+ \(LISTEN\)/);
    else expect(lines, `${p.type} ${p.name}`).toEqual([]);
  }

  await desktop.localReady();
  // The requests of the app's windows are the desktop client's.
  expect((await desktop.api<{ client: string }>('GET', '/api/config')).client).toBe('desktop');

  // A page of another origin in the app's session (a data: URL, whose
  // origin is opaque, as a sandboxed frame's is; a site's in a VS Code
  // window is another): the hub sees who asked and refuses it, a write as
  // a read, though a handler's answers are readable to any page.
  const secret = join(home.work, 'secret.txt');
  writeFileSync(secret, 'not for other origins\n');
  const planted = join(home.work, 'planted.txt');
  const foreign = await desktop.app.evaluate(
    async ({ BrowserWindow }, [write, read, partition]) => {
      const w = new BrowserWindow({ show: false, webPreferences: { partition, sandbox: true, contextIsolation: true } });
      try {
        await w.loadURL('data:text/html,<!doctype html><title>other</title>');
        return (await w.webContents.executeJavaScript(`(async () => {
          const out = {};
          try { const r = await fetch(${JSON.stringify(write)}, { method: 'POST', mode: 'no-cors', body: 'planted' }); out.write = r.type + ' ' + r.status; } catch (e) { out.write = 'error'; }
          try { const r = await fetch(${JSON.stringify(read)}); out.read = r.status + ' ' + (await r.text()); } catch (e) { out.read = 'error'; }
          return out;
        })()`)) as { write: string; read: string };
      } finally {
        w.destroy();
      }
    },
    [
      `${ORIGIN}/api/m/local/write?${new URLSearchParams({ path: planted, force: '1' })}`,
      `${ORIGIN}/api/m/local/file?${new URLSearchParams({ path: secret })}`,
      APP_PARTITION,
    ] as const,
  );
  expect(foreign.read).toMatch(/^403 .*origin_not_allowed/);
  expect(foreign.read).not.toContain('not for other origins');
  expect(existsSync(planted), `the write: ${foreign.write}`).toBe(false);
  // The window's own reads still are.
  expect(await win.evaluate((u) => fetch(u).then((r) => r.text()), `/api/m/local/file?${new URLSearchParams({ path: secret })}`)).toBe(
    'not for other origins\n',
  );

  // A terminal runs a command.
  await newTerminalTab(win);
  const out = join(home.dir, 'out.txt');
  await win.keyboard.type(`echo desktop-$((6*7)) > '${out}'`);
  await win.keyboard.press('Enter');
  await waitFor(() => existsSync(out) && readFileSync(out, 'utf8').trim() === 'desktop-42', { what: 'the command to run' });

  // An ssh login runs in a terminal of the hub's host (node-pty in the
  // utility process): one to a port that refuses shows ssh's answer.
  const added = await desktop.api<{ id: string }>('POST', '/api/machines', { target: 'ssh://nobody@127.0.0.1:9', label: 'refusing' });
  expect(await desktop.channelText(`/api/m/${encodeURIComponent(added.id)}/auth?cols=80&rows=24`)).toMatch(/refused/i);

  // A file downloads (saved where the test says, not through a dialog).
  const saved = join(home.dir, 'saved');
  mkdirSync(saved);
  await desktop.saveDownloadsTo(saved);
  const file = join(home.work, 'report.txt');
  writeFileSync(file, 'downloaded through the hub\n'.repeat(1000));
  await win.evaluate(
    (url) => {
      const a = document.createElement('a');
      a.href = url;
      document.body.append(a);
      a.click();
      a.remove();
    },
    `/api/m/local/file?${new URLSearchParams({ path: file, download: '1' })}`,
  );
  await waitFor(
    () => existsSync(join(saved, 'report.txt')) && readFileSync(join(saved, 'report.txt'), 'utf8') === readFileSync(file, 'utf8'),
    { what: 'the download' },
  );

  // The hub crashes: it comes back, the window stays and reconnects.
  process.kill(hub, 'SIGKILL');
  const again = await desktop.hubPid(hub);
  expect(tcpListeners(again)).toEqual([]);
  await waitFor(async () => (await desktop.localStatus()) === 'ready', { what: 'the local machine again', timeout: 60_000 });
  // The page's terminal channel came back: the same terminal runs another.
  const after = join(home.dir, 'after.txt');
  await win.locator('.pane:has(> .pane-header.focused) .term-host').click();
  await waitFor(
    async () => {
      await win.keyboard.type(`echo back-$((6*7)) > '${after}'`);
      await win.keyboard.press('Enter');
      await new Promise((r) => setTimeout(r, 500));
      return existsSync(after) && readFileSync(after, 'utf8').trim() === 'back-42';
    },
    { what: 'the terminal after the restart', timeout: 30_000 },
  );

  if (!seed) {
    test.info().annotations.push({ type: 'skipped', description: 'VS Code: no code-server release at hand (E2E_CODE_SERVER_SEED)' });
    return;
  }
  // Isolated VS Code pane (WebContentsView on per-machine origin
  // https://local.code.<hubId>.<slug>.localhost): opens via the new-tab menu,
  // renders with zero iframe DOM in the host window, lists the folder, has no
  // desktopShell, and cannot read the main UI's origin APIs.
  await win.locator('[data-new-tab-kinds]').click();
  await win.getByRole('menuitem', { name: 'VS Code' }).click();
  expect(await win.locator('iframe.code-frame').count()).toBe(0);

  const isolatedCodeId = await waitFor(
    async () =>
      desktop.app.evaluate(({ webContents }) => {
        for (const wc of webContents.getAllWebContents()) {
          const u = wc.getURL();
          if (u.includes('.code.') && u.includes('/m/local/code/')) return wc.id;
        }
        return undefined;
      }),
    { what: 'isolated VS Code WebContentsView to load', timeout: 120_000 },
  );

  await waitFor(
    async () =>
      desktop.app.evaluate(async ({ webContents }, id) => {
        const wc = webContents.fromId(id);
        if (!wc) return false;
        return (await wc.executeJavaScript(`Boolean(document.querySelector('.monaco-workbench'))`).catch(() => false)) as boolean;
      }, isolatedCodeId),
    { what: 'isolated VS Code workbench to mount', timeout: 120_000 },
  );

  const codeCheck = await desktop.app.evaluate(
    async ({ webContents }, [id, mainOrigin, secretPath]) => {
      const wc = webContents.fromId(id);
      if (!wc) throw new Error('VS Code WebContents disappeared');
      return (await wc.executeJavaScript(`(async () => {
        let secretBlocked = false;
        try {
          const r = await fetch(${JSON.stringify(`${mainOrigin}/api/m/local/file?path=${encodeURIComponent(secretPath)}`)});
          secretBlocked = !r.ok;
        } catch {
          secretBlocked = true;
        }
        return {
          origin: location.origin,
          hasDesktopShell: typeof window.desktopShell !== 'undefined',
          secretBlocked,
        };
      })()`)) as { origin: string; hasDesktopShell: boolean; secretBlocked: boolean };
    },
    [isolatedCodeId, ORIGIN, secret] as const,
  );
  expect(codeCheck.origin).not.toBe(ORIGIN);
  expect(codeCheck.origin).toContain('.code.');
  expect(codeCheck.hasDesktopShell).toBe(false);
  expect(codeCheck.secretBlocked).toBe(true);
  await desktop.roundTripNativeTab(isolatedCodeId);
});

// The built-in hub opens nothing to other devices until a paired device
// publishes it (Settings › Remote Access, docs/features/46-remote-mode.md):
// remote.wss.listen on loopback starts exactly one TCP listener, the WSS
// endpoint, and turning it off closes it again; SSH stays off.
test('the built-in hub listens only once its WSS endpoint is turned on, and only there', async ({ desktop }) => {
  test.setTimeout(120_000);
  type Status = {
    headless: boolean;
    ssh: { setting: string; listening: boolean };
    wss: { listen: string; listening: boolean; bound?: string; selfSigned?: boolean };
  };
  const hub = await desktop.hubPid();
  expect(tcpListeners(hub)).toEqual([]);
  expect(await desktop.api<Status>('GET', '/api/remote')).toMatchObject({
    headless: false,
    ssh: { setting: 'auto', listening: false },
    wss: { listen: '', listening: false },
  });

  await desktop.api('PUT', '/api/settings', { key: 'remote.wss.listen', value: '127.0.0.1:0' });
  const on = await waitFor(
    async () => {
      const s = await desktop.api<Status>('GET', '/api/remote');
      return s.wss.listening ? s : undefined;
    },
    { what: 'the WSS endpoint to listen' },
  );
  expect(on.wss.selfSigned).toBe(true);
  const port = /^wss:\/\/127\.0\.0\.1:(\d+)\/hublink$/.exec(on.wss.bound ?? '')?.[1];
  expect(port, on.wss.bound).toBeTruthy();
  const lines = await waitFor(() => (tcpListeners(hub).length > 0 ? tcpListeners(hub) : undefined), { what: 'the listener' });
  expect(lines).toHaveLength(1);
  expect(lines[0]).toMatch(new RegExp(`127\\.0\\.0\\.1:${port} \\(LISTEN\\)`));
  expect(on.ssh.listening).toBe(false);

  await desktop.api('PUT', '/api/settings', { key: 'remote.wss.listen', value: '' });
  await waitFor(async () => !(await desktop.api<Status>('GET', '/api/remote')).wss.listening, { what: 'the WSS endpoint to stop' });
  await waitFor(() => tcpListeners(hub).length === 0, { what: 'the listener to close' });
});

// Behind the user's proxy (HTTPS_PROXY, HTTP_PROXY): the hub's own
// downloads go through it (code-server's, from its release), and nothing it
// starts gets a switch that sends all of a program's requests, loopback's
// too, to the proxy (NODE_USE_ENV_PROXY): the local machine's terminals
// get the user's settings as they are.
test("behind a proxy, the hub downloads through it and its programs get only the user's settings", async ({}, info) => {
  test.setTimeout(180_000);
  const why = desktopUnavailable();
  info.skip(!!why, why);
  // A proxy on loopback that refuses every request, recording it.
  const seen: string[] = [];
  const proxy = createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    res.writeHead(403).end();
  });
  proxy.on('connect', (req, sock) => {
    sock.on('error', () => {});
    seen.push(`CONNECT ${req.url}`);
    sock.end('HTTP/1.1 403 Forbidden\r\n\r\n');
  });
  await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(proxy.address() as { port: number }).port}`;
  const desktop = await Desktop.launch({
    settings: { 'plugins.vscode.enabled': true },
    // Both cases: the harness sets both to a proxy that answers nothing.
    env: { HTTPS_PROXY: url, HTTP_PROXY: url, https_proxy: url, http_proxy: url },
  });
  try {
    await desktop.localReady();
    await newTerminalTab(desktop.win);
    const out = join(desktop.home.dir, 'env.txt');
    await desktop.win.keyboard.type(`env > '${out}'`);
    await desktop.win.keyboard.press('Enter');
    await waitFor(() => existsSync(out) && readFileSync(out, 'utf8').includes('HTTPS_PROXY='), { what: "the terminal's environment" });
    const env = readFileSync(out, 'utf8');
    expect(env).toContain(`HTTPS_PROXY=${url}`);
    expect(env).not.toContain('NODE_USE_ENV_PROXY');
    // code-server is not at hand: the hub downloads it, through the proxy.
    const started = await desktop.api('POST', '/api/m/local/code/start').catch((e: Error) => e.message);
    try {
      await waitFor(() => seen.some((s) => /^CONNECT [^ ]+:443$/.test(s)), {
        what: "the hub's download through the proxy",
        timeout: 60_000,
      });
    } catch (e) {
      const status = await desktop.api('GET', '/api/m/local/code/status').catch((x: Error) => x.message);
      throw new Error(
        `${(e as Error).message}\nstart: ${JSON.stringify(started)}\nstatus: ${JSON.stringify(status)}\nproxy: ${JSON.stringify(seen)}\n${desktop.logs()}`,
      );
    }
    // Nothing asked the proxy for loopback.
    expect(seen.filter((s) => /127\.0\.0\.1|localhost|\[::1\]/.test(s))).toEqual([]);
  } finally {
    await desktop.close();
    proxy.close();
  }
});
