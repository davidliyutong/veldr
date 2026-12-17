// Explicit developer entry for one isolated test desktop or synthetic
// Playground. Neither mode can attach to an existing window.
import { parseArgs } from 'node:util';
import { launchPlayground } from './harness/playgroundInspection.ts';
import { launchInspection } from '../plugins/inspection/tests/harness/inspection.ts';
import { inspectionMcp } from '../plugins/inspection/tests/harness/inspectionMcp.ts';

function options() {
  const { values } = parseArgs({
    options: {
      mcp: { type: 'boolean' },
      playground: { type: 'boolean' },
      capture: { type: 'boolean' },
      interact: { type: 'boolean' },
      scene: { type: 'string' },
      case: { type: 'string' },
      action: { type: 'string' },
    },
  });
  if (!values.playground && ((values.capture && values.mcp) || Object.keys(values).some((name) => name !== 'mcp' && name !== 'capture')))
    throw Error('Wrong target');
  if (values.action !== undefined && (values.mcp || !values.interact || !['focus', 'expand', 'collapse'].includes(values.action)))
    throw Error('Invalid action');
  return values;
}
const args = (() => {
  try {
    return options();
  } catch {
    process.stderr.write(
      'Usage: inspect [--mcp | --capture] or inspect --playground [--mcp] [--case ID] [--scene ID] [--capture] [--interact [--action focus|expand|collapse]]\n',
    );
    process.exit(2);
  }
})();
let stopped = false;
let cancel: (() => void) | undefined;
const stop = () => {
  stopped = true;
  cancel?.();
  process.stdin.destroy();
};
for (const event of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) process.once(event, stop);
const send = (value: unknown) =>
  new Promise<void>((resolve, reject) => {
    process.stdout.write(JSON.stringify(value) + '\n', (e) => (e ? reject(e) : resolve()));
  });

async function run() {
  const fixture = args.playground
    ? await launchPlayground({ capture: args.capture, interact: args.interact, scene: args.scene, fixture: args.case })
    : await launchInspection();
  if ('revoke' in fixture) cancel = fixture.revoke;
  if (stopped) return fixture.close();
  const timer = setTimeout(() => {
    stop();
    void fixture.close().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  }, 60_000);
  try {
    if (!args.mcp) {
      const list = await fixture.request({ op: 'window.list' });
      if (!list.ok || !('windows' in list)) throw new Error('unavailable');
      let result;
      if ('mcp' in fixture) {
        const target = list.windows[0]!;
        const state = await fixture.request({ op: args.interact ? 'sample.' + (args.action ?? 'expand') : 'sample.read', ...target });
        if (args.capture && state.ok && 'target' in state) {
          const capture = await fixture.request({ op: 'sample.capture', ...state.target });
          result = capture.ok ? { ...capture, actionMs: state.elapsedMs } : capture;
        } else result = state;
      } else if (args.capture) result = await fixture.capture(list.windows[0]!);
      else result = await fixture.request({ op: 'layout.read', ...list.windows[0] });
      if (!stopped) await send(result);
      if (!result.ok) process.exitCode = 1;
      return;
    }
    const handle = 'mcp' in fixture ? fixture.mcp : inspectionMcp(fixture.request);
    process.stdin.setEncoding('utf8');
    let pending = '';
    let calls = 0;
    for await (const chunk of process.stdin) {
      pending += chunk;
      for (let end = pending.indexOf('\n'); end >= 0; end = pending.indexOf('\n')) {
        if (end > 8192 || ++calls > 128) return;
        const line = pending.slice(0, end);
        pending = pending.slice(end + 1);
        let msg: unknown;
        try {
          msg = JSON.parse(line);
        } catch {
          await send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
          continue;
        }
        const response = await handle(msg);
        if (!stopped && response) await send(response);
      }
      if (pending.length > 8192) return;
    }
  } finally {
    clearTimeout(timer);
    await fixture.close();
  }
}
try {
  await run();
} catch {
  process.stderr.write(
    args.playground
      ? 'Playground unavailable. Check the sample, web dependencies and local Chromium installation.\n'
      : 'Isolated inspection unavailable. Build the local E2E fixture first.\n',
  );
  process.exitCode = 1;
}
