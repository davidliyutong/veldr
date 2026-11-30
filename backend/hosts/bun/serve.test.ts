// serve's CLI contract: download URL safety, removal of browser/TCP/proxy-auth
// flags, and verifying headless `serve` starts WITHOUT binding any TCP port
// and serves only `client.sock`.
import { describe, expect, test } from 'bun:test';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { callSocketOwner } from '#kernel/hublink/socket-owner.ts';
import { OPTIONS, urlFlagsRefusal } from './serve.ts';

describe('serve', () => {
  test('browser/TCP/proxy-auth CLI flags are removed', () => {
    const keys = Object.keys(OPTIONS);
    for (const removed of ['listen', 'local-only', 'allowed-origin', 'user-header', 'proxy-secret-file', 'insecure-listen', 'web-dir']) {
      expect(keys).not.toContain(removed);
    }
    // serve.ts itself never invokes Bun.serve (no TCP HTTP listener).
    const src = readFileSync(join(import.meta.dir, 'serve.ts'), 'utf8');
    expect(src).not.toContain('Bun.serve');
  });

  test('--npm-registry and --code-server-url hold no user information, query or fragment', () => {
    expect(urlFlagsRefusal({})).toBe('');
    expect(urlFlagsRefusal({ 'npm-registry': '', 'code-server-url': undefined })).toBe('');
    expect(
      urlFlagsRefusal({
        'npm-registry': 'https://npm.example/registry/',
        'code-server-url': 'https://mirror.example/code-server/v{version}/{file}',
      }),
    ).toBe('');
    for (const flag of ['npm-registry', 'code-server-url'])
      for (const url of ['https://u:p@mirror.example/npm', 'https://mirror.example/npm?x', 'https://mirror.example/npm#y', 'ftp://m/x']) {
        const why = urlFlagsRefusal({ [flag]: url });
        expect(why).toStartWith(`--${flag}: `);
        expect(why).toContain('--seed-dir');
        // The refusal does not repeat what may be a secret.
        expect(why).not.toContain('u:p');
      }
  });

  // The executable refuses to start with credentials in a download URL or with removed browser flags.
  test('the hub refuses credentials in download URLs and removed browser flags', () => {
    const home = mkdtempSync(join(tmpdir(), 'serve-url-'));
    try {
      for (const args of [
        ['--npm-registry', 'https://u:p@mirror.example/npm'],
        ['--npm-registry', 'https://mirror.example/npm?token=x'],
        ['--npm-registry', 'https://mirror.example/npm#y'],
        ['--code-server-url', 'https://u:p@mirror.example/v{version}/{file}'],
      ]) {
        const r = spawnSync(process.execPath, [join(import.meta.dir, 'main.ts'), 'serve', '--instance', 'e2e-serve-url', ...args], {
          env: { PATH: process.env.PATH ?? '', HOME: home },
          encoding: 'utf8',
          timeout: 30_000,
        });
        expect([args[1], r.status]).toEqual([args[1], 1]);
        expect(r.stderr).toContain(`${args[0]}: `);
        expect(r.stderr).not.toContain('u:p');
      }
      for (const flag of ['--listen=127.0.0.1:7780', '--local-only', '--user-header=Remote-User', '--allowed-origin=https://a.test']) {
        const r = spawnSync(process.execPath, [join(import.meta.dir, 'main.ts'), 'serve', '--instance', 'e2e-serve-flag', flag], {
          env: { PATH: process.env.PATH ?? '', HOME: home },
          encoding: 'utf8',
          timeout: 30_000,
        });
        expect([flag, r.status]).toEqual([flag, 1]);
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }, 60_000);

  test.skipIf(process.platform === 'win32')(
    'headless serve binds only client.sock (0600) with no TCP listener',
    async () => {
      const home = mkdtempSync(join(tmpdir(), 'serve-sock-'));
      const inst = `e2e-sock-${process.pid}`;
      const child = spawn(process.execPath, [join(import.meta.dir, 'main.ts'), 'serve', '--instance', inst, '--parent-stdio'], {
        env: { PATH: process.env.PATH ?? '', HOME: home },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let stderr = '';
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk: string) => (stderr += chunk));
      try {
        const ready = await new Promise<Record<string, unknown>>((resolve, reject) => {
          let buf = '';
          const timer = setTimeout(() => reject(new Error(`timed out waiting for ready; stderr:\n${stderr}`)), 15_000);
          child.stdout.setEncoding('utf8');
          child.stdout.on('data', (chunk: string) => {
            buf += chunk;
            const nl = buf.indexOf('\n');
            if (nl >= 0) {
              clearTimeout(timer);
              try {
                resolve(JSON.parse(buf.slice(0, nl)) as Record<string, unknown>);
              } catch (e) {
                reject(e);
              }
            }
          });
          child.once('exit', (code) => {
            clearTimeout(timer);
            reject(new Error(`serve exited early with ${code}; stderr:\n${stderr}`));
          });
        });

        expect(ready.event).toBe('ready');
        expect(ready.url).toBeUndefined();
        expect(typeof ready.socket).toBe('string');
        expect(String(ready.socket)).toEndWith('client.sock');
        expect(typeof ready.hubId).toBe('string');
        expect(String(ready.pubkey)).toMatch(/^[0-9a-f]{64}$/);

        // client.sock exists with 0600 permissions and answers socket-owner commands.
        const sockPath = String(ready.socket);
        expect(statSync(sockPath).mode & 0o777).toBe(0o600);
        const listed = await callSocketOwner(sockPath, { op: 'devices', action: 'list' });
        expect(listed).toMatchObject({ ok: true, hubId: ready.hubId, devices: [] });

        // Verify the hub process has zero listening TCP sockets when lsof is available.
        const lsof = spawnSync('lsof', ['-nP', '-a', '-p', String(child.pid), '-iTCP', '-sTCP:LISTEN'], { encoding: 'utf8' });
        if (!lsof.error) {
          expect(lsof.stdout.trim()).toBe('');
        }
      } finally {
        child.stdin.end();
        await new Promise<void>((resolve) => {
          const t = setTimeout(() => {
            child.kill('SIGKILL');
            resolve();
          }, 5_000);
          child.once('exit', () => {
            clearTimeout(t);
            resolve();
          });
        });
        rmSync(home, { recursive: true, force: true });
      }
    },
    30_000,
  );
});
