import { expect, test } from 'bun:test';
import { duplexPair } from 'node:stream';
import { Reader, writeLine } from '../../../../backend/shared/lib/streamio.ts';
import { waitFor } from '../../../../backend/kernel/testing.ts';
import { GitWatches, type GitWatchMessage } from '../watch.ts';

test('Git watchers share the token and hear when the node loses working tree coverage', async () => {
  const [hub, node] = duplexPair();
  const watches = new GitWatches({
    ready: () => true,
    open: async () => ({ stream: hub as never, reader: new Reader(hub) }),
  });
  const page = () => {
    const messages: GitWatchMessage[] = [];
    watches.set({ send: (_, msg) => messages.push(msg) }, 'm', ['/r']);
    return messages;
  };
  try {
    const a = page();
    await writeLine(node, { repo: '/r', token: 't', refs: 'rf', config: 'c', worktreeRev: 2 });
    await waitFor('token', () => a.length === 2);
    expect(a).toEqual([
      { t: 'watch', repo: '/r', state: 'watching' },
      { t: 'change', repo: '/r', token: 't', refs: 'rf', config: 'c', worktreeRev: 2 },
    ]);
    const b = page();
    expect(b).toEqual(a);
    await writeLine(node, { repo: '/r', degraded: true });
    await waitFor('degradation', () => b.length === 3);
    expect(b[2]).toEqual({ t: 'watch', repo: '/r', state: 'watching', degraded: true });
    expect(a).toEqual(b);
  } finally {
    watches.close();
    node.destroy();
  }
});
