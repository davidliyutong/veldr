import { expect, test } from 'bun:test';
import { credentialedRequest } from './credentialed-http.ts';

test('credentialed requests never accept redirected content, including a transport that followed a redirect', async () => {
  const signal = new AbortController().signal;
  let sends = 0;
  let discarded = 0;
  const url = 'https://example.invalid/service';
  for (const purpose of ['model', 'cloud-control', 'cloud-relay', 'usage', 'renewal'] as const) {
    const manual = purpose === 'usage' || purpose === 'renewal';
    const modes: unknown[] = [];
    for (const followed of [false, true]) {
      const call = credentialedRequest(
        purpose,
        async (_, init) => {
          sends++;
          modes.push(init.redirect);
          const res = new Response(
            new ReadableStream({
              cancel() {
                discarded++;
              },
            }),
            { status: followed ? 200 : 302 },
          );
          if (followed) Object.defineProperty(res, 'redirected', { value: true });
          return res;
        },
        url,
        { method: 'POST' },
        signal,
      );
      if (manual && !followed) {
        const res = await call;
        expect(res.status).toBe(302);
        expect(await res.text()).toBe('');
      } else await expect(call).rejects.toThrow('Redirect refused');
    }
    expect(modes).toEqual(Array(2).fill(manual ? 'manual' : 'error'));
  }
  await expect(
    credentialedRequest(
      'unknown' as never,
      async () => {
        sends++;
        return new Response();
      },
      url,
      {},
      signal,
    ),
  ).rejects.toThrow('Unknown request purpose');
  expect(sends).toBe(10);
  expect(discarded).toBe(10);
});
