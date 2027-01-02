// A chat host for the open action's tests (machine.test.ts), invoked as: `hostmain.ts chat-host --base DIR --run DIR`,
// with the fake adapter, its build's version from TEST_HOST_VERSION. With
// TEST_HOST_PROTO selects a scripted peer. TEST_HOST_SILENT serves
// nothing at all (a stuck host).
import { existsSync } from 'node:fs';
import { posix } from 'node:path';
import { Reader } from '../../../../../backend/shared/lib/streamio.ts';
import { setVersion } from '../../../../../backend/shared/proto/agentproto/index.ts';
import * as chat from '../../../../../backend/shared/proto/chatproto/index.ts';
import { listenUnix } from '../../../../../backend/machine/sockets.ts';
import { serveHost } from '../../../machine/host/host.ts';
import { FakeAdapter, fakeSpecs, type FakeSession } from '../../../machine/__tests__/host/testing.ts';

const args = process.argv.slice(2);
const flag = (name: string) => args[args.indexOf(name) + 1] ?? '';
const base = flag('--base');
const run = flag('--run');
setVersion(process.env.TEST_HOST_VERSION ?? 'dev');

if (process.env.TEST_HOST_SILENT) {
  process.on('SIGTERM', () => {});
  setInterval(() => {}, 1000);
} else if (process.env.TEST_HOST_PROTO) {
  const proto = Number(process.env.TEST_HOST_PROTO);
  let refusals = Number(process.env.TEST_HOST_BUSY);
  const { server } = await listenUnix(posix.join(run, chat.SOCKET_NAME), async (c) => {
    c.on('error', () => {});
    c.write(chat.line({ host: { proto, version: process.env.TEST_HOST_VERSION ?? 'dev', pid: process.pid } }));
    const line = await chat.readLine(new Reader(c)).catch(() => undefined);
    if (!line) return;
    const { op } = JSON.parse(line.toString('utf8'));
    if (op === chat.Op.Shutdown && process.env.TEST_HOST_LOST) {
      server.close();
      c.destroy();
      return;
    }
    if (process.env.TEST_HOST_BUSY) {
      // An outstanding command can keep an idle host busy without
      // publishing any more state changes.
      if (op === chat.Op.Watch) return void c.write(chat.line({ ok: true, states: [] }));
      if (op === chat.Op.Shutdown) {
        if (refusals-- > 0) c.end(chat.line({ error: { code: chat.Code.Busy, message: 'command in progress' } }));
        else c.end(chat.line({ ok: true }), () => process.exit(0));
        return;
      }
    }
    c.end(chat.line(process.env.TEST_HOST_STAY ? { ok: true } : { error: { code: 'bad_request', message: 'another protocol' } }));
  });
} else {
  const fake = new FakeAdapter();
  // TEST_HOST_PROCS: each session runs a program in a group of its own
  // (sh reading its input; with TEST_HOST_STUBBORN one that ignores
  // SIGTERM, its input's end and a program it left in its group; with
  // TEST_HOST_SCRIPT that script), which only the host's signals end.
  if (process.env.TEST_HOST_PROCS) {
    fake.proc = true;
    fake.pid = true;
    fake.closeWait = 3600_000;
    if (process.env.TEST_HOST_STUBBORN) fake.procScript = "trap '' TERM HUP INT; (trap '' TERM; sleep 60) & while :; do sleep 1; done";
    if (process.env.TEST_HOST_SCRIPT) fake.procScript = process.env.TEST_HOST_SCRIPT;
  }
  if (process.env.TEST_HOST_SCRIPTED) {
    // Deterministic prompt scripting for host upgrade tests:
    //   - "gate:<path>:<text>": stays Working until <path> exists, then emits
    //     "Reply: <text>" and ends the turn.
    //   - "reply:<text>": immediately emits "Reply: <text>" and ends the turn.
    const baseStart = fake.start.bind(fake);
    fake.start = async (p, sink, signal) => {
      const s = (await baseStart(p, sink, signal)) as FakeSession;
      let itemN = 0;
      let turnGen = 0;
      let ended = false;
      void s.done.then(() => {
        ended = true;
      });
      const basePrompt = s.prompt.bind(s);
      const baseCancel = s.cancel.bind(s);
      s.cancel = async () => {
        turnGen++;
        await baseCancel();
      };
      s.prompt = async (pp) => {
        const wasTurn = s.turn;
        await basePrompt(pp);
        if (wasTurn) return;
        const raw = (pp.content.find((b) => (b as { type?: string }).type === 'text') as { text?: string } | undefined)?.text ?? '';
        const gen = ++turnGen;
        if (raw.startsWith('reply:')) {
          const replyText = raw.slice('reply:'.length);
          setImmediate(() => {
            if (turnGen !== gen || s.closing || ended) return;
            s.say(`item-${++itemN}`, `Reply: ${replyText}`);
            s.endTurn('end_turn');
          });
          return;
        }
        if (raw.startsWith('gate:')) {
          const rest = raw.slice('gate:'.length);
          const sep = rest.indexOf(':');
          if (sep > 0) {
            const gatePath = rest.slice(0, sep);
            const replyText = rest.slice(sep + 1);
            void (async () => {
              while (turnGen === gen && !s.closing && !ended) {
                if (existsSync(gatePath)) {
                  s.say(`item-${++itemN}`, `Reply: ${replyText}`);
                  s.endTurn('end_turn');
                  return;
                }
                await Bun.sleep(15);
              }
            })();
          }
        }
      };
      return s;
    };
  }
  await serveHost({
    pluginVersion: args.includes('--plugin-version') ? flag('--plugin-version') : undefined,
    base,
    run,
    logger: (l) => process.stderr.write(`host ${process.pid}: ${l}\n`),
    adapters: { fake },
    spec: fakeSpecs,
    client: { name: 'test', version: 'test' },
    hostEnv: { PATH: '/usr/bin:/bin', HOME: process.env.HOME ?? '/', SHELL: '/bin/sh' },
    environ: async () => ({ PATH: '/usr/bin:/bin' }),
    // TEST_HOST_LOOK_MS: how often the agents' groups are looked at.
    timing: {
      closeGrace: 1000,
      stopDeadline: 3000,
      groupsTerm: 1000,
      ...(process.env.TEST_HOST_LOOK_MS ? { groupsLook: Number(process.env.TEST_HOST_LOOK_MS) } : {}),
    },
    signals: (on) => {
      const sigs = ['SIGHUP', 'SIGTERM', 'SIGINT'] as const;
      const hs = sigs.map((s) => [s, () => on(s)] as const);
      for (const [s, h] of hs) process.on(s, h);
      return () => {
        for (const [s, h] of hs) process.off(s, h);
      };
    },
    exit: (c) => process.exit(c),
  });
  process.exit(0);
}
