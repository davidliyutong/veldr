// Security tests for the file routes' use of the hub-side guard of the hub's
// own state (kernel/access/hubstate.ts, tested itself beside it)
// across generic file read, download, list, find, usage, upload, write and
// mutation routes.
import { gitPlugin } from '../../../git/hub/index.ts';
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { catalogModules } from '../../../../backend/kernel/config/registry.ts';
import { Settings } from '../../../../backend/kernel/config/settings/index.ts';
import { createHub } from '../../../../backend/kernel/hub.ts';
import { Guard as HttpGuard } from '../../../../backend/kernel/http/guard.ts';
import {
  agentDialer,
  localSpec,
  memoryAudit,
  running,
  sshSpec,
  TEST_HOST,
  TEST_INFO,
  TEST_ORIGIN,
  testMachines,
  testPeer,
  waitFor,
} from '../../../../backend/kernel/testing.ts';
import { discard } from '../../../../backend/shared/lib/log.ts';
import { ChunkReader, writeLine, type Reply } from '../../../../backend/shared/proto/agentproto/index.ts';
import { filesPlugin } from '../index.ts';
import { transfersPlugin } from '../../../transfers/hub/index.ts';
import { fsAgent, type PluginHandler } from '../../tests/fixtures/testdata/agent.ts';

const dirs: string[] = [];
const stops: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const s of stops.splice(0)) await s();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function makeLocalFixture() {
  const root = mkdtempSync(join(tmpdir(), 'files-hub-guard-'));
  dirs.push(root);
  const home = join(root, 'home');
  const dataDir = join(home, '.hubstate');
  const proj = join(home, 'proj');
  const uploads = join(home, 'uploads');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(proj, { recursive: true });
  mkdirSync(uploads, { recursive: true });

  const settingsPath = join(dataDir, 'settings.json');
  const providersPath = join(dataDir, 'ai-providers.json');
  const credsPath = join(dataDir, 'ai-credentials.json');
  const cloudPath = join(dataDir, 'hub-cloud.json');
  const identityPath = join(dataDir, 'hub-identity.json');
  const wssPath = join(dataDir, 'hub-wss.json');
  const vaultPath = join(dataDir, 'vault.json');
  const dbPath = join(dataDir, 'hub-local.db');
  const userFile = join(proj, 'hello.txt');

  writeFileSync(settingsPath, '{"plugins.files.enabled":true}\n');
  writeFileSync(providersPath, '{"version":1,"providers":[]}\n');
  writeFileSync(credsPath, '{"version":1,"keys":{"openai":{"apiKey":"sk-top-secret-123456","baseUrl":"https://api.openai.com/v1"}}}\n');
  writeFileSync(
    cloudPath,
    '{"version":1,"url":"https://cloud.example.com","token":"hub-cloud-bearer-secret-999","user":{"id":"u1","username":"alice"},"savedAt":1}\n',
  );
  writeFileSync(
    identityPath,
    '{"version":1,"hubId":"0123456789abcdef0123456789abcdef","publicKey":"aa","privateKey":"hub-priv-secret-999"}\n',
  );
  writeFileSync(wssPath, '{"version":1,"keyPem":"-----BEGIN PRIVATE KEY-----\\nhub-priv-secret-wss\\n","certPem":""}\n');
  writeFileSync(vaultPath, '{"version":1,"sealed":"cipher"}\n');
  writeFileSync(dbPath, 'sqlite-bytes');
  writeFileSync(userFile, 'hello world');

  return {
    root,
    home,
    dataDir,
    proj,
    uploads,
    settingsPath,
    providersPath,
    credsPath,
    cloudPath,
    identityPath,
    wssPath,
    vaultPath,
    dbPath,
    userFile,
  };
}

