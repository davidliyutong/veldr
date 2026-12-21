// Development only (the fixture page, main.tsx): what a terminal of the
// made-up hub prints, as the bytes a program writes: a shell's colored
// prompt and output in the 16 colors, 256 colors and true color, bold,
// italic and underlined text, wide characters and box drawing; and a
// full-screen program on the alternate screen (an agent's TUI) with a
// status line, a selection list and its cursor hidden.

const ESC = '\x1b';
const CSI = `${ESC}[`;
const fg = (r: number, g: number, b: number) => `${CSI}38;2;${r};${g};${b}m`;
const bg = (r: number, g: number, b: number) => `${CSI}48;2;${r};${g};${b}m`;
const reset = `${CSI}0m`;
const prompt = (cwd: string) => `${CSI}1;32mdev@workstation${reset}:${CSI}1;34m${cwd}${reset}$ `;

/** A shell session: commands and their colored output, the cursor at the prompt. */
export function shellBytes(cols: number): string {
  const rule = '─'.repeat(Math.max(0, cols - 2));
  const lines = [
    `${prompt('~/webherdr')}git status --short`,
    ` ${CSI}31mM${reset} mobile/src/ui/TerminalScreen.tsx`,
    ` ${CSI}31mM${reset} packages/terminal/src/vt/pane.ts`,
    `${CSI}32m??${reset} mobile/src/terminal/keybar.ts`,
    `${prompt('~/webherdr')}ls --color`,
    `${CSI}1;34mbackend${reset}  ${CSI}1;34mdesktop${reset}  ${CSI}1;34mdocs${reset}  ${CSI}1;34mmobile${reset}  ${CSI}1;32mMakefile${reset}  README.md  ${CSI}1;34mweb${reset}`,
    `${prompt('~/webherdr')}python train.py --steps 400`,
    `${CSI}2mloading 18 432 samples from data/train.bin${reset}`,
    ...[360, 370, 380, 390, 400].map(
      (s, i) => `step=${s}  loss=${fg(255, 166, 87)}${(2.1521 - i * 0.0013).toFixed(4)}${reset}  lr=${CSI}38;5;111m3.0e-4${reset}`,
    ),
    `${CSI}32m✓${reset} checkpoint saved ${CSI}3mckpt/step-400.pt${reset}  ${CSI}4m18,432 samples/s${reset}`,
    `┌${rule}┐`,
    `│ ${CSI}1m训练完成${reset} · ${fg(121, 192, 255)}validation loss 2.1470${reset}${' '.repeat(Math.max(0, cols - 36))}│`,
    `└${rule}┘`,
    `${bg(40, 44, 52)}${fg(229, 192, 123)} 256 ${reset}${CSI}48;5;24m true color ${reset}${bg(152, 195, 121)}${fg(10, 10, 10)} gradient ${reset}`,
    `${prompt('~/webherdr')}`,
  ];
  return lines.join('\r\n');
}

/** A full-screen program on the alternate screen: a header, a transcript, a
 * permission's choices and a status line, the cursor hidden. */
