// A synthetic provider for the opt-in installed CLI tests. Keep all
// credentials and configuration under the test's temporary HOME.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

export function localModel(dir: string) {
  const requests: { authorized: boolean; path: string; body: string }[] = [];
  const token = 'fixture-' + randomUUID();
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      requests.push({ authorized: req.headers.get('authorization') === 'Bearer ' + token, path, body: await req.text() });
      const parts = [
        { delta: { role: 'assistant', content: 'synthetic reply' }, finish_reason: null },
        { delta: {}, finish_reason: 'stop' },
      ].map((choice) => ({
        id: 'chatcmpl-example',
        object: 'chat.completion.chunk',
        created: 1,
        model: 'echo',
        choices: [{ index: 0, ...choice }],
      }));
      return new Response(parts.map((part) => 'data: ' + JSON.stringify(part) + '\n\n').join('') + 'data: [DONE]\n\n', {
        headers: { 'content-type': 'text/event-stream' },
      });
    },
  });
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const save = (name: string, body: unknown) => writeFileSync(join(dir, name), JSON.stringify(body), { mode: 0o600 });
    save('models.json', {
      providers: {
        fixture: {
          baseUrl: 'http://127.0.0.1:' + server.port + '/v1',
          api: 'openai-completions',
          authHeader: true,
          models: [{ id: 'echo' }],
        },
      },
    });
    save('auth.json', { fixture: { type: 'api_key', key: token } });
    save('settings.json', { defaultProvider: 'fixture', defaultModel: 'echo', retry: { enabled: false } });
    return { requests, token, close: () => server.stop(true) };
  } catch (e) {
    void server.stop(true);
    throw e;
  }
}