async function startFixtureHub(o: { home: string; dataDir: string; uploads: string; settingsPath: string; remoteMachine?: boolean }) {
  const writes: Array<{ action: string; path: string; body?: string }> = [];
  const plugin: PluginHandler = async (action, params, conn) => {
    const reply = (r: Reply) => writeLine(conn.stream, r);
    const path = String(params.path ?? params.dir ?? '');
    if (action === 'write' || action === 'fs.write') {
      await reply({ ok: true });
      const parts: Buffer[] = [];
      const cr = new ChunkReader(conn.reader);
      for (let b = await cr.read(); b !== null; b = await cr.read()) parts.push(b);
      const body = Buffer.concat(parts).toString('utf8');
      writes.push({ action, path, body });
      if (action === 'fs.write')
        return reply({ ok: true, stat: { name: basename(path), path, size: body.length, mtime: 1, mode: 0o644, is_dir: false } });
      return reply({ ok: true, plugin: { paths: [path], entry: { path, exists: true, size: body.length, mtime: 1 } } });
    }
    writes.push({ action, path });
    if (action === 'find' || action === 'filter') {
      // What a search of names below dir finds of the fixture's files.
      const base = path.startsWith('~') ? o.home + path.slice(1) : path;
      const matches = ['.hubstate/ai-credentials.json', '.hubstate/vault.json', 'proj/hello.txt']
        .map((n) => join(o.home, n))
        .filter((p) => p.startsWith(`${base}/`))
        .map((p) => ({ path: p, rel: p.slice(base.length + 1), name: basename(p) }));
      if (action === 'find') return reply({ ok: true, plugin: { matches } });
      await reply({ ok: true });
      await writeLine(conn.stream, { matches });
      return writeLine(conn.stream, { end: 'done' });
    }
    return reply({ ok: true, plugin: { paths: [path] } });
  };
  const dial = agentDialer({
    serve: fsAgent(plugin),
    info: { ...TEST_INFO, home: o.home, data_dir: o.dataDir, upload_dir: o.uploads },
  });
  const specs = o.remoteMachine ? [localSpec(), sshSpec('far', 'far', 'far', true)] : [localSpec()];
  const machines = testMachines(specs, { dial });
  const features = [gitPlugin(), transfersPlugin(), filesPlugin({ platform: 'linux' })];
  const settings = new Settings(o.settingsPath, { catalog: catalogModules(features) });
  settings.set('plugins.files.enabled', '', true);
  const audit = memoryAudit();
  const hub = createHub({
    guard: new HttpGuard(),
    audit: audit.audit,
    logger: discard,
    machines,
    settings,
    catalog: features,
  });
  const stop = running(hub);
  stops.push(stop);
  for (const m of machines.list()) await waitFor(`${m.id} ready`, () => m.ready);

  const req = (method: string, path: string, body?: string) =>
    hub.fetch(
      new Request(`${TEST_ORIGIN}${path}`, {
        method,
        headers: { Host: TEST_HOST, Origin: TEST_ORIGIN },
        body,
      }),
      testPeer(),
    );

  return { hub, audit, writes, req };
}

const enc = (s: string) => encodeURIComponent(s);

