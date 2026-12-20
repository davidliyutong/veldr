// The agents plugin's English messages: the source of its message keys
// (renderer/src/i18n/en.ts gathers every plugin's). Shared cross-client terminal
// preview curtain messages live in packages/session-i18n/src/terminalPreview/.

export const en = {
  'settings.plugins.agents.enabled': 'Coding agents',
  'settings.plugins.agents.enabled.desc':
    'Identify terminal sessions for preview and usage. After a restart, choose which conversation to resume.',
  'agents.title': 'Coding Agents',
  'agents.description':
    'Finds coding agent sessions on each machine. When the session is uncertain, review the suggested conversation before opening it.',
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
  'agents.inbox.title': 'Agents',
  'agents.inbox.working': ' · {n} working',
  'agents.inbox.pending': ' · {n} need you',
  'agents.inbox.nothingPending': ' · nothing waiting',
  'agents.inbox.noPending': 'No agent is waiting for you',
  'agents.inbox.open': 'Open',
  'agents.inbox.focus': 'Focus Pane',
  'agents.inbox.dismiss': 'Dismiss',
  'agents.inbox.markRead': 'Mark as Read',
  'agents.inbox.mutePane': 'Mute Tab',
  'agents.inbox.openN': 'Open {n} Agents',
  'agents.inbox.dismissN': 'Dismiss {n} Notifications',
  'agents.inbox.markReadN': 'Mark {n} as Read',
  'agents.inbox.mutePanesN': 'Mute {n} Tabs',
  'agents.inbox.markAllRead': 'Mark All as Read',
  'agents.inbox.waitingOnly': 'Show Only Waiting for Me',
  'agents.inbox.noneWaiting': 'No agent is waiting for your answer',
} as const;
