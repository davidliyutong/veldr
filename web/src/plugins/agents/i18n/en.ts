// The agents plugin's English messages: the source of its message keys
// (web/src/i18n/en.ts gathers every plugin's). What its button Continue in
// Chat does is the chat plugin's (plugins/chat/imports.ts), with its
// messages.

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
  'agents.preview.open': 'Open {agent} transcript preview',
  'agents.preview.close': 'Close {agent} transcript preview',
  'agents.preview.pullHint': 'Click or pull down to preview {agent} transcript',
  'agents.preview.region': '{agent} transcript preview',
  'agents.preview.badge': 'Preview',
  'agents.preview.modes': 'Preview layout mode',
  'agents.preview.mode.cli': 'CLI',
  'agents.preview.mode.split': 'Split',
  'agents.preview.mode.fullscreen': 'Full',
  'agents.preview.dragHandle': 'Drag to resize transcript preview curtain',
  'agents.preview.blockedHidden': '{agent} needs confirmation in the terminal — preview folded.',
  'agents.session.pickTitle': 'Which {agent} session is this?',
  'agents.session.pickBody':
    'Several {agent} sessions could be this terminal’s, and nothing on the machine says which. Choose it to preview its transcript: the choice holds until {agent} exits or starts another session.',
  'agents.session.changeBody':
    'Choose the session this terminal’s {agent} runs. The choice holds until {agent} exits or starts another session.',
  'agents.session.declinedTitle': 'No session chosen',
  'agents.session.declinedBody':
    'None of the offered sessions is this terminal’s. The preview stays off until {agent} starts another session.',
  'agents.session.choose': 'Choose Session',
  'agents.session.chooseTitle': 'Choose which {agent} session this terminal runs',
  'agents.session.change': 'Change',
  'agents.session.matched': 'Matched by time',
  'agents.session.matchedTitle': '{agent}’s session was matched by when it started or last wrote; it may be another one. Click to choose.',
  'agents.session.chosen': 'Chosen by you',
  'agents.session.chosenTitle': 'You chose this session. Click to choose another.',
  'agents.session.none': 'None of These',
  'agents.session.cancel': 'Cancel',
  'agents.session.loading': 'Looking for sessions…',
  'agents.session.empty': 'No {agent} sessions of this folder were found.',
  'agents.session.untitled': 'Session {id}',
  'agents.session.current': 'Current',
  'agents.session.reason.open': 'Open in this process',
  'agents.session.reason.start': 'Started with this process',
  'agents.session.reason.active': 'Active since it started',
  'agents.session.reason.recent': 'Earlier',
  'agents.session.viewOnly': 'Read-only: sessions cannot be chosen here.',
  'agents.session.code.unknown_terminal': 'The machine no longer follows the agent in this terminal.',
  'agents.session.code.gone': 'The agent in this terminal has exited.',
  'agents.session.code.not_found': 'That session’s transcript was not found.',
  'agents.session.code.compressed': 'That session’s transcript is compressed.',
  'agents.preview.waitingTitle': 'Waiting for {agent} session…',
  'agents.preview.waitingBody': 'The preview appears once the agent writes its first session record.',
  'agents.preview.errorTitle': 'Transcript unavailable',
  'agents.preview.errorCompressed': 'This session transcript is compressed and cannot be tailed live.',
  'agents.preview.errorGeneric': 'Could not read the session transcript right now.',
  'agents.preview.sendLabel': 'Send to terminal',
  'agents.preview.sendPlaceholder': 'Send message to {agent} in terminal…',
  'agents.preview.sendBlocked': 'Agent is waiting for confirmation in the terminal — switch to CLI to respond.',
  'agents.preview.sendMenu':
    '{agent} shows a list or dialog in the terminal (such as whether to switch models): Enter would pick its selected option, so nothing was sent. Answer it in the terminal first.',
  'agents.preview.showTerminal': 'Show Terminal',
  'agents.preview.sendViewOnly': 'Cannot send input in read-only mode.',
  'agents.preview.sendNotLive': 'Terminal is no longer running.',
  'agents.preview.sendFailed': 'Could not send input to the terminal.',
  'command.agents.preview.cycle': 'Switch Agent Preview Layout',
} as const;
