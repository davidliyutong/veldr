// The hub's watches for its pages (watch.ts): one stream per machine for
// the union of the paths its pages follow, what the node tells sent to
// the pages that follow each path and may read it, limits, a node of an
// earlier release, a stream that breaks, and the page channel's message
// through the files feature with a page's own level.
import { afterEach, describe, expect, test } from 'bun:test';
import { duplexPair, type Duplex } from 'node:stream';
import { Reader } from '#shared/lib/streamio.ts';
import { readLine, writeLine, type Reply } from '#shared/proto/agentproto/index.ts';
import { Caller } from '#kernel/access/caller.ts';
import type { Channel } from '#kernel/channel.ts';
import { TEST_INFO, waitFor } from '#kernel/testing.ts';
import type { AgentStream } from '#kernel/machines/transport/session.ts';
import type { WatchCommand } from './protocol.ts';
import { filesHub } from './testdata/hub.ts';
import { FileWatches, NotWatched, WatchUnsupported, type WatchMessage, type Watcher } from './watch.ts';

/** A node's side of watch streams: the commands it got, and a way to tell. */
function node() {
  const streams: Array<{ side: Duplex; reader: Reader; commands: WatchCommand[] }> = [];
  let refuse: Error | undefined;
  return {
    streams,
    refuse: (e?: Error) => (refuse = e),
    open: async (_id: string, signal: AbortSignal): Promise<AgentStream> => {
      if (refuse) throw refuse;
      const [hub, side] = duplexPair();
      signal.addEventListener('abort', () => hub.destroy(), { once: true });
      const s = { side, reader: new Reader(side), commands: [] as WatchCommand[] };
      streams.push(s);
      void (async () => {
        try {
          for (;;) s.commands.push(await readLine<WatchCommand>(s.reader));
        } catch {
          // closed
        }
      })();
      return { stream: hub as never, reader: new Reader(hub) };
    },
    last() {
      return streams.at(-1)!;
    },
    tell: (ev: object) => writeLine(streams.at(-1)!.side, ev),
  };
}

function page(may: (m: string, path?: string) => boolean = () => true) {
  const got: Array<{ m: string; data: WatchMessage }> = [];
  const w: Watcher = { send: (m, data) => void got.push({ m, data }), may };
  return { w, got, states: (p: string) => got.filter((g) => g.data.path === p).map((g) => ('state' in g.data ? g.data.state : 'change')) };
}

const watches: FileWatches[] = [];
afterEach(() => {
  for (const w of watches.splice(0)) w.close();
});
function hubWatches(n: ReturnType<typeof node>, o: { ready?: () => boolean; maxPerPage?: number; maxPerMachine?: number } = {}) {
  const fw = new FileWatches({ ready: o.ready ?? (() => true), open: n.open, retryMs: 5, maxRetryMs: 20, ...o });
  watches.push(fw);
  return fw;
}

const commands = (n: ReturnType<typeof node>) => n.streams.flatMap((s) => s.commands);

