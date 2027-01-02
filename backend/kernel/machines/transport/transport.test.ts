import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { duplexPair, PassThrough } from 'node:stream';
import { Op, readLine, writeLine, type Header } from '#shared/proto/agentproto/index.ts';
import { SLUG, validInstance } from '#shared/lib/brand.ts';
import { discard } from '#shared/lib/log.ts';
import { Reader } from '#shared/lib/streamio.ts';
import type { MuxStream, StreamMux } from '#shared/proto/mux.ts';
import { Session as Yamux } from '#shared/proto/yamux.ts';
import { extended } from '#shared/testdata/extended.ts';
import { tempDir } from '#shared/testdata/tempdir.ts';
import { checkPrivateDir, controlName } from './controldir.ts';
import { Session, setReplyTimeout } from './session.ts';
import {
  AuthRequiredError,
  SSHTimeoutError,
  authCommand,
  classifySSHError,
  dialSSH,
  normArch,
  remoteSh,
  run,
  runArgs,
  shQuote,
  sshArgs,
  stopArgs,
  stopMaster,
  stopMasterIfStuck,
} from './ssh.ts';
import { createHash } from 'node:crypto';

/** A hub session and a bare yamux server standing in for the agent. */
function pair(lost?: () => void) {
  const [a, b] = duplexPair();
  const s = new Session(a, undefined, lost);
  const srv = new Yamux(b, false);
  return { s, srv, peer: b };
}

describe('session', () => {
  test('lost runs only when the session ends by itself', async () => {
    let lost = 0;
    const p1 = pair(() => void lost++);
    p1.s.close();
    await p1.s.done();
    await new Promise((r) => setTimeout(r, 0));
    expect(lost).toBe(0);

    const p2 = pair(() => void lost++);
    p2.peer.destroy();
    await p2.s.done();
    expect(p2.s.closed).toBe(true);
    expect(lost).toBe(1);
  });

  test('finish closes mux immediately before awaiting an async before hook', async () => {
    let muxClosed = false;
    let sawMuxClosedInBefore = false;
    const gate = Promise.withResolvers<void>();
    const mux: StreamMux = {
      kind: 'yamux',
      get closed() {
        return muxClosed;
      },
      open: () => Promise.reject(new Error('closed')),
      accept: () => new Promise<MuxStream>(() => {}),
      close: () => {
        muxClosed = true;
      },
      onClose: () => {},
    };
    let closerCalled = false;
    const s = new Session(mux, () => {
      closerCalled = true;
    });
    const finishing = s.finish(new Error('probe failed'), async () => {
      sawMuxClosedInBefore = muxClosed;
      await gate.promise;
    });
    expect(muxClosed).toBe(true);
    expect(sawMuxClosedInBefore).toBe(true);
    expect(closerCalled).toBe(false);
    gate.resolve();
    await finishing;
    expect(closerCalled).toBe(true);
  });

  afterEach(() => setReplyTimeout(60_000));

  // A reply waits replyTimeoutMs without a timeout of the caller's, and the
  // caller's when it gives one, also a longer one: actions that answer
  // after their work (a scan, a push) are not cut short.
  test('open waits for the caller’s timeout', async () => {
    setReplyTimeout(20);
    const { s, srv } = pair();
    const release = Promise.withResolvers<void>();
    (async () => {
      for (;;) {
        const st = await srv.accept().catch(() => null);
        if (!st) return;
        (async () => {
          await readLine<Header>(new Reader(st));
          await release.promise;
          await writeLine(st, { ok: true }).catch(() => {});
        })();
      }
    })();
    const timedOut = s.request({ op: Op.Hello });
    const waited = s.request({ op: Op.Hello }, { timeoutMs: 2000 });
    await expect(timedOut).rejects.toThrow('no reply in time');
    release.resolve();
    expect((await waited).ok).toBe(true);
    s.close();
  });

  test('a refusal carries the reply; what follows a reply is left to read', async () => {
    const { s, srv } = pair();
    (async () => {
      for (;;) {
        const st = await srv.accept().catch(() => null);
        if (!st) return;
        const r = new Reader(st);
        const h = await readLine<Header>(r);
        if (h.op === Op.FsStat) await writeLine(st, { ok: false, error: 'no such file', code: 'not_found' });
        else st.end('{"ok":true,"entries_length":14}\n[{"name":"a"}]RAW');
      }
    })();
    const err = await s.request({ op: Op.FsStat, path: '/x' }).catch((e) => e);
    expect([err.message, err.reply?.code]).toEqual(['agent fs.stat: no such file', 'not_found']);
    const { conn, reply } = await s.open({ op: Op.FsList, path: '/' });
    expect(reply.entries).toEqual([{ name: 'a' } as never]);
    expect((await conn.reader.exactly(3)).toString()).toBe('RAW');
    s.close();
  });

  // On a QUIC mux (no ping()), probeLiveness() runs Op.Hello via Session.open();
  // timeoutMs must bound mux.open() itself and close any stream that arrives late.
  test('probeLiveness honors timeoutMs when QUIC mux.open() hangs and closes late streams', async () => {
    const openDef = Promise.withResolvers<MuxStream>();
    const closeListeners: Array<() => void> = [];
    let closed = false;
    const fakeQuicMux: StreamMux = {
      kind: 'quic',
      get closed() {
        return closed;
      },
      open: () => openDef.promise,
      accept: () => new Promise<MuxStream>(() => {}),
      close: () => {
        if (closed) return;
        closed = true;
        for (const fn of closeListeners) fn();
      },
      onClose: (fn) => void closeListeners.push(fn),
    };
    let lost = 0;
    const s = new Session(fakeQuicMux, undefined, () => void lost++);
    const t0 = performance.now();
    const alive = await s.probeLiveness(40);
    const elapsed = performance.now() - t0;
    expect(alive).toBe(false);
    expect(elapsed).toBeGreaterThanOrEqual(25);
    expect(elapsed).toBeLessThan(500);
    expect([s.closed, closed, lost]).toEqual([true, true, 1]);
    expect(s.err?.message).toContain('no reply in time');

    // A stream resolving after the timeout must be closed instead of leaking.
    const lateStream = new PassThrough();
    openDef.resolve(lateStream);
    await new Promise((r) => setTimeout(r, 0));
    expect(lateStream.writableEnded).toBe(true);
  });

  // Session.open() also enforces opts.signal while mux.open() is pending and
  // closes any late-resolving stream (and ignores late rejections cleanly).
  test('open honors signal abort while mux.open() is pending and closes late streams', async () => {
    const makeMux = (openFn: () => Promise<MuxStream>): StreamMux => ({
      kind: 'quic',
      closed: false,
      open: openFn,
      accept: () => new Promise<MuxStream>(() => {}),
      close: () => {},
      onClose: () => {},
    });

    const openDef = Promise.withResolvers<MuxStream>();
    const s1 = new Session(makeMux(() => openDef.promise));
    const ac = new AbortController();
    const p1 = s1.open({ op: Op.Hello }, { signal: ac.signal, timeoutMs: 5_000 });
    ac.abort(new Error('cancelled-open'));
    await expect(p1).rejects.toThrow('cancelled-open');
    const lateStream = new PassThrough();
    openDef.resolve(lateStream);
    await new Promise((r) => setTimeout(r, 0));
    expect(lateStream.writableEnded).toBe(true);

    const openErr = Promise.withResolvers<MuxStream>();
    const s2 = new Session(makeMux(() => openErr.promise));
    const p2 = s2.open({ op: Op.Hello }, { timeoutMs: 25 });
    await expect(p2).rejects.toThrow('no reply in time');
    openErr.reject(new Error('late mux failure'));
    await new Promise((r) => setTimeout(r, 0));
  });
});

