import { describe, expect, test } from 'bun:test';
import { runLocalDebugFlow } from '../local/client';
import { startLocalCloudServer } from '../local/server';

describe('Local debug signaling server & client full end-to-end flow', () => {
  test('exercises OTP, device-code, Hub publish, QR pairing PoP, push relay, WS SDP/ICE, lease renewal, and cloud revoke', async () => {
    const server = await startLocalCloudServer({
      hostname: '127.0.0.1',
      port: 0,
      dbPath: ':memory:',
      enableDebugEndpoints: false,
    });

    try {
      const summary = await runLocalDebugFlow({
        baseUrl: server.url,
        wsBaseUrl: server.wsUrl,
        async getLastOtp(email) {
          const found = [...server.capturedEmails].reverse().find((e) => e.email === email);
          if (!found) throw new Error(`OTP not captured for ${email}`);
          return found.code;
        },
      });

      expect(summary.sdpOfferRelayed).toBe(true);
      expect(summary.sdpAnswerRelayed).toBe(true);
      expect(summary.iceRelayedCount).toBe(2);
      expect(summary.leaseRenewedCount).toBe(1);
      expect(summary.pushDelivered).toBe(true);
      expect(summary.pushDeduplicated).toBe(true);
      expect(summary.revokedClosedCode).toBe(4003);
      expect(summary.revokedTicketRejected).toBe(true);
      expect(summary.revokedLeaseRejected).toBe(true);
      expect(summary.revokedPushRejected).toBe(true);

      // Verify exactly ONE encrypted RFC 8291 push was delivered (duplicate eventId suppressed)
      await server.flushPushQueue();
      expect(server.capturedPushes).toHaveLength(1);
      expect(server.capturedPushes[0]!.headers['content-encoding']).toBe('aes128gcm');
      expect(server.capturedPushes[0]!.headers.authorization).toMatch(/^vapid t=.+, k=.+$/);
    } finally {
      await server.close();
    }
  });
});