describe('file watches', () => {
  test('one stream follows the union of the pages’ paths; each page hears its own', async () => {
    const n = node();
    const fw = hubWatches(n);
    const a = page();
    const b = page();
    fw.set(a.w, 'm1', ['/p/a.pdf', '/p/b.png']);
    fw.set(b.w, 'm1', ['/p/a.pdf']);
    await waitFor('the stream', () => n.streams.length === 1);
    await waitFor('the paths added', () => commands(n).flatMap((c) => c.add ?? []).length >= 2);
    expect(new Set(commands(n).flatMap((c) => c.add ?? []))).toEqual(new Set(['/p/a.pdf', '/p/b.png']));
    await n.tell({ path: '/p/a.pdf', exists: true, size: 3, mtime: 7 });
    await waitFor('the change heard', () => b.got.length === 2);
    expect(a.states('/p/a.pdf')).toEqual(['watching', 'change']);
    expect(b.got[1].data).toEqual({ t: 'change', path: '/p/a.pdf', exists: true, size: 3, mtime: 7 });
    // A page that comes later hears what is known at once.
    const c = page();
    fw.set(c.w, 'm1', ['/p/a.pdf']);
    expect(c.states('/p/a.pdf')).toEqual(['watching', 'change']);
    // Pages go: the node is told to stop; the last closes the stream.
    fw.drop(a.w);
    await waitFor('b.png removed', () => commands(n).some((x) => x.remove?.includes('/p/b.png')));
    fw.drop(b.w);
    fw.drop(c.w);
    await waitFor('the stream closed', () => n.last().side.destroyed || n.last().side.readableEnded);
    expect(fw.followed('m1')).toEqual([]);
  });

  test('a page’s set replaces its paths; limits and refusals are told', async () => {
    const n = node();
    const fw = hubWatches(n, { maxPerPage: 2, maxPerMachine: 3 });
    const a = page((_m, p) => p !== '/hub/secret');
    fw.set(a.w, 'm1', ['/x/1', '/x/2', '/x/3', '/hub/secret', 42, '']);
    expect(a.states('/x/3')).toEqual([NotWatched.Limit]);
    expect(fw.followed('m1')).toEqual(['/x/1', '/x/2']);
    const b = page((_m, p) => p !== '/hub/secret');
    fw.set(b.w, 'm1', ['/hub/secret', '/x/4', '/x/5']);
    expect(b.states('/hub/secret')).toEqual([NotWatched.Denied]);
    // The machine's limit: /x/5 is one past three paths.
    expect(b.states('/x/5')).toEqual([NotWatched.Limit]);
    fw.set(a.w, 'm1', ['/x/2']);
    expect(fw.followed('m1').sort()).toEqual(['/x/2', '/x/4']);
    // A page that may not read the machine at all.
    const c = page(() => false);
    fw.set(c.w, 'm1', ['/x/2']);
    expect(c.states('/x/2')).toEqual([NotWatched.Denied]);
  });

  test('a page that may no longer read is told so and dropped', async () => {
    const n = node();
    const fw = hubWatches(n);
    let allowed = true;
    const a = page(() => allowed);
    fw.set(a.w, 'm1', ['/p/a.pdf']);
    await waitFor('the stream', () => n.streams.length === 1);
    allowed = false;
    await n.tell({ path: '/p/a.pdf', exists: true, size: 1, mtime: 1 });
    await waitFor('the refusal', () => a.got.length > 0);
    expect(a.states('/p/a.pdf')).toEqual([NotWatched.Denied]);
    expect(fw.followed('m1')).toEqual([]);
  });

  test('a node of an earlier release: the pages poll until the machine connects again', async () => {
    const n = node();
    n.refuse(new WatchUnsupported('unknown action "watch"'));
    const fw = hubWatches(n);
    const a = page();
    fw.set(a.w, 'm1', ['/p/a.pdf']);
    await waitFor('unsupported told', () => a.got.length === 1);
    expect(a.states('/p/a.pdf')).toEqual([NotWatched.Unsupported]);
    // A newer node took over.
    n.refuse();
    fw.machineChanged('m1');
    await waitFor('a stream', () => n.streams.length === 1);
    await n.tell({ path: '/p/a.pdf', exists: false, size: 0, mtime: 0 });
    await waitFor('watching', () => a.states('/p/a.pdf').includes('watching'));
  });

  test('a stream that breaks: polled meanwhile, opened again, every path added again', async () => {
    const n = node();
    const fw = hubWatches(n);
    const a = page();
    fw.set(a.w, 'm1', ['/p/a.pdf']);
    await waitFor('a stream', () => n.streams.length === 1);
    await n.tell({ path: '/p/a.pdf', exists: true, size: 1, mtime: 1 });
    await waitFor('watching', () => a.got.length === 2);
    n.last().side.destroy();
    await waitFor('offline told', () => a.states('/p/a.pdf').includes(NotWatched.Offline));
    await waitFor('a second stream', () => n.streams.length === 2);
    await waitFor('the path added again', () => (n.last().commands[0]?.add ?? []).includes('/p/a.pdf'));
  });

  test('a machine not connected is waited for; a node’s refusal of a path is told', async () => {
    const n = node();
    let ready = false;
    const fw = hubWatches(n, { ready: () => ready });
    const a = page();
    fw.set(a.w, 'm1', ['/nfs/a.pdf']);
    await new Promise((r) => setTimeout(r, 0));
    expect(n.streams.length).toBe(0);
    ready = true;
    fw.machineChanged('m1');
    await waitFor('a stream', () => n.streams.length === 1);
    await n.tell({ path: '/nfs/a.pdf', exists: false, size: 0, mtime: 0, error: 'unsupported' });
    await waitFor('unsupported', () => a.got.length === 1);
    expect(a.states('/nfs/a.pdf')).toEqual([NotWatched.Unsupported]);
  });
});