describe('ssh', () => {
  test('errors that need the user or timed out', () => {
    for (const s of [
      'user@host: Permission denied (publickey,password).',
      'Host key verification failed.',
      "The authenticity of host 'x' can't be established.",
    ])
      expect(classifySSHError(s)).toBeInstanceOf(AuthRequiredError);
    for (const s of [
      'ssh: connect to host x port 22: Operation timed out',
      'ssh: connect to host x port 22: Connection timed out',
      'Connection timed out during banner exchange',
    ]) {
      const e = classifySSHError(s);
      expect(e).toBeInstanceOf(SSHTimeoutError);
      expect((e as SSHTimeoutError).timedOut).toBe(false);
    }
    const refused = classifySSHError('ssh: connect to host x port 22: Connection refused');
    expect(refused).not.toBeInstanceOf(AuthRequiredError);
    expect(refused).not.toBeInstanceOf(SSHTimeoutError);
  });

  test('normArch', () => {
    for (const [i, want] of Object.entries({ x86_64: 'amd64', aarch64: 'arm64', arm64: 'arm64', 'amd64\n': 'amd64' }))
      expect(normArch(i)).toBe(want);
  });

  test('shQuote', () => expect(shQuote("it's")).toBe(`'it'"'"'s'`));

  // Every ssh command ends its options with "--" right before the target,
  // so ssh parses nothing after it as an option, whatever the target says.
  test('the target follows a double dash', () => {
    const o = { target: '-oProxyCommand=touch /tmp/x', controlDir: '/tmp/c' };
    const cases: Record<string, string[]> = {
      run: runArgs(o, 'true'),
      stop: stopArgs(o),
      auth: authCommand(o.controlDir, o.target).slice(1),
    };
    for (const [name, args] of Object.entries(cases)) {
      const i = args.indexOf(o.target);
      expect([name, i >= 1 && args[i - 1] === '--' && args.indexOf('--') === i - 1]).toEqual([name, true]);
      expect(args.slice(0, i - 1)).toContain('ControlPath=' + join('/tmp/c', '%C'));
    }
    const run = runArgs(o, 'uname');
    expect(run.slice(-2)).toEqual([o.target, remoteSh('uname')]);
  });

  // Without a control directory (ssh on Windows shares no connections) no
  // Control option is passed; the other options stay.
  test('args without a control directory', () => {
    expect(sshArgs('', true).filter((a) => a.startsWith('Control'))).toEqual([]);
    expect(sshArgs('', true)).toEqual(expect.arrayContaining(['BatchMode=yes', 'ServerAliveInterval=15', 'ConnectTimeout=5']));
    expect(sshArgs('/tmp/c', false)).toEqual(expect.arrayContaining(['ControlMaster=auto', 'BatchMode=no', 'ConnectTimeout=5']));
  });

  // The control master is told to take no new sessions (not to exit, which
  // would end every session through it), with this hub's control path.
  extended('stop master arguments', async () => {
    if (process.platform === 'win32') return;
    const bin = tempDir('ssh-bin-');
    const out = join(tempDir('ssh-out-'), 'args');
    writeFileSync(join(bin, 'ssh'), `#!/bin/sh\nfor a in "$@"; do printf '%s\\n' "$a"; done > ${out}\n`);
    chmodSync(join(bin, 'ssh'), 0o755);
    const path = process.env.PATH;
    process.env.PATH = `${bin}:${path}`;
    try {
      await stopMaster({
        target: 'user@gpu',
        controlDir: '/tmp/ctl',
        logger: discard,
        builds: async () => {
          throw new Error('no build in this test');
        },
        instance: '',
      });
    } finally {
      process.env.PATH = path;
    }
    expect(readFileSync(out, 'utf8')).toBe('-o\nControlPath=/tmp/ctl/%C\n-O\nstop\n--\nuser@gpu\n');
  });

  // The master is stopped only when ssh keeps running after the session
  // ended by itself.
  test('stop the master only when ssh stays up', async () => {
    let stops = 0;
    await stopMasterIfStuck(Promise.resolve(), 50, () => void stops++)();
    expect(stops).toBe(0);
    await stopMasterIfStuck(new Promise(() => {}), 10, () => void stops++)();
    expect(stops).toBe(1);
  });

  extended('run stops the control master on timeout and installTS rethrows SSHTimeoutError on download timeout', async () => {
    if (process.platform === 'win32') return;
    const bin = tempDir('ssh-timeout-');
    const log = join(bin, 'calls.log');
    // Fake ssh:
    // - "-O stop" logs STOP
    // - probe prints linux/amd64
    // - the builds' listing returns none (not installed)
    // - download/sleep commands either hang (when cmd contains HANG) or exit 255 with timed out
    writeFileSync(
      join(bin, 'ssh'),
      `#!/bin/sh
case "$*" in
  *"-O stop"*) echo STOP >> ${log}; exit 0 ;;
esac
cmd=""
for a in "$@"; do cmd="$a"; done
case "$cmd" in
  *HANG*) echo RUN >> ${log}; exec sleep 10 ;;
  *@os=*) echo "@os=Linux"; echo "@arch=x86_64"; echo "@home=/home/u"; echo "@gnulibc=glibc 2.39"; echo "@libs=yes"; echo "@sse42=yes"; exit 0 ;;
  *'"@build='*) exit 0 ;;
  *example.invalid*) echo "ssh: connect to host gpu port 22: Operation timed out" >&2; exit 255 ;;
  *"node dial"*) echo DIAL >> ${log}; exec sleep 10 ;;
esac
exit 0
`,
    );
    chmodSync(join(bin, 'ssh'), 0o755);
    // Warm up the newly written script so macOS assessment doesn't race with short timeouts.
    Bun.spawnSync([join(bin, 'ssh'), 'noop']);
    const prevPath = process.env.PATH;
    process.env.PATH = `${bin}:${prevPath}`;
    try {
      const baseOpts = {
        target: 'user@gpu',
        controlDir: '/tmp/ctl',
        logger: discard,
        builds: async () => {
          throw new Error('no build');
        },
        instance: 'dev',
      };

      // (1) run() timing out stops the control master and throws SSHTimeoutError(timedOut=true).
      const err = await run(baseOpts, 'HANG', { timeoutMs: 200 }).catch((e) => e);
      expect(err).toBeInstanceOf(SSHTimeoutError);
      expect((err as SSHTimeoutError).timedOut).toBe(true);
      expect(readFileSync(log, 'utf8').trim().split('\n')).toEqual(['RUN', 'STOP']);

      // (2) Caller abort does NOT stop the control master.
      writeFileSync(log, '');
      const ac = new AbortController();
      const pending = run(baseOpts, 'HANG', { timeoutMs: 5000, signal: ac.signal });
      const started = Date.now() + 2000;
      while (Date.now() < started && !readFileSync(log, 'utf8').includes('RUN')) await Bun.sleep(10);
      ac.abort(new Error('cancelled'));
      await expect(pending).rejects.toThrow('cancelled');
      expect(readFileSync(log, 'utf8').trim().split('\n')).toEqual(['RUN']);

      // (3) installTS download() rethrows SSHTimeoutError instead of falling through to upload (b.load).
      let loaded = 0;
      const dlErr = await dialSSH({
        ...baseOpts,
        builds: async () => ({
          key: 'linux-amd64',
          url: 'https://example.invalid/build.tar.gz',
          digests: async () => ({ exe: 'a'.repeat(64), archive: 'b'.repeat(64), source: 'test' }),
          load: async () => {
            loaded++;
            return { kind: 'archive', bytes: Buffer.alloc(0) };
          },
        }),
      }).catch((e) => e);
      expect(dlErr).toBeInstanceOf(SSHTimeoutError);
      expect(loaded).toBe(0);

      // (4) Closing a dialSSH session with SSHTimeoutError (Op.Hello timeout) stops the control master.
      writeFileSync(log, '');
      writeFileSync(
        join(bin, 'ssh'),
        `#!/bin/sh
case "$*" in
  *"-O stop"*) echo STOP >> ${log}; exit 0 ;;
esac
cmd=""
for a in "$@"; do cmd="$a"; done
case "$cmd" in
  *@os=*) echo "@os=Linux"; echo "@arch=x86_64"; echo "@home=/home/u"; echo "@gnulibc=glibc 2.39"; echo "@libs=yes"; echo "@sse42=yes"; exit 0 ;;
  *'"@build='*) echo "@build=aaaaaaaaaaaaaaaa ${'a'.repeat(64)}"; exit 0 ;;
  *"node dial"*) exec sleep 10 ;;
esac
exit 0
`,
      );
      chmodSync(join(bin, 'ssh'), 0o755);
      const { session } = await dialSSH({
        ...baseOpts,
        builds: async () => ({
          key: 'linux-amd64',
          digests: async () => ({ exe: 'a'.repeat(64), source: 'test' }),
          load: async () => ({ kind: 'gz', bytes: Buffer.alloc(0) }),
        }),
      });
      await session.finish(new SSHTimeoutError('hello: no reply in time'));
      const deadline = Date.now() + 2000;
      while (Date.now() < deadline && !readFileSync(log, 'utf8').includes('STOP')) await Bun.sleep(20);
      expect(readFileSync(log, 'utf8').trim()).toBe('STOP');
    } finally {
      process.env.PATH = prevPath;
    }
  });
});

