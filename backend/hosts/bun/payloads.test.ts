// Embedded archive lazy reader (hosts/bun/payloads.ts): reads each entry on
// demand and rejects glob/traversal paths without touching the archive.
import { describe, expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tempDir } from '#shared/testdata/tempdir.ts';
import { archiveFiles, openPayloads } from './payloads.ts';

test('the host binds its offline decision before exposing machine sources', async () => {
  const payloadDir = tempDir('offline-build-');
  mkdirSync(join(payloadDir, 'machine'));
  const release = 'https://releases.example/v1';
  writeFileSync(join(payloadDir, 'machine', 'release.json'), JSON.stringify({ version: 'v1', release }));
  for (const offline of [false, true]) {
    const source = await openPayloads({ payloadDir, agentDir: '', extDir: '', offline });
    const build = await source.machine({ os: 'linux', arch: 'amd64' });
    expect(source.offline).toBe(offline);
    if (offline) expect(build.url).toBeUndefined();
    else expect(build.url).toStartWith(release + '/');
  }
});

function fakeArchive(entries: Record<string, string>) {
  const calls: string[] = [];
  const archive = {
    async files(glob?: string) {
      calls.push(glob ?? '');
      const out = new Map<string, File>();
      if (glob && Object.hasOwn(entries, glob)) {
        out.set(glob, new File([entries[glob]!], glob));
      }
      return out;
    },
  };
  return { archive, calls };
}

describe('archiveFiles', () => {
  test('reads lazily on demand, only the entry asked for', async () => {
    const { archive, calls } = fakeArchive({
      'machine/release.json': '{"version":"v1"}',
      'encoder/encoder-linux-amd64.gz': 'heavy',
    });
    const files = archiveFiles(archive);
    expect(calls).toEqual([]);

    const rel = await files.get('machine/release.json');
    expect(new TextDecoder().decode(rel!)).toBe('{"version":"v1"}');
    expect(calls).toEqual(['machine/release.json']);

    expect(await files.get('missing')).toBeNull();
    expect(calls).toEqual(['machine/release.json', 'missing']);
  });

  test('rejects glob metacharacters, negation, and path traversal without touching the archive', async () => {
    const { archive, calls } = fakeArchive({ 'machine/release.json': 'ok', secret: 'no' });
    const files = archiveFiles(archive);
    for (const bad of [
      '',
      '*',
      'machine/*',
      'machine/release.jso?',
      '[a-z]',
      '{a,b}',
      '!secret',
      '!machine/release.json',
      '+(secret)',
      '@(a|b)',
      '../secret',
      'a/../secret',
      'a//b',
      '/secret',
      'a\\b',
      'a\0b',
    ]) {
      expect(await files.get(bad), bad).toBeNull();
    }
    expect(calls).toEqual([]);

    // Against a real Bun.Archive, negation cannot expand to enumerate other entries.
    const real = archiveFiles(new Bun.Archive({ 'machine/release.json': 'ok', secret: 's' }));
    expect(await real.get('!secret')).toBeNull();
    expect(new TextDecoder().decode((await real.get('machine/release.json'))!)).toBe('ok');
  });
});
