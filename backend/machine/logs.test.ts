import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { duplexPair } from 'node:stream';
import { Reader } from '#shared/lib/streamio.ts';
import { Op, readLine, type Header, type Reply } from '#shared/proto/agentproto/index.ts';
import { extended } from '#shared/testdata/extended.ts';
import { tempDir } from '#shared/testdata/tempdir.ts';
import { MAX_LOG_READ_BYTES, serveLogs } from './logs.ts';

async function callLogs(h: Header, logPaths: readonly string[]): Promise<Reply> {
  const [a, b] = duplexPair();
  const readerA = new Reader(a);
  const readerB = new Reader(b);
  const srv = serveLogs({ stream: b, reader: readerB }, h, logPaths);
  const rep = await readLine<Reply>(readerA);
  await srv;
  readerA.release();
  readerB.release();
  a.destroy();
  b.destroy();
  return rep;
}

describe('machine Op.Logs (serveLogs)', () => {
  test('reads allowlisted log tail capped at 64 KiB, preserves UTF-8 boundary, and redacts secrets on the machine side', async () => {
    const dir = tempDir('machine-logs-');
    const nodeLog = join(dir, 'node.log');
    const chatLog = join(dir, 'chat-host.log');
    const bigPrefix = '中'.repeat(30_000); // 90,000 bytes > 64 KiB
    const tailSecret = '\n2026-12-12 token Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signaturevalue1234567890\nline2\n';
    writeFileSync(nodeLog, bigPrefix + tailSecret, 'utf8');
    writeFileSync(chatLog, 'chat host ok\n', 'utf8');

    const rep = await callLogs({ op: Op.Logs, max_bytes: 1024 * 1024 }, [nodeLog, chatLog]);
    expect(rep.ok).toBe(true);
    expect(rep.logs?.sources).toEqual(['chat-host.log', 'node.log']);
    expect(rep.logs?.name).toBe('node.log');
    expect(rep.logs?.truncated).toBe(true);
    expect(Buffer.byteLength(rep.logs!.text, 'utf8')).toBeLessThanOrEqual(MAX_LOG_READ_BYTES);
    expect(rep.logs!.text).not.toContain('\uFFFD');
    expect(rep.logs!.text).not.toContain('eyJhbGciOiJIUzI1NiJ9');
    expect(rep.logs!.text).toContain('[key]');
    expect(rep.logs!.text).toContain('line2');

    // Selecting a secondary allowlisted log works.
    const chatRep = await callLogs({ op: Op.Logs, log: 'chat-host.log' }, [nodeLog, chatLog]);
    expect(chatRep.ok).toBe(true);
    expect(chatRep.logs?.name).toBe('chat-host.log');
    expect(chatRep.logs?.text).toBe('chat host ok\n');
    expect(chatRep.logs?.truncated).toBe(false);
  });

  test('refuses path traversal, unknown log names, and symlinks', async () => {
    const dir = tempDir('machine-logs-sec-');
    const real = join(dir, 'secret.txt');
    const link = join(dir, 'node.log');
    writeFileSync(real, 'top secret', 'utf8');
    symlinkSync(real, link);

    for (const bad of ['../etc/passwd', '/etc/passwd', 'other.log', 'a/node.log']) {
      const rep = await callLogs({ op: Op.Logs, log: bad }, [link]);
      expect(rep.ok).toBe(false);
      expect(rep.code).toBe('not_found');
    }

    // Symlink target is refused via O_NOFOLLOW.
    const symRep = await callLogs({ op: Op.Logs, log: 'node.log' }, [link]);
    expect(symRep.ok).toBe(false);
  });

  test('missing allowlisted log file returns empty text cleanly', async () => {
    const dir = tempDir('machine-logs-empty-');
    const rep = await callLogs({ op: Op.Logs, log: 'node.log' }, [join(dir, 'node.log')]);
    expect(rep.ok).toBe(true);
    expect(rep.logs).toEqual({ sources: ['node.log'], name: 'node.log', text: '', truncated: false });
  });

  extended('refuses a FIFO at an allowlisted log path without blocking (O_NONBLOCK)', async () => {
    if (process.platform === 'win32') return;
    const dir = tempDir('machine-logs-fifo-');
    const fifo = join(dir, 'node.log');
    execFileSync('mkfifo', [fifo]);
    const t0 = performance.now();
    const rep = await callLogs({ op: Op.Logs, log: 'node.log' }, [fifo]);
    expect(performance.now() - t0).toBeLessThan(1000);
    expect(rep.ok).toBe(false);
  });
});
