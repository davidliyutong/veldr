import { describe, expect, test } from 'bun:test';
import { X509Certificate } from 'node:crypto';
import { WebSocket } from 'ws';

import { computeSpkiSha256, formatSpkiPin, generateSelfSignedCert, parseSpkiPin, verifyPeerCertSpki } from './cert.ts';
import { isSinglePipe, MIN_MAX_MESSAGE, type Transport } from './transport.ts';
import { connectWssTransport, WssEndpointServer, WssTransportError } from './wss.ts';

describe('cert & SPKI pinning helpers', () => {
  test('generates valid X.509 v3 self-signed cert and parses multiple pin formats', () => {
    const gen = generateSelfSignedCert({ commonName: 'test-hub', dnsNames: ['localhost'], ipAddresses: ['127.0.0.1'] });
    const x509 = new X509Certificate(gen.certPem);
    expect(x509.subject).toContain('CN=test-hub');

    const computed = computeSpkiSha256(x509);
    expect(computed.equals(gen.spkiSha256)).toBe(true);
    expect(formatSpkiPin(computed)).toBe(gen.spkiPin);

    // Supports sha256/<b64>, sha256:<hex>, raw hex, base64url, and raw Uint8Array.
    const hex = computed.toString('hex');
    const b64url = computed.toString('base64').replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
    expect(parseSpkiPin(gen.spkiPin).equals(computed)).toBe(true);
    expect(parseSpkiPin(`sha256:${hex}`).equals(computed)).toBe(true);
    expect(parseSpkiPin(hex).equals(computed)).toBe(true);
    expect(parseSpkiPin(b64url).equals(computed)).toBe(true);
    expect(parseSpkiPin(new Uint8Array(computed)).equals(computed)).toBe(true);
    expect(() => parseSpkiPin('not-a-valid-pin')).toThrow();
  });

  test('verifyPeerCertSpki checks pin match, mismatch, missing cert, and expiry', () => {
    const good = generateSelfSignedCert();
    const other = generateSelfSignedCert();
    const expired = generateSelfSignedCert({
      notBefore: new Date(Date.now() - 10 * 86_400_000),
      notAfter: new Date(Date.now() - 86_400_000),
    });

    expect(verifyPeerCertSpki(good.certDer, good.spkiPin).ok).toBe(true);
    expect(verifyPeerCertSpki(good.certDer, other.spkiPin)).toMatchObject({ ok: false, code: 'tls_pin_mismatch' });
    expect(verifyPeerCertSpki(undefined, good.spkiPin)).toMatchObject({ ok: false, code: 'tls_cert_missing' });
    expect(verifyPeerCertSpki(expired.certDer, expired.spkiPin)).toMatchObject({ ok: false, code: 'tls_cert_expired' });
    expect(verifyPeerCertSpki(expired.certDer, expired.spkiPin, { ignoreDates: true }).ok).toBe(true);
  });
});