export function tuiBytes(cols: number, rows: number): string {
  const at = (row: number, col = 1) => `${CSI}${row};${col}H`;
  const pad = (s: string, n: number) => s + ' '.repeat(Math.max(0, n - [...s].length));
  const out: string[] = [`${CSI}?1049h${CSI}?25l${CSI}2J`];
  const accent = fg(88, 166, 255);
  out.push(at(1), `${accent}╭${'─'.repeat(cols - 2)}╮${reset}`);
  out.push(at(2), `${accent}│${reset} ${CSI}1m✻ Claude Code${reset}  ${CSI}2m~/webherdr · opus${reset}`, at(2, cols), `${accent}│${reset}`);
  out.push(at(3), `${accent}╰${'─'.repeat(cols - 2)}╯${reset}`);
  const body = [
    `${CSI}1m>${reset} Tighten the deployment guide and run the docs check.`,
    '',
    `${fg(63, 185, 80)}●${reset} Read docs/deployment.md ${CSI}2m(412 lines)${reset}`,
    `${fg(63, 185, 80)}●${reset} Update(docs/deployment.md)`,
    `  ${CSI}2m⎿${reset}  Updated docs/deployment.md with ${fg(63, 185, 80)}12 additions${reset} and ${fg(255, 123, 114)}5 removals${reset}`,
    `     ${bg(23, 60, 35)}${pad(' 214 + The hub keeps its state on its host: settings as JSON.', cols - 8)}${reset}`,
    `     ${bg(70, 25, 25)}${pad(' 215 - The hub keeps everything in one SQLite database.', cols - 8)}${reset}`,
    '',
    `${fg(210, 153, 34)}●${reset} Bash(make check)`,
  ];
  body.forEach((line, i) => out.push(at(5 + i, 1), line));
  const ask = rows - 9;
  out.push(at(ask), `${fg(210, 153, 34)}╭${'─'.repeat(cols - 2)}╮${reset}`);
  out.push(at(ask + 1), `${fg(210, 153, 34)}│${reset} ${CSI}1mBash command${reset}`, at(ask + 1, cols), `${fg(210, 153, 34)}│${reset}`);
  out.push(at(ask + 2), `${fg(210, 153, 34)}│${reset}   make check`, at(ask + 2, cols), `${fg(210, 153, 34)}│${reset}`);
  out.push(at(ask + 3), `${fg(210, 153, 34)}│${reset} Do you want to proceed?`, at(ask + 3, cols), `${fg(210, 153, 34)}│${reset}`);
  out.push(at(ask + 4), `${fg(210, 153, 34)}│${reset} ${accent}❯ 1. Yes${reset}`, at(ask + 4, cols), `${fg(210, 153, 34)}│${reset}`);
  out.push(
    at(ask + 5),
    `${fg(210, 153, 34)}│${reset}   2. Yes, and don't ask again for make`,
    at(ask + 5, cols),
    `${fg(210, 153, 34)}│${reset}`,
  );
  out.push(
    at(ask + 6),
    `${fg(210, 153, 34)}│${reset}   3. No, and tell Claude what to do differently ${CSI}2m(esc)${reset}`,
    at(ask + 6, cols),
    `${fg(210, 153, 34)}│${reset}`,
  );
  out.push(at(ask + 7), `${fg(210, 153, 34)}╰${'─'.repeat(cols - 2)}╯${reset}`);
  out.push(at(rows), `${CSI}7m${pad(' ⏵⏵ accept edits on · 2 files changed · ctx 38%', cols)}${reset}`);
  return out.join('');
}

/** An agent's TUI waiting for the next prompt: its transcript, its input
 * box with the cursor in it, and a status line (the cursor shown). */
export function agentPromptBytes(cols: number, rows: number): string {
  const at = (row: number, col = 1) => `${CSI}${row};${col}H`;
  const out: string[] = [`${CSI}?1049h${CSI}2J`];
  const dim = (s: string) => `${CSI}2m${s}${reset}`;
  const body = [
    `${CSI}1m>${reset} Fix the flaky reconnect test and explain the cause.`,
    '',
    `${fg(63, 185, 80)}●${reset} Read mobile/src/__tests__/reconnect.test.tsx ${dim('(601 lines)')}`,
    `${fg(63, 185, 80)}●${reset} Update(mobile/src/app/useMobileHub.ts)`,
    `  ${dim('⎿')}  Updated with ${fg(63, 185, 80)}6 additions${reset} and ${fg(255, 123, 114)}2 removals${reset}`,
    `${fg(63, 185, 80)}●${reset} Bash(pnpm -C mobile test reconnect)`,
    `  ${dim('⎿')}  ${fg(63, 185, 80)}✓${reset} 9 passed`,
    '',
    `${fg(63, 185, 80)}●${reset} The backoff timer outlived the closed session; it is now cleared`,
    '  when the session closes, so the reconnect test no longer races.',
  ];
  body.forEach((line, i) => out.push(at(2 + i, 1), line));
  const box = rows - 4;
  out.push(at(box), `${dim('╭' + '─'.repeat(cols - 2) + '╮')}`);
  out.push(at(box + 1), `${dim('│')} > `, at(box + 1, cols), `${dim('│')}`);
  out.push(at(box + 2), `${dim('╰' + '─'.repeat(cols - 2) + '╯')}`);
  out.push(at(rows), dim('  ? for shortcuts                                            ctx 21%'));
  out.push(at(box + 1, 5));
  return out.join('');
}
