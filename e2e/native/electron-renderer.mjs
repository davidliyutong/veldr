import { ipcRenderer } from 'electron';
import { installPortSocket } from '../../packages/desktop-contract/src/portSocket.ts';
import { creditFrame, decodeFrame, encodeFrame, FrameKind } from '../../packages/hub-contract/src/terminal.ts';

async function transfer(path) {
  const config = await fetch('/api/backend/config');
  if (!config.ok) throw Error('desktop control: ' + config.status);
  await config.json();
  const bytes = new Uint8Array((4 << 20) + 43);
  for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 17 + (i >> 16)) % 251;
  const digest = async (data) =>
    Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', data)), (v) => v.toString(16).padStart(2, '0')).join('');
  const query = '?' + new URLSearchParams({ path });
  const upload = await fetch('/api/m/local/p/files/upload' + query, { method: 'POST', body: new Blob([bytes]) });
  if (!upload.ok) throw Error('browser upload: ' + upload.status);
  await upload.json();
  const response = await fetch('/api/m/local/file' + query);
  if (!response.ok) throw Error('browser download: ' + response.status);
  const saved = await response.arrayBuffer();
  const sha256 = await digest(saved);
  if ((await digest(bytes)) !== sha256) throw Error('browser digest mismatch');
  return { fileBytes: saved.byteLength, sha256 };
}

ipcRenderer.once('attach', ({ ports }, { path }) => {
  const file = transfer(path);
  globalThis.desktopChannels = { open: () => 'test' };
  const Socket = installPortSocket(false);
  const socket = new Socket('wss://localhost/api/v1/term');
  socket.binaryType = 'arraybuffer';
  let stream,
    started = false,
    answered = false,
    done = false,
    text = '';
  const send = (value) => socket.send(JSON.stringify(value));
  const finish = (value) => {
    if (done) return;
    done = true;
    file.then(
      (stats) => ipcRenderer.send('result', { ...value, ...stats }),
      (err) => ipcRenderer.send('result', { error: String(err) }),
    );
  };
  file.catch((err) => finish({ error: String(err) }));
  socket.onopen = () => send({ t: 'sub', m: 'local' });
  socket.onclose = () => finish({ error: 'terminal disconnected before tail' });
  socket.onmessage = ({ data }) => {
    try {
      if (typeof data !== 'string') {
        const frame = decodeFrame(new Uint8Array(data));
        if (!frame || frame.stream !== stream) throw Error('invalid viewer stream');
        if (frame.kind === FrameKind.Resize) return;
        text += new TextDecoder().decode(frame.payload);
        socket.send(creditFrame(stream, frame.payload.byteLength));
        if (text.includes('READY') && !answered) {
          answered = true;
          socket.send(encodeFrame(stream, FrameKind.Data, new TextEncoder().encode('accepted\n')));
        }
        return;
      }
      const m = JSON.parse(data);
      if (m.error) throw Error(m.error.code);
      if (m.t === 'backend' && m.state === 'ready' && !started) {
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
              'stty -echo; printf "READY\\n"; read line; printf "%0262311d" 0; printf "\\nTAIL-%s\\n" "$line"; exit 23',
            ],
            cwd: '/tmp',
          },
        });
      } else if (m.t === 'res' && m.rid === 1) {
        send({ t: 'attach', rid: 2, m: 'local', terminal: m.result.address, cols: 80, rows: 24, observe: false });
      } else if (m.t === 'attached' && m.rid === 2) stream = m.s;
      else if (m.t === 'closed' && m.s === stream) {
        if (m.exit_code !== 23 || !text.includes('TAIL-accepted') || !text.includes('0'.repeat(262311)))
          throw Error('missing output or exit');
        finish(socket._stats);
      }
    } catch (e) {
      finish({ error: String(e) });
    }
  };
  dispatchEvent(new MessageEvent('message', { origin: location.origin, data: { desktopChannelPort: 'test' }, ports }));
});