describe('hub state file API permission boundary', () => {
  test.skipIf(process.platform === 'win32')('credential links and state archives remain private', async () => {
    const fx = makeLocalFixture();
    const credLink = join(fx.proj, 'cred-link.json');
    const dirLink = join(fx.proj, 'state-dir-link');
    const credHard = join(fx.proj, 'cred-hard.json');
    symlinkSync(fx.credsPath, credLink);
    symlinkSync(fx.dataDir, dirLink);
    linkSync(fx.credsPath, credHard);

    const h = await startFixtureHub({
      home: fx.home,
      dataDir: fx.dataDir,
      uploads: fx.uploads,
      settingsPath: fx.settingsPath,
    });

    // Direct, tilde, relative, traversal, symlink, symlinked dir, and hard-link reads of ai-credentials.json are all 403.
    const blockedReads = [
      fx.credsPath,
      '~/.hubstate/ai-credentials.json',
      '.hubstate/ai-credentials.json',
      join(fx.proj, '..', '.hubstate', 'ai-credentials.json'),
      credLink,
      join(dirLink, 'ai-credentials.json'),
      credHard,
    ];
    for (const p of blockedReads) {
      const res = await h.req('GET', `/api/m/local/file?path=${enc(p)}`);
      const text = await res.text();
      expect([p, res.status, res.headers.get('X-Error-Code')]).toEqual([p, 403, 'protected_hub_file']);
      expect(text).not.toContain('sk-top-secret');
      expect(text).not.toContain('cipher');
    }

    // Single-file and archive downloads targeting ai-credentials.json, hub state dir, or ancestor (~) are 403.
    for (const p of [fx.credsPath, credLink, credHard, fx.dataDir, dirLink, fx.home]) {
      const res = await h.req('GET', `/api/m/local/download?path=${enc(p)}`);
      expect([p, res.status, res.headers.get('X-Error-Code')]).toEqual([p, 403, 'protected_hub_file']);
    }

    for (const p of [fx.credsPath, credHard]) {
      const res = await h.req('POST', '/api/m/local/p/files/usage', JSON.stringify({ paths: [fx.userFile, p] }));
      expect(['usage', p, res.status]).toEqual(['usage', p, 403]);
    }

    // Normal files outside the hub state dir remain readable and downloadable.
    const okFile = await h.req('GET', `/api/m/local/file?path=${enc(fx.userFile)}`);
    expect([okFile.status, await okFile.text()]).toEqual([200, 'hello world']);
    const okDl = await h.req('GET', `/api/m/local/download?path=${enc(fx.proj)}`);
    expect(okDl.status).toBe(200);
    await okDl.text();
    // Audit recorded denied.hub_file attempts without leaking secret contents.
    expect(h.audit.records().some((r) => r.event === 'denied.hub_file')).toBe(true);
    expect(h.audit.text()).not.toContain('sk-top-secret');
  });

  test.skipIf(process.platform === 'win32')('a search of names below home leaves out what its reads would refuse', async () => {
    const fx = makeLocalFixture();
    const h = await startFixtureHub({ home: fx.home, dataDir: fx.dataDir, uploads: fx.uploads, settingsPath: fx.settingsPath });
    const res = await h.req('GET', `/api/m/local/p/files/find?dir=${enc('~')}&hidden=1`);
    const found = ((await res.json()) as { matches: Array<{ rel: string }> }).matches.map((m) => m.rel);
    expect([res.status, found]).toEqual([200, ['.hubstate/vault.json', 'proj/hello.txt']]);
    const lines = await (await h.req('GET', `/api/m/local/p/files/filter?dir=${enc('~')}&query=.&hidden=1`)).text();
    expect(lines).toContain('vault.json');
    expect(lines).not.toContain('ai-credentials.json');
  });

  test.skipIf(process.platform === 'win32')(
    'secret files are protected from writing and uploads (direct, relative, symlink, dangling symlink, generic upload)',
    async () => {
      const fx = makeLocalFixture();
      const credLink = join(fx.proj, 'cred-link.json');
      const dirLink = join(fx.proj, 'state-dir-link');
      const credHard = join(fx.proj, 'cred-hard.json');
      const danglingTarget = join(fx.dataDir, 'databases.key');
      const danglingLink = join(fx.proj, 'dangling-link.json');
      symlinkSync(fx.credsPath, credLink);
      symlinkSync(fx.dataDir, dirLink);
      linkSync(fx.credsPath, credHard);
      symlinkSync(danglingTarget, danglingLink);

      const h = await startFixtureHub({
        home: fx.home,
        dataDir: fx.dataDir,
        uploads: fx.uploads,
        settingsPath: fx.settingsPath,
      });

      const blockedWrites = [
        fx.credsPath,
        '~/.hubstate/ai-credentials.json',
        '.hubstate/ai-credentials.json',
        join(fx.proj, '..', '.hubstate', 'ai-credentials.json'),
        credLink,
        join(dirLink, 'ai-credentials.json'),
        credHard,
        danglingLink,
      ];
      for (const p of blockedWrites) {
        const res = await h.req('POST', `/api/m/local/p/files/write?path=${enc(p)}&force=1`, '{"evil":true}');
        expect(['write', p, res.status]).toEqual(['write', p, 403]);
      }

      // Explorer upload & generic /api/m/local/upload into hub state dir (or via symlinked dir) are 403.
      for (const dir of [fx.dataDir, '~/.hubstate', dirLink]) {
        const up = await h.req('POST', `/api/m/local/upload?dir=${enc(dir)}&name=ai-credentials.json`, '{"evil":true}');
        expect(['transfer-upload', dir, up.status]).toEqual(['transfer-upload', dir, 403]);
        const pUp = await h.req(
          'POST',
          `/api/m/local/p/files/upload?path=${enc(join(dir, 'ai-credentials.json'))}&replace=1`,
          '{"evil":true}',
        );
        expect(['explorer-upload', dir, pUp.status]).toEqual(['explorer-upload', dir, 403]);
      }

      // Mutations targeting hub state files are 403.
      expect((await h.req('POST', '/api/m/local/p/files/rename', JSON.stringify({ path: fx.userFile, to: fx.credsPath }))).status).toBe(
        403,
      );
      expect((await h.req('POST', '/api/m/local/p/files/move', JSON.stringify({ paths: [fx.credsPath], dir: dirLink }))).status).toBe(403);
      expect((await h.req('POST', '/api/m/local/p/files/remove', JSON.stringify({ paths: [fx.credsPath] }))).status).toBe(403);
      expect(
        (await h.req('POST', '/api/m/local/p/files/untrash', JSON.stringify({ paths: [fx.credsPath], dests: [fx.userFile] }))).status,
      ).toBe(403);
      expect(
        (await h.req('POST', '/api/m/local/p/files/untrash', JSON.stringify({ paths: [fx.userFile], dests: [fx.credsPath] }))).status,
      ).toBe(403);
      expect(
        (
          await h.req(
            'POST',
            '/api/m/local/p/files/untrash',
            JSON.stringify({ paths: [fx.userFile], dests: [join(dirLink, 'ai-credentials.json')] }),
          )
        ).status,
      ).toBe(403);

      // Nothing reached the agent write handler for any blocked target.
      expect(h.writes).toEqual([]);
      expect(readFileSync(fx.credsPath, 'utf8')).toContain('sk-top-secret');

      // Writing a normal file outside the hub state dir still works for a paired device.
      const okWrite = await h.req('POST', `/api/m/local/p/files/write?path=${enc(fx.userFile)}&force=1`, 'updated');
      expect(okWrite.status).toBe(200);
      expect(h.writes).toHaveLength(1);
    },
  );

  test.skipIf(process.platform === 'win32')(
    'files pasted into a terminal go to the upload directory inside the hub state directory, and nowhere else in it',
    async () => {
      const fx = makeLocalFixture();
      // A node's upload directory is in its data directory, which a hub of
      // its instance shares on its host (backend/machine/agent.ts info()).
      const uploads = join(fx.dataDir, 'uploads');
      const h = await startFixtureHub({ home: fx.home, dataDir: fx.dataDir, uploads, settingsPath: fx.settingsPath });
      const res = await h.req('POST', '/api/m/local/upload?name=image.png', 'pasted');
      const st = (await res.json()) as { path?: string };
      expect([res.status]).toEqual([200]);
      expect([dirname(st.path ?? ''), basename(st.path ?? '')]).toEqual([
        uploads,
        expect.stringMatching(/^\d{8}-\d{6}-[0-9a-f]{8}-image\.png$/),
      ]);
      expect(readFileSync(st.path!, 'utf8')).toBe('pasted');
      // Naming a directory of the state directory, the upload directory
      // included, stays refused.
      for (const dir of [uploads, fx.dataDir]) {
        const named = await h.req('POST', `/api/m/local/upload?dir=${enc(dir)}&name=image.png`, 'named');
        expect([dir, named.status]).toEqual([dir, 403]);
      }

      // An upload directory that is a link (here to the state directory) is
      // the state directory: refused for uploads.
      rmSync(uploads, { recursive: true });
      symlinkSync(fx.dataDir, uploads);
      const linkedHub = await startFixtureHub({ home: fx.home, dataDir: fx.dataDir, uploads, settingsPath: fx.settingsPath });
      expect((await linkedHub.req('POST', '/api/m/local/upload?name=image.png', 'pasted')).status).toBe(403);
      expect(readdirSync(fx.dataDir).filter((n) => n.endsWith('image.png'))).toEqual([]);
    },
  );

  test.skipIf(process.platform === 'win32')(
    'case-insensitive variants of hub state paths are blocked on case-insensitive volumes',
    async () => {
      const fx = makeLocalFixture();
      const upperCreds = join(fx.home, '.HUBSTATE', 'AI-CREDENTIALS.JSON');
      if (!existsSync(upperCreds)) return; // case-sensitive filesystem

      const op = await startFixtureHub({
        home: fx.home,
        dataDir: fx.dataDir,
        uploads: fx.uploads,
        settingsPath: fx.settingsPath,
      });
      expect((await op.req('GET', `/api/m/local/file?path=${enc(upperCreds)}`)).status).toBe(403);
      expect((await op.req('POST', `/api/m/local/p/files/write?path=${enc(upperCreds)}&force=1`, '{}')).status).toBe(403);
      expect(op.writes).toEqual([]);
    },
  );

  test.skipIf(process.platform === 'win32')(
    'generic routes guard local secrets and uploads, while settings and remote files remain accessible',
    async () => {
      const fx = makeLocalFixture();
      const h = await startFixtureHub({
        home: fx.home,
        dataDir: fx.dataDir,
        uploads: fx.uploads,
        settingsPath: fx.settingsPath,
        remoteMachine: true,
      });

      // A client never reads, downloads, writes, or deletes ai-credentials.json, hub-cloud.json, hub-identity.json or hub-wss.json via generic file routes.
      for (const secretFile of [fx.credsPath, fx.cloudPath, fx.identityPath, fx.wssPath]) {
        const readRes = await h.req('GET', `/api/m/local/file?path=${enc(secretFile)}`);
        expect([secretFile, readRes.status]).toEqual([secretFile, 403]);
        const body = await readRes.text();
        expect(body).not.toContain('hub-priv-secret');
        expect(body).not.toContain('hub-cloud-bearer-secret');
        expect((await h.req('GET', `/api/m/local/download?path=${enc(secretFile)}`)).status).toBe(403);
        expect((await h.req('POST', `/api/m/local/p/files/write?path=${enc(secretFile)}&force=1`, '{}')).status).toBe(403);
        expect((await h.req('POST', '/api/m/local/p/files/remove', JSON.stringify({ paths: [secretFile] }))).status).toBe(403);
        expect(
          (await h.req('POST', '/api/m/local/p/files/untrash', JSON.stringify({ paths: [secretFile], dests: [fx.userFile] }))).status,
        ).toBe(403);
        expect(
          (await h.req('POST', '/api/m/local/p/files/untrash', JSON.stringify({ paths: [fx.userFile], dests: [secretFile] }))).status,
        ).toBe(403);
      }
      expect((await h.req('GET', `/api/m/local/download?path=${enc(fx.dataDir)}`)).status).toBe(403);
      expect(h.audit.text()).not.toContain('hub-priv-secret');
      expect(h.audit.text()).not.toContain('hub-cloud-bearer-secret');
      for (const secretFile of [fx.credsPath, fx.cloudPath, fx.identityPath, fx.wssPath])
        expect((await h.req('POST', '/api/m/local/p/files/usage', JSON.stringify({ paths: [secretFile] }))).status).toBe(403);
      // Generic upload (fs.write) into hub state dir is blocked.
      expect((await h.req('POST', `/api/m/local/upload?dir=${enc(fx.dataDir)}&name=x.json`, '{}')).status).toBe(403);
      // Direct hub-side cross-machine copies cannot exfiltrate hub secret files or write into hub state dir.
      expect(
        (await h.req('POST', '/api/m/far/copy-from', JSON.stringify({ from: 'local', path: fx.credsPath, name: 'leaked.json' }))).status,
      ).toBe(403);
      expect(
        (
          await h.req(
            'POST',
            '/api/m/far/p/files/copy-from',
            JSON.stringify({ from: 'local', fromPath: fx.credsPath, path: '/tmp/leaked.json' }),
          )
        ).status,
      ).toBe(403);
      expect(
        (await h.req('POST', '/api/m/local/copy-from', JSON.stringify({ from: 'far', path: fx.userFile, name: 'x.json', dir: fx.dataDir })))
          .status,
      ).toBe(403);
      expect(
        (
          await h.req(
            'POST',
            '/api/m/local/p/files/copy-from',
            JSON.stringify({ from: 'far', fromPath: fx.userFile, path: join(fx.dataDir, 'x.json') }),
          )
        ).status,
      ).toBe(403);

      // A client can read and save ai-providers.json and settings.json in place.
      expect((await h.req('GET', `/api/m/local/file?path=${enc(fx.providersPath)}`)).status).toBe(200);
      expect(
        (await h.req('POST', `/api/m/local/p/files/write?path=${enc(fx.providersPath)}&force=1`, '{"version":1,"providers":[]}')).status,
      ).toBe(200);

      // Remote SSH machines are not guarded against the hub's local state
      // directory.
      const remoteOp = await startFixtureHub({
        home: fx.home,
        dataDir: fx.dataDir,
        uploads: fx.uploads,
        settingsPath: fx.settingsPath,
        remoteMachine: true,
      });
      expect((await remoteOp.req('GET', `/api/m/far/file?path=${enc(fx.userFile)}`)).status).toBe(200);
      expect((await remoteOp.req('GET', `/api/m/far/file?path=${enc(fx.providersPath)}`)).status).toBe(200);
      expect((await remoteOp.req('GET', `/api/m/local/file?path=${enc(fx.credsPath)}`)).status).toBe(403);
    },
  );

  test.skipIf(process.platform === 'win32')(
    'hub-cloud.json is refused (direct, tilde, traversal, symlink, hard link, and state-dir download)',
    async () => {
      const fx = makeLocalFixture();
      // Remove all other secret files so hub-cloud.json alone triggers the state-dir download guard too.
      rmSync(fx.credsPath);
      rmSync(fx.identityPath);
      rmSync(fx.wssPath);

      const cloudLink = join(fx.proj, 'cloud-link.json');
      const cloudHard = join(fx.proj, 'cloud-hard.json');
      const dirLink = join(fx.proj, 'state-dir-link');
      symlinkSync(fx.cloudPath, cloudLink);
      linkSync(fx.cloudPath, cloudHard);
      symlinkSync(fx.dataDir, dirLink);

      const absVariants = [
        fx.cloudPath,
        join(fx.proj, '..', '.hubstate', 'hub-cloud.json'),
        cloudLink,
        cloudHard,
        join(dirLink, 'hub-cloud.json'),
      ];
      const allVariants = ['~/.hubstate/hub-cloud.json', '.hubstate/hub-cloud.json', ...absVariants];

      const h = await startFixtureHub({
        home: fx.home,
        dataDir: fx.dataDir,
        uploads: fx.uploads,
        settingsPath: fx.settingsPath,
      });

      for (const p of allVariants) {
        const readRes = await h.req('GET', `/api/m/local/file?path=${enc(p)}`);
        expect(['read', p, readRes.status]).toEqual(['read', p, 403]);
        expect(await readRes.text()).not.toContain('hub-cloud-bearer-secret');

        const writeRes = await h.req('POST', `/api/m/local/p/files/write?path=${enc(p)}&force=1`, '{"token":"pwned"}');
        expect(['write', p, writeRes.status]).toEqual(['write', p, 403]);

        const rmRes = await h.req('POST', '/api/m/local/p/files/remove', JSON.stringify({ paths: [p] }));
        expect(['remove', p, rmRes.status]).toEqual(['remove', p, 403]);

        const usageRes = await h.req('POST', '/api/m/local/p/files/usage', JSON.stringify({ paths: [p] }));
        expect(['usage', p, usageRes.status]).toEqual(['usage', p, 403]);
      }

      for (const p of [...absVariants, fx.dataDir, dirLink]) {
        const dlRes = await h.req('GET', `/api/m/local/download?path=${enc(p)}`);
        expect(['download', p, dlRes.status]).toEqual(['download', p, 403]);
        expect(await dlRes.text()).not.toContain('hub-cloud-bearer-secret');
      }

      expect(h.writes).toEqual([]);
      expect(h.audit.text()).not.toContain('hub-cloud-bearer-secret');
    },
  );
});
