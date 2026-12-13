// The agents plugin's English messages: the source of its message keys
// (web/src/i18n/en.ts gathers every plugin's). Shared cross-client terminal
// preview curtain messages live in web/src/terminalPreview/i18n/.

export const en = {
  'agents.title': 'Coding Agents',
  'agents.description':
    'Finds the session each coding agent in a terminal runs (Claude Code, Codex, Antigravity, Kimi Code, Grok, OpenCode) on its machine: powers the roll-down transcript preview curtain, session usage, and workspace restore.',
  'agents.continueInChat': 'Continue in Chat',
  'agents.continueInChat.title': 'Continue this {agent} session in a chat',
  'agents.switchToChat.label': 'Switch to Chat',
  'agents.switchToChat.title': 'Exit the CLI and open this {agent} session in Chat',
  'agents.switchToChat.confirmTitle': 'Switch {agent} to Chat?',
  'agents.switchToChat.confirmMessage':
    '{agent} is currently active in this terminal. Switching will gracefully stop the CLI process and continue the session in a Chat pane.',
  'agents.switchToChat.confirmButton': 'Switch to Chat',
  'agents.switchToChat.exitTimeout':
    '{agent} was sent {command} but had not exited after {seconds} s. It may be asking something in the terminal: answer it or quit {agent} there, then click Continue in Chat.',
  'agents.switchToChat.noTerminal':
    '{agent} could not be asked to exit: its terminal is not shown on this page. Show the terminal, then try again.',
  'agents.switchToChat.stillWorking':
    '{agent} is still working or waiting for an answer after Ctrl+C. Finish or stop its turn in the terminal, then try again.',
  'agents.switchToChat.menu':
    '{agent} shows a list or dialog in the terminal, and Enter would pick its selected option. Answer or close it there, then try again.',
  'agents.switchToChat.showTerminal': 'Show Terminal',
  'command.agents.preview.cycle': 'Switch Agent Preview Layout',
} as const;
