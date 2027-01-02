// A machine's web service: the files of its working directory (index.html for
// /), with byte ranges, and a WebSocket that greets. On 127.0.0.1:3000, or
// the address of E2E_HTTP_HOST.

import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { basename, join } from 'node:path';

const TYPES: Record<string, string> = { mp4: 'video/mp4' };

const server = createServer((req, res) => {
  const name = basename(new URL(req.url ?? '/', 'http://x').pathname);
  const file = join(process.cwd(), name && existsSync(join(process.cwd(), name)) ? name : 'index.html');
  const body = readFileSync(file);
  const head = { 'Content-Type': TYPES[file.split('.').pop()!] ?? 'text/html; charset=utf-8', 'Cache-Control': 'no-store' };
  const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '');
  if (!range) {
    res.writeHead(200, { ...head, 'Accept-Ranges': 'bytes', 'Content-Length': body.length });
    return void res.end(body);
  }
  const from = Number(range[1]);
  const to = Math.min(range[2] ? Number(range[2]) : Infinity, body.length - 1);
  res.writeHead(206, { ...head, 'Content-Range': `bytes ${from}-${to}/${body.length}`, 'Content-Length': to - from + 1 });
  res.end(body.subarray(from, to + 1));
});
server.on('upgrade', (req, socket) => {
  const accept = createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
  socket.on('error', () => {});
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  socket.write(Buffer.concat([Buffer.from([0x81, 5]), Buffer.from('hello')]));
});
server.listen(3000, process.env.E2E_HTTP_HOST || '127.0.0.1', () => console.log('ready'));
