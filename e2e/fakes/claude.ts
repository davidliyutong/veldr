// A fixed Claude Code stand-in for the documentation screenshot generator.
// It writes the process and transcript records the detector and the agent's
// preview read (a session of a fixed id: a prompt, tool calls with their
// results, Markdown, and an edit under way), shows a working screen until
// ./block exists, then waits at a permission prompt.

import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const id = '00000000-0000-4000-8000-000000000042';
const cwd = process.cwd();
const home = process.env.HOME!;
const escaped = cwd.replaceAll(/[^A-Za-z0-9]/g, '-');
const sessions = join(home, '.claude', 'sessions');
const project = join(home, '.claude', 'projects', escaped);
mkdirSync(sessions, { recursive: true });
mkdirSync(project, { recursive: true });

// The transcript, in Claude Code's lines (spec/vectors/transcript), with
// fixed ids and times.
const lines: string[] = [];
const start = Date.parse('2026-11-26T11:42:00.000Z');
let parent: string | null = null;
function line(entry: Record<string, unknown>) {
  const uuid = `00000000-0000-4000-8000-${String(100 + lines.length).padStart(12, '0')}`;
  const timestamp = new Date(start + lines.length * 4000).toISOString();
  lines.push(
    JSON.stringify({
      parentUuid: parent,
      isSidechain: false,
      userType: 'external',
      entrypoint: 'cli',
      cwd,
      sessionId: id,
      version: '2.1.330',
      gitBranch: 'main',
      ...entry,
      uuid,
      timestamp,
    }),
  );
  parent = uuid;
}
const prompt = (text: string) =>
  line({ type: 'user', message: { role: 'user', content: text }, origin: { kind: 'human' }, promptSource: 'typed' });
const assistant = (message: string, content: Record<string, unknown>, stop = 'tool_use') =>
  line({
    type: 'assistant',
    message: {
      model: 'claude-opus-5-5',
      id: message,
      type: 'message',
      role: 'assistant',
      content: [content],
      stop_reason: stop,
      usage: { input_tokens: 1200, output_tokens: 180 },
    },
  });
const result = (tool: string, content: string) =>
  line({ type: 'user', message: { role: 'user', content: [{ tool_use_id: tool, type: 'tool_result', content, is_error: false }] } });

// Relative, so that the images show no temporary directory.
const train = 'train.py';
prompt('Review training stability');
assistant('msg_demo_01', { type: 'text', text: 'I’ll read the training loop, then run the smoke test.' });
assistant('msg_demo_01', { type: 'tool_use', id: 'toolu_demo_01', name: 'Read', input: { file_path: train } });
result(
  'toolu_demo_01',
  'def train(steps: int = 400):\n    history: list[Metrics] = []\n    for step in range(steps):\n        loss = 2.0 + 1.6 * (0.985 ** step)',
);
assistant('msg_demo_02', {
  type: 'tool_use',
  id: 'toolu_demo_02',
  name: 'Bash',
  input: { command: 'python train.py | tail -3', description: 'Run the 400-step smoke test' },
});
result('toolu_demo_02', 'step=370 loss=2.0058 lr=3.0e-4\nstep=380 loss=2.0050 lr=3.0e-4\nstep=390 loss=2.0043 lr=3.0e-4');
assistant('msg_demo_03', {
  type: 'text',
  text: [
    'The run is **stable**: the loss falls smoothly to `2.004` over 400 steps, with no spike or divergence.',
    '',
    '- The learning rate stays at `3e-4`: `configs/base.toml` sets no schedule yet.',
    '- `log_interval` prints every 10 steps, enough for a smoke test.',
    '',
    'I’ll log the learning rate beside each loss value, so the next run shows where the schedule changes.',
  ].join('\n'),
});
assistant('msg_demo_04', {
  type: 'tool_use',
  id: 'toolu_demo_03',
  name: 'Edit',
  input: {
    file_path: train,
    old_string: '            print(f"step={step:03d} loss={loss:.4f}")',
    new_string: '            print(f"step={step:03d} loss={loss:.4f} lr={metrics.learning_rate:.1e}")',
  },
});
writeFileSync(join(project, `${id}.jsonl`), lines.join('\n') + '\n');
writeFileSync(
  join(sessions, `${process.pid}.json`),
  JSON.stringify({ pid: process.pid, sessionId: id, cwd, startedAt: Date.now() }) + '\n',
);

console.log('\x1b[2J\x1b[H Claude Code v2.1.316\n');
console.log(' Review training stability\n');
console.log(' ⏺ Analyzed train.py and configs/base.toml');
console.log(' ✻ Thinking… (3s · esc to interrupt)');

while (!existsSync('block')) await new Promise((resolve) => setTimeout(resolve, 100));
console.log('\x1b[2J\x1b[HDo you want to update train.py?\n');
console.log(' 324  if log_interval(step):');
console.log(' 325 -    print(f"step={step} loss={loss:.4f}")');
console.log(' 325 +    print(f"step={step} loss={loss:.4f} lr={lr:.1e}")\n');
console.log(' ❯ 1. Yes\n   2. Yes, and remember this choice\n   3. No');
setInterval(() => {}, 1000);