describe('WSS direct endpoint server & client', () => {
  test('server refuses to start unless explicitly enabled', async () => {
    const server = new WssEndpointServer({
      enabled: false,
      tls: { mode: 'self-signed' },
    });
    expect(server.isEnabled).toBe(false);
    await expect(server.start()).rejects.toMatchObject({
      name: 'WssTransportError',
      code: 'wss_disabled',
    });
    expect(server.isListening).toBe(false);
  });

  test('client rejects plaintext ws:// URLs', async () => {
    const cert = generateSelfSignedCert();
    await expect(
      connectWssTransport({
        url: 'ws://127.0.0.1:9999/hublink',
        tls: { mode: 'pinned', pinnedSpkiSha256: cert.spkiPin },
      }),
    ).rejects.toMatchObject({
      name: 'WssTransportError',
      code: 'insecure_scheme',
    });
  });

  test('accepts matching QR-pinned self-signed SPKI and transfers 64 KiB binary frames', async () => {
    const serverTransports: Transport[] = [];
    const server = new WssEndpointServer({
      enabled: true,
      tls: { mode: 'self-signed' },
      onConnection: (t) => {
        serverTransports.push(t);
        t.lanes.control.onMessage((msg) => {
          t.lanes.control.send(msg);
        });
      },
    });

    const { url, spkiPin } = await server.start();
    expect(spkiPin).toBeDefined();

    try {
      const client = await connectWssTransport({
        url,
        tls: { mode: 'pinned', pinnedSpkiSha256: spkiPin! },
        maxMessage: MIN_MAX_MESSAGE,
      });

      expect(client.kind).toBe('wss');
      expect(isSinglePipe(client)).toBe(true);
      expect(client.maxMessage).toBe(MIN_MAX_MESSAGE);

      const payload64K = Buffer.alloc(MIN_MAX_MESSAGE, 0x42);
      const echoed = new Promise<Uint8Array>((resolve) => {
        client.lanes.control.onMessage((msg) => resolve(msg));
      });
      expect(client.lanes.bulk.send(payload64K)).toBe(true);
      const got = await echoed;
      expect(Buffer.from(got).equals(payload64K)).toBe(true);

      // Oversized message throws locally.
      expect(() => client.lanes.control.send(new Uint8Array(MIN_MAX_MESSAGE + 1))).toThrow(WssTransportError);

      client.close('test_done');
      expect(serverTransports.length).toBe(1);
    } finally {
      await server.close();
    }
  });

  test('rejects mismatched SPKI pin BEFORE sending HTTP Upgrade to the server', async () => {
    let serverUpgradeCount = 0;
    const server = new WssEndpointServer({
      enabled: true,
      tls: { mode: 'self-signed' },
      onConnection: () => {
        serverUpgradeCount++;
      },
    });
    const wrongCert = generateSelfSignedCert();
    const { url } = await server.start();

    try {
      await expect(
        connectWssTransport({
          url,
          tls: { mode: 'pinned', pinnedSpkiSha256: wrongCert.spkiPin },
        }),
      ).rejects.toMatchObject({
        name: 'WssTransportError',
        code: 'tls_pin_mismatch',
      });
      // Give the event loop a turn before closing; no upgrade ever arrived.
      await new Promise((r) => setTimeout(r, 0));
      expect(serverUpgradeCount).toBe(0);
    } finally {
      await server.close();
    }
    expect(serverUpgradeCount).toBe(0);
  });

  test('rejects expired self-signed cert even when SPKI pin matches', async () => {
    const expired = generateSelfSignedCert({
      notBefore: new Date(Date.now() - 10 * 86_400_000),
      notAfter: new Date(Date.now() - 86_400_000),
    });
    const server = new WssEndpointServer({
      enabled: true,
      tls: { mode: 'provided', cert: expired.certPem, key: expired.keyPem },
    });
    const { url } = await server.start();

    try {
      await expect(
        connectWssTransport({
          url,
          tls: { mode: 'pinned', pinnedSpkiSha256: expired.spkiPin },
        }),
      ).rejects.toMatchObject({
        name: 'WssTransportError',
        code: 'tls_cert_expired',
      });
    } finally {
      await server.close();
    }
  });

  test('supports system/CA-trusted cert mode and optional checkServerIdentity SPKI pin', async () => {
    const cert = generateSelfSignedCert({
      commonName: 'localhost',
      dnsNames: ['localhost'],
      ipAddresses: ['127.0.0.1'],
    });
    const otherCert = generateSelfSignedCert();
    const server = new WssEndpointServer({
      enabled: true,
      host: '127.0.0.1',
      tls: { mode: 'provided', cert: cert.certPem, key: cert.keyPem },
      onConnection: (t) => {
        t.lanes.control.onMessage((m) => t.lanes.control.send(m));
      },
    });
    // Dial the bound address directly while verifying the certificate's DNS name.
    const { url } = await server.start();
    const system = { mode: 'system', servername: 'localhost' } as const;

    try {
      // Untrusted self-signed cert without CA fails system verification.
      await expect(
        connectWssTransport({
          url,
          tls: system,
        }),
      ).rejects.toMatchObject({ code: 'connect_failed' });

      // Trusted via explicit CA + matching hostname succeeds.
      const client = await connectWssTransport({
        url,
        tls: { ...system, ca: cert.certPem, pinnedSpkiSha256: cert.spkiPin },
      });
      const echoed = new Promise<string>((resolve) => {
        client.lanes.control.onMessage((m) => resolve(Buffer.from(m).toString('utf8')));
      });
      client.lanes.control.send(Buffer.from('system-ca-ok'));
      expect(await echoed).toBe('system-ca-ok');
      client.close();

      // Trusted CA but mismatched SPKI pin fails inside checkServerIdentity.
      await expect(
        connectWssTransport({
          url,
          tls: { ...system, ca: cert.certPem, pinnedSpkiSha256: otherCert.spkiPin },
        }),
      ).rejects.toMatchObject({
        name: 'WssTransportError',
        code: 'tls_pin_mismatch',
      });
    } finally {
      await server.close();
    }
  });

  test('enforces path, maxConnections, binary-only frames, and backpressure drain', async () => {
    let closedCount = 0;
    const bothAccepted = Promise.withResolvers<void>();
    const bothClosed = Promise.withResolvers<void>();
    const server = new WssEndpointServer({
      enabled: true,
      path: '/hublink',
      maxConnections: 2,
      tls: { mode: 'self-signed' },
      onConnection: (t) => {
        if (server.activeConnectionCount === 2) bothAccepted.resolve();
        t.lanes.control.onMessage(() => {});
        t.onClose(() => {
          if (++closedCount === 2) bothClosed.resolve();
        });
      },
    });
    const { url, port, spkiPin } = await server.start();

    try {
      // Wrong path gets 404.
      await expect(
        connectWssTransport({
          url: `wss://127.0.0.1:${port}/other`,
          tls: { mode: 'pinned', pinnedSpkiSha256: spkiPin! },
        }),
      ).rejects.toMatchObject({ code: 'connect_failed' });

      const c1 = await connectWssTransport({
        url,
        tls: { mode: 'pinned', pinnedSpkiSha256: spkiPin! },
        highWaterMark: 1, // Force immediate backpressure on any write
        lowWaterMark: 0,
      });
      const c2 = await connectWssTransport({
        url,
        tls: { mode: 'pinned', pinnedSpkiSha256: spkiPin! },
      });
      await bothAccepted.promise;
      expect(server.activeConnectionCount).toBe(2);

      // 3rd connection exceeds maxConnections (503).
      await expect(
        connectWssTransport({
          url,
          tls: { mode: 'pinned', pinnedSpkiSha256: spkiPin! },
        }),
      ).rejects.toMatchObject({ code: 'connect_failed' });

      // Backpressure + drain on c1 with tight watermark.
      let drained = false;
      const drainP = new Promise<void>((resolve) => {
        c1.lanes.bulk.onDrain(() => {
          drained = true;
          resolve();
        });
      });
      // Send a burst until highWaterMark trips, then await drain.
      let hitBackpressure = false;
      const chunk = Buffer.alloc(32 * 1024, 0x55);
      for (let i = 0; i < 16; i++) {
        if (!c1.lanes.bulk.send(chunk)) {
          hitBackpressure = true;
          break;
        }
      }
      if (hitBackpressure) {
        await drainP;
        expect(drained).toBe(true);
      }

      c1.close();
      c2.close();
      await bothClosed.promise;
      expect(server.activeConnectionCount).toBe(0);

      // Text frames are rejected by the server with protocol error 1003.
      const closedCode = await new Promise<number>((resolve, reject) => {
        const rawWs = new WebSocket(url, { rejectUnauthorized: false });
        rawWs.once('open', () => rawWs.send('plaintext-not-allowed'));
        rawWs.once('close', (code) => resolve(code));
        rawWs.once('error', reject);
      });
      expect(closedCode).toBe(1003);
    } finally {
      await server.close();
    }
  });
});
