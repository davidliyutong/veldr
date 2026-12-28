// Isolated installed core and one noninteractive shell. A passive observer
// never returns credit. A second viewer must still see the tail before exit.
import { replace } from './workspace.ts';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { smokeDesktop, type DesktopProbe } from '../../backend/scripts/desktop-smoke.ts';
import { decodeFrame, encodeFrame, FrameKind } from '../../packages/hub-contract/src/terminal.ts';

export const check: DesktopProbe = async (home, _http, signal, connect, core) => {
  const file = join(home, 'fixture');
  const payload = 'z'.repeat((256 << 10) + 113);
  writeFileSync(file, payload);
  const done = Promise.withResolvers<void>();
  const timeout = AbortSignal.any([signal, AbortSignal.timeout(45_000)]);
  timeout.addEventListener('abort', () => done.reject(Error('terminal timed out')), { once: true });
  let started = false,
    stream = 0,
    observer = 0,
    typed = false,
    rebound = false,
    pendingExtra = false,
    extra = 0,
    text = '',
    address = '';
  const send = (body: object) => channel.send(JSON.stringify(body));
  const input = (id: number, line: string) => channel.send(encodeFrame(id, FrameKind.Data, Buffer.from(line + '\n')));
  const attach = (rid: number, observe: boolean) => send({ t: 'attach', rid, m: 'local', terminal: address, cols: 80, rows: 24, observe });
  const channel = connect('/api/v1/term', {
    open() {
      send({ t: 'sub', m: 'local' });
    },
    close(code, reason) {
      done.reject(Error(`terminal link closed (${code}): ${reason}`));
    },
    message(raw) {
      try {
        if (typeof raw !== 'string') {
          const frame = decodeFrame(raw);
          assert.ok(frame);
          if (frame.stream === observer || frame.stream === extra) return;
          assert.equal(frame.stream, stream);
          if (frame.kind === FrameKind.Resize) return;
          text += Buffer.from(frame.payload).toString('utf8');
          send({ t: 'ack', s: stream, n: frame.payload.byteLength });
          if (text.includes('READY') && !typed) {
            typed = true;
            if (process.argv.includes('--replace')) void replace(core).catch(done.reject);
            else input(stream, 'accepted');
          }
          return;
        }
        const m = JSON.parse(raw);
        if (m.error) throw Error(JSON.stringify(m.error));
        if (m.t === 'recovered') {
          assert.deepEqual([...m.viewers].sort(), [stream, observer].sort());
          rebound = true;
          send({ t: 'sub', m: 'local' });
        } else if (m.t === 'backend' && m.state === 'ready' && rebound && !pendingExtra) {
          pendingExtra = true;
          send({ t: 'focus', s: stream, focused: true });
          send({ t: 'resize', s: stream, cols: 93, rows: 29 });
          send({ t: 'call', rid: 4, m: 'local', method: 'terminal.get', params: { terminal: address } });
        } else if (m.t === 'res' && m.rid === 4) {
          assert.ok(m.result);
          attach(5, true);
        } else if (m.t === 'attached' && m.rid === 5) {
          assert.ok(m.s > stream);
          extra = m.s;
          send({ t: 'detach', s: extra });
          input(stream, 'accepted');
        } else if (m.t === 'backend' && m.state === 'ready' && !started) {
          started = true;
          send({
            t: 'call',
            rid: 1,
            m: 'local',
            method: 'terminal.run',
            params: {
              argv: [
                '/bin/sh',
                '-c',
                'printf "READY\\n"; read line; stty size; cat "$1"; printf "\\nTAIL-%s\\n" "$line"; exit 23',
                'probe',
                file,
              ],
              cwd: home,
            },
          });
        } else if (m.t === 'res' && m.rid === 1) {
          address = m.result.address;
          assert.ok(address, 'missing run address');
          attach(2, true);
        } else if (m.t === 'attached' && m.rid === 2) {
          observer = m.s;
          input(observer, 'forbidden');
          attach(3, false);
        } else if (m.t === 'attached' && m.rid === 3) {
          stream = m.s;
        } else if (m.t === 'closed' && m.s === stream) {
          if (process.argv.includes('--replace')) {
            assert.ok(rebound && extra > 0, 'control route was not restored');
            assert.ok(text.includes('29 93'), 'resize lost: ' + text.slice(0, 150));
          }
          assert.ok(text.includes(payload), 'partial terminal output');
          assert.ok(text.includes('TAIL-accepted'), 'lost exit tail or observer input accepted');
          assert.equal(m.exit_code, 23);
          console.log(JSON.stringify({ viewer: true, observe: true, tail: true, exit: m.exit_code, bytes: payload.length }));
          done.resolve();
        }
      } catch (error) {
        done.reject(error);
      }
    },
  });
  try {
    await done.promise;
    const { traffic } = await core.report();
    assert.equal(traffic.workspaceBinary, 0);
    assert.equal(traffic.viewerInput, 9);
    assert.ok(traffic.viewerOutput! >= payload.length);
    console.log(JSON.stringify(traffic));
  } finally {
    channel.close();
  }
};
if (import.meta.main) {
  if (!process.argv[2]) throw Error('missing core');
  await smokeDesktop(process.argv[2], undefined, check);
}
