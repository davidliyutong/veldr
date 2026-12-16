import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fakeWatch, tempHome, until } from '../../../../backend/machine/testing.ts';
import { DirWatchError, DirWatches } from '../../../../backend/machine/dirwatch.ts';
import { GitWatchError, type GitWatchEvent } from '../../protocol.ts';
import { GitWatchSession } from '../watchStream.ts';

const sessions: GitWatchSession[] = [];
afterEach(() => {
  for (const s of sessions.splice(0)) s.close();
});

function session(platform = 'darwin', maxLinuxWorktreeDirs?: number) {
  const fake = fakeWatch();
  const dirs = new DirWatches({ watch: fake.watch, platform, rewatchMs: 10, throttleMs: 0 });
  const sent: GitWatchEvent[] = [];
  const s = new GitWatchSession({
    dirs,
    expand: (p) => p,
    send: (ev) => sent.push(ev),
    platform,
    recursiveWatch: fake.watch,
    ...(maxLinuxWorktreeDirs === undefined ? {} : { maxLinuxWorktreeDirs }),
    metaCoalesceMs: 0,
    metaThrottleMs: 0,
    worktreeCoalesceMs: 0,
    worktreeThrottleMs: 0,
  });
  sessions.push(s);
  return { s, sent, fake, dirs };
}

const makeRepoDir = () => {
  const root = join(tempHome().home, 'repo');
  mkdirSync(join(root, '.git', 'refs', 'heads'), { recursive: true });
  writeFileSync(join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  writeFileSync(join(root, '.git', 'refs', 'heads', 'main'), '1111111111111111111111111111111111111111\n');
  return root;
};

describe.skipIf(process.platform === 'win32')('GitWatchSession (machine)', () => {
  test('emits initial tokens, coalesces .git metadata & working-tree events, filters .git/.lock/node_modules, and closes cleanly', async () => {
    const root = makeRepoDir();
    const { s, sent, fake, dirs } = session();
    await s.add(root);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ repo: root, worktreeRev: 0 });
    expect(sent[0].token).toBeTruthy();

    // Ignored recursive working-tree paths (.git, node_modules) raise no event.
    expect(fake.watching(root)).toBe(1);
    fake.fire(root, '.git/index.lock');
    fake.fire(root, 'node_modules/pkg/index.js');
    await new Promise((r) => setTimeout(r, 0));
    expect(sent).toHaveLength(1);

    // Working-tree source edit increments worktreeRev.
    fake.fire(root, 'src/app.ts');
    await until(() => sent.length === 2, 'worktreeRev bump');
    expect(sent[1]).toMatchObject({ repo: root, worktreeRev: 1, token: sent[0].token });

    // .git ref update advances token & refs.
    writeFileSync(join(root, '.git', 'refs', 'heads', 'main'), '2222222222222222222222222222222222222222\n');
    fake.fire(join(root, '.git', 'refs', 'heads'), 'main');
    await until(() => sent.length === 3, '.git refs token update');
    expect(sent[2].token).not.toBe(sent[0].token);
    expect(sent[2].refs).not.toBe(sent[0].refs);

    // .git/worktrees addition advances config token.
    const prevConfig = sent[2].config;
    mkdirSync(join(root, '.git', 'worktrees', 'wt1'), { recursive: true });
    fake.fire(join(root, '.git', 'worktrees'), 'wt1');
    await until(() => sent.length === 4, '.git/worktrees config token update');
    expect(sent[3].config).not.toBe(prevConfig);

    s.close();
    expect(fake.watching(root)).toBe(0);
    expect(dirs.size).toBe(0);
    expect(fake.watching()).toBe(0);
  });

  test('marks Linux working tree degraded when directory count exceeds maxLinuxWorktreeDirs while keeping .git watched', async () => {
    const root = makeRepoDir();
    mkdirSync(join(root, 'a'));
    mkdirSync(join(root, 'b'));
    const { s, sent, dirs, fake } = session('linux', 2);
    await s.add(root);
    expect(sent[0]).toMatchObject({ repo: root, degraded: true });
    expect(fake.watching(join(root, '.git'))).toBe(1);
    s.close();
    expect(dirs.size).toBe(0);
  });

  test('reports not_a_repo for non-repository paths', async () => {
    const h = tempHome();
    const { s, sent } = session();
    await s.add(h.home);
    expect(sent).toEqual([{ repo: h.home, error: GitWatchError.NotRepo }]);
    s.close();
  });

  test('a directory refused is told with a code of the git watch protocol', () => {
    expect(DirWatchError).toEqual({ Unsupported: GitWatchError.Unsupported, Limit: GitWatchError.Limit });
  });
});
