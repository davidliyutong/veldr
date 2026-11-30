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
  'agents.switchToChat.exitTimeout': '{agent} did not exit in time. Exit the CLI manually, then click Continue in Chat.',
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
  'agents.preview.ambiguousTitle': 'Multiple active sessions in this folder',
  'agents.preview.ambiguousBody':
    'Cannot uniquely match this terminal to a single {agent} session without guessing. Close competing sessions in this folder or resume with an explicit session ID to enable transcript preview.',
  'agents.preview.waitingTitle': 'Waiting for {agent} session…',
  'agents.preview.waitingBody': 'The preview appears once the agent writes its first session record.',
  'agents.preview.errorTitle': 'Transcript unavailable',
  'agents.preview.errorCompressed': 'This session transcript is compressed and cannot be tailed live.',
  'agents.preview.errorGeneric': 'Could not read the session transcript right now.',
  'agents.preview.sendLabel': 'Send to terminal',
  'agents.preview.sendPlaceholder': 'Send message to {agent} in terminal…',
  'agents.preview.sendButton': 'Send',
  'agents.preview.sendBlocked': 'Agent is waiting for confirmation in the terminal — switch to CLI to respond.',
  'agents.preview.sendViewOnly': 'Cannot send input in read-only mode.',
  'agents.preview.sendNotLive': 'Terminal is no longer running.',
  'agents.preview.sendFailed': 'Could not send input to the terminal.',
} as const;