describe.skipIf(process.platform === 'win32')('control directory', () => {
  // Each instance has a control directory of its own, also a short name
  // that is the hash of a long one, and its sockets' paths stay within
  // macOS's limit for the longest instance name.
  test('per instance', () => {
    const long = 'a'.repeat(32);
    expect(validInstance(long)).toBe(true);
    const hash = createHash('sha256').update(long).digest('hex').slice(0, 12);
    expect(validInstance(hash)).toBe(true);
    const seen = new Map<string, string>();
    for (const inst of ['', 'dev', 'desktop', 'e2e-0123abcd', long, long.slice(0, 31) + 'b', hash]) {
      const name = controlName(inst);
      expect(seen.has(name)).toBe(false);
      seen.set(name, inst);
      const parent = `/tmp/${SLUG}-${process.getuid!()}`;
      expect(join(parent, name, '0'.repeat(40)).length + 17).toBeLessThan(104);
    }
    expect(controlName('')).toBe('s');
  });

  test('a private directory only', () => {
    const d = join(tempDir('ctl-'), 's');
    mkdirSync(d, { mode: 0o700 });
    expect(() => checkPrivateDir(d)).not.toThrow();
    chmodSync(d, 0o777);
    expect(() => checkPrivateDir(d)).toThrow('accessible by other users');
    const link = join(tempDir('ctl-'), 'link');
    symlinkSync(d, link);
    expect(() => checkPrivateDir(link)).toThrow('not a directory');
  });
});