describe('the page channel', () => {
  // files.watch on /ws, through the files feature: a page with its own
  // level on the machine follows a path through a node that serves watch;
  // a page without one (no caller) follows nothing.
  test('files.watch follows a path for a page that may read it', async () => {
    const opened: Array<{ commands: WatchCommand[]; conn: AgentStream }> = [];
    const h = await filesHub({
      info: { ...TEST_INFO, home: '/tmp/watch-home', data_dir: '/tmp/watch-data', upload_dir: '/tmp/watch-up' },
      plugin: async (action, _params, conn) => {
        if (action !== 'watch')
          return void (await writeLine(conn.stream, { ok: false, code: 'bad_params', error: 'unknown action' } satisfies Reply));
        await writeLine(conn.stream, { ok: true } satisfies Reply);
        const s = { commands: [] as WatchCommand[], conn };
        opened.push(s);
        try {
          for (;;) {
            const cmd = await readLine<WatchCommand>(conn.reader);
            s.commands.push(cmd);
            for (const p of cmd.add ?? []) await writeLine(conn.stream, { path: p, exists: true, size: 5, mtime: 9 });
          }
        } catch {
          // closed
        }
      },
    });
    try {
      const m = h.machines.list()[0].id;
      const connect = (caller?: Caller) => {
        const sent: Array<Record<string, unknown>> = [];
        const ch: Channel = { send: (d) => void sent.push(JSON.parse(String(d))), buffered: 0, close() {} };
        const handlers = h.tc.hub.pages.connect(ch, { client: 'remote', level: 'admin', who: { remote: '127.0.0.1' }, caller });
        return { sent, send: (msg: object) => handlers.message(JSON.stringify(msg)), close: () => handlers.close?.(1000, '') };
      };
      const plain = connect();
      plain.send({ t: 'files.watch', m, paths: ['/srv/a.pdf'] });
      expect(plain.sent.filter((x) => x.t === 'plugin').map((x) => x.data)).toEqual([{ t: 'watch', path: '/srv/a.pdf', state: 'denied' }]);
      const p = connect(new Caller(h.tc.access, { remote: '127.0.0.1' }, 'remote', 'desktop'));
      p.send({ t: 'files.watch', m, paths: ['/srv/a.pdf'] });
      await waitFor('the change', () => p.sent.some((x) => x.t === 'plugin' && (x.data as WatchMessage).t === 'change'));
      expect(p.sent.filter((x) => x.t === 'plugin')).toEqual([
        { t: 'plugin', plugin: 'files', m, data: { t: 'watch', path: '/srv/a.pdf', state: 'watching' } },
        { t: 'plugin', plugin: 'files', m, data: { t: 'change', path: '/srv/a.pdf', exists: true, size: 5, mtime: 9 } },
      ]);
      // The page goes: the stream ends with its last path.
      p.close();
      await waitFor('the node told', () => opened[0].commands.some((c) => c.remove?.includes('/srv/a.pdf')));
    } finally {
      await h.stop();
    }
  });
});
