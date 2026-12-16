import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, readFileSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { newChatID } from '../../../../../backend/shared/proto/chatproto/index.ts';
import { tempDir } from '../../../../../backend/shared/testdata/tempdir.ts';
import { PiStorage } from '../../pi/storage.ts';

test('Pi state belongs to one chat, one project and one writer until release', async () => {
  const home = tempDir('pi-private-');
  const id = newChatID(),
    session = randomUUID();
  const a = new PiStorage(home),
    b = new PiStorage(home);
  const lease = await a.acquire(id, session, home, false);
  try {
    expect(statSync(lease.file).mode & 0o777).toBe(0o600);
    expect(statSync(lease.dir).mode & 0o777).toBe(0o700);
    await expect(a.acquire(id, session, home, true)).rejects.toMatchObject({ code: 'busy' });
    await expect(b.acquire(id, session, home, true)).rejects.toMatchObject({ code: 'busy' });
    await expect(b.acquire(newChatID(), session, home, true)).rejects.toMatchObject({ code: 'not_found' });
  } finally {
    await lease.close();
  }
  await expect(b.acquire(id, session, lease.dir, true)).rejects.toMatchObject({ code: 'protocol' });
  const second = await b.acquire(id, session, home, true);
  const cleanup = b.forget(id);
  await second.close();
  await cleanup;
  expect(existsSync(lease.dir)).toBe(false);
});

test('Pi never opens a foreign header, a link or a path outside the private directory', async () => {
  const home = tempDir('pi-private-'),
    id = newChatID(),
    session = randomUUID();
  const a = new PiStorage(home);
  await expect(a.acquire('../', session, home, false)).rejects.toMatchObject({ code: 'bad_request' });
  await expect(a.acquire(id, '../x', home, false)).rejects.toMatchObject({ code: 'bad_request' });
  const lease = await a.acquire(id, session, home, false);
  await lease.close();
  writeFileSync(lease.file, JSON.stringify({ type: 'session', version: 3, id: randomUUID(), cwd: home }) + '\n');
  await expect(a.acquire(id, session, home, true)).rejects.toMatchObject({ code: 'protocol' });
  const foreign = join(home, 'foreign');
  writeFileSync(foreign, 'private', { mode: 0o600 });
  unlinkSync(lease.file);
  linkSync(foreign, lease.file);
  await expect(a.acquire(id, session, home, true)).rejects.toMatchObject({ code: 'not_allowed' });
  unlinkSync(lease.file);
  symlinkSync(foreign, lease.file);
  await expect(a.acquire(id, session, home, true)).rejects.toThrow();
  const other = newChatID();
  const outside = join(home, 'outside');
  mkdirSync(outside);
  symlinkSync(outside, join(home, 'pi-chat', other));
  await expect(a.acquire(other, session, home, false)).rejects.toThrow();
  expect(existsSync(join(outside, session + '.jsonl'))).toBe(false);
  expect(readFileSync(foreign, 'utf8')).toBe('private');
});
