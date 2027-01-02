import { expect } from 'bun:test';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as chat from '../../../../../backend/shared/proto/chatproto/index.ts';
import { tempDir } from '../../../../../backend/shared/testdata/tempdir.ts';
import { extended } from '../../../../../backend/shared/testdata/extended.ts';
import { Attached, Client, eventually, text } from './testing.ts';
import { fake } from '../pi/testdata/fake.ts';
import { canned } from '../claude/testing.ts';

const fixture = join(import.meta.dir, '../../../tests/fixtures/testdata/adapterhost.ts');

extended(
  'a killed Chat Host retires four real adapter pipes and invalidates approvals without replay',
  async () => {
    const home = tempDir('/tmp/hie-chat-'),
      run = join(home, 'run'),
      cwd = join(home, 'project');
    mkdirSync(run, { mode: 0o700 });
    mkdirSync(cwd);
    const socket = join(run, chat.SOCKET_NAME);
    writeFileSync(join(home, 'pi.ts'), fake);
    writeFileSync(
      join(home, 'script.json'),
      JSON.stringify({
        canned: canned(),
        lines: [
          { dir: 'in', msg: { type: 'user', uuid: 'u-hold', message: { role: 'user', content: 'hold' } } },
          { dir: 'out', msg: { type: 'system', subtype: 'session_state_changed', state: 'running' } },
          { dir: 'spawn', text: 'stubborn' },
        ],
      }),
    );
    let child: ChildProcess | undefined,
      log = '';
    const attachments: Attached[] = [];
    const request = async (input: chat.Request) => {
      const c = await Client.dial(socket);
      try {
        await c.send(input);
        const reply = (await c.next()) as chat.Response;
        if (!reply.ok) throw Error(JSON.stringify(reply.error));
        return reply;
      } finally {
        c.close();
      }
    };
    async function attach(id: string) {
      const c = await Client.dial(socket);
      await c.send({ op: chat.Op.Attach, chat: id });
      const head = (await c.next()) as chat.Response;
      if (!head.ok) {
        c.close();
        throw Error(JSON.stringify(head.error));
      }
      const a = new Attached(c, head);
      attachments.push(a);
      return a;
    }
    async function start() {
      const p = (child = spawn(process.execPath, ['--no-env-file', '--no-install', fixture, home, run], {
        cwd: home,
        env: { HOME: home, PATH: '/usr/bin:/bin', SHELL: '/bin/sh' },
        stdio: ['ignore', 'ignore', 'pipe'],
      }));
      p.stderr!.on('data', (b) => (log = (log + b).slice(-2048)));
      await eventually(
        'disposable chat host',
        async () => {
          if (p.exitCode !== null || p.signalCode) throw Error('host exited ' + log);
          try {
            return (await request({ op: chat.Op.HostStatus })).hostStatus?.pid === p.pid;
          } catch {
            return false;
          }
        },
        20000,
      );
    }
    async function stop(sig: NodeJS.Signals) {
      for (const a of attachments.splice(0)) a.close();
      const p = child;
      if (!p || p.exitCode !== null || p.signalCode) return;
      const done = once(p, 'exit');
      p.kill(sig);
      await done;
    }
    const toolLaunches = () =>
      readFileSync(join(home, 'claude.log'), 'utf8')
        .split('\n')
        .filter((s) => s.startsWith('{"child":')).length;
    const sessions = new Map<string, { id: string; permission?: string; session: string; pid: number }>();
    try {
      await start();
      for (const kind of ['codex', 'kimi', 'claude', 'pi']) {
        const { chat: c } = await request({ op: chat.Op.New, kind, cwd, options: kind === 'pi' ? { mode: 'full' } : {} });
        const id = c!.id;
        const page = await attach(id);
        const status = async () => (await request({ op: chat.Op.HostStatus })).hostStatus!.sessions.find((s) => s.kind === kind)!;
        await eventually(
          kind + ' started',
          async () => {
            const s = await status();
            if (s?.state === 'failed' || log.includes('did not start:')) throw Error(kind + ' failed ' + log);
            return !!s?.pid && s.state === 'idle';
          },
          20000,
        );
        const waits = kind === 'kimi' || kind === 'codex';
        const prompt = waits ? 'permission ' + kind + '.forbidden' : 'hold';
        expect(await page.command({ op: 'prompt', clientId: 'first', content: text(prompt) })).toBeUndefined();
        let permission: string | undefined;
        if (waits) permission = (await page.until((e) => e.t === 'permission')).id;
        else await page.until((e) => e.t === 'turn' && e.state === 'start');
        if (kind === 'claude') await eventually('the tool has started', () => toolLaunches() === 1, 10000);
        if (kind === 'pi') {
          void page.command({ op: 'cancel' }).catch(() => {});
          await eventually('Pi is inside cancellation', () => existsSync(join(home, 'cancelling')), 10000);
        }
        const s = await status();
        expect(s.pid).toBeGreaterThan(1);
        expect(s.sessionId).toBeTruthy();
        sessions.set(kind, { id, permission, session: s.sessionId, pid: s.pid! });
      }
      await stop('SIGKILL');
      await start();
      for (const [kind, { id, permission, session, pid }] of sessions) {
        await eventually(
          kind + ' group released',
          () => {
            try {
              process.kill(-pid, 0);
              return false;
            } catch (e) {
              return (e as NodeJS.ErrnoException).code === 'ESRCH';
            }
          },
          10000,
        );
        const { chats } = await request({ op: chat.Op.Chats });
        expect(chats!.find((s) => s.id === id)).toMatchObject({ state: 'sleeping', sessionId: session });
        const page = await attach(id);
        if (permission) {
          expect(await page.until((e) => e.t === 'permission_done')).toMatchObject({
            id: permission,
            by: 'ended',
            outcome: { outcome: 'cancelled' },
          });
          expect(await page.command({ op: 'permission', request: permission, option: 'allow_once' })).toMatchObject({
            code: chat.Code.NotFound,
          });
          expect(existsSync(join(cwd, kind + '.forbidden'))).toBe(false);
        }
        expect(await page.until((e) => e.t === 'turn' && e.state === 'error')).toMatchObject({ error: { code: 'ended' } });
        if (permission) {
          expect(await page.command({ op: 'prompt', content: text('next'), clientId: 'next' })).toBeUndefined();
          await page.until((e) => e.t === 'turn' && e.state === 'end');
          const live = (await request({ op: chat.Op.HostStatus })).hostStatus!.sessions.find((s) => s.kind === kind);
          expect(live?.sessionId).toBe(session);
          expect(live?.pid).not.toBe(pid);
          expect(existsSync(join(cwd, kind + '.forbidden'))).toBe(false);
        }
      }
      expect(toolLaunches()).toBe(1);
    } catch (e) {
      throw new Error(String(e) + '\n' + log, { cause: e });
    } finally {
      await stop('SIGTERM');
    }
  },
  90000,
);
