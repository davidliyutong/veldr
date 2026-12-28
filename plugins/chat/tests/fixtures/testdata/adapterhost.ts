// A real host and the four adapters. Every executable is a scripted peer.
// Nothing resolves a subscription CLI or inherits provider credentials.
import { join } from 'node:path';
import { chatSpec, Adapter } from '../../../../../backend/shared/agents/kinds.ts';
import { clampHostSettings } from '../../../../../backend/shared/proto/chatproto/index.ts';
import { serveHost } from '../../../machine/host/host.ts';
import { acpAdapter } from '../../../machine/acp/adapter.ts';
import { claudeAdapter } from '../../../machine/claude/adapter.ts';
import { codexAdapter } from '../../../machine/codex/adapter.ts';
import { piAdapter } from '../../../machine/pi/adapter.ts';
import type { SdkModule } from '../../../machine/claude/load.ts';

const [base, run] = process.argv.slice(2);
if (!base || !run || process.env.HOME !== base || !base.startsWith('/tmp/hie-chat-')) throw Error('isolated host required');
const root = join(import.meta.dir, '../../../../..');
const fake: Record<string, string> = {
  claude: join(root, 'plugins/chat/machine/__tests__/claude/testdata/fakeclaude.ts'),
  codex: join(root, 'e2e/fakes/codex.ts'),
  kimi: join(root, 'e2e/fakes/acp.ts'),
  pi: join(base, 'pi.ts'),
};
const env = {
  HOME: base,
  PATH: '/usr/bin:/bin',
  SHELL: '/bin/sh',
  CI: '1',
  FAKE_CLAUDE_SCRIPT: join(base, 'script.json'),
  FAKE_CLAUDE_LOG: join(base, 'claude.log'),
  PI_TEST_ABORT_MARKER: join(base, 'cancelling'),
  PI_OFFLINE: '1',
  PI_SKIP_VERSION_CHECK: '1',
  PI_CODING_AGENT_DIR: join(base, 'pi'),
};
const stop = new AbortController();
process.once('SIGTERM', () => stop.abort());
await serveHost({
  base,
  run,
  hostEnv: env,
  environ: async () => env,
  logger: console.error,
  signal: stop.signal,
  client: { name: 'test', version: '1' },
  settings: clampHostSettings({ allowFull: true }),
  adapters: {
    [Adapter.ACP]: acpAdapter(),
    [Adapter.Claude]: claudeAdapter({
      sdk: { load: () => import('../../../../../backend/shared/testdata/vendor/claude.ts') as Promise<SdkModule> },
      timing: { titles: [] },
    }),
    [Adapter.Codex]: codexAdapter({ timing: { usageEvery: 0 } }),
    [Adapter.Pi]: piAdapter(base),
  },
  spec(kind) {
    const spec = chatSpec(kind);
    if (!spec || !Object.hasOwn(fake, kind)) return;
    return { ...spec, argv: [process.execPath, fake[kind]!, ...spec.argv.slice(1)] };
  },
});
