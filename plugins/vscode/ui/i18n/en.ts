// The VS Code plugin's English messages: the source of its message keys
// (renderer/src/i18n/en.ts gathers every plugin's). Placeholders: {name}.

export const en = {
  'command.section.code': 'VS Code',
  'settings.plugins.vscode.enabled': 'VS Code',
  'settings.plugins.vscode.enabled.desc':
    'VS Code windows in isolated-origin panes (code-server, fetched to a machine when first opened there).',
  // vscode plugin
  'plugins.vscode.release':
    'This hub will release code-server on each machine. If no other hub has a VS Code connection open on that node, code-server will stop and processes in its integrated terminals will end.',
  'plugins.vscode.title': 'VS Code',
  'plugins.vscode.description': 'VS Code (code-server) in panes, for a folder of any machine: its editor, its changes and Git Graph.',
  'settings.section.codeServer': 'VS Code',
  'settings.codeServer.install': 'How VS Code gets onto the machine',
  'settings.codeServer.install.desc':
    'How code-server gets onto a machine. Upload works without internet access there; the other two fall back to it. Applies the next time VS Code starts.',
  'settings.codeServer.install.push': 'Upload from this computer',
  'settings.codeServer.install.download': 'The machine downloads it',
  'settings.codeServer.install.existing': 'Use the one installed there',
  'settings.codeServer.path': 'Installed code-server',
  'settings.codeServer.path.desc':
    'For “Use the one installed there”: its path on the machine (absolute or ~/). Empty searches PATH, ~/.local/bin, /opt/homebrew/bin, /usr/local/bin, /usr/bin and /snap/bin.',
  'settings.codeServer.path.placeholder': 'Search automatically',
  'command.code.diff': 'Show Changes in VS Code',
  'command.code.gitGraph': 'Open Git Graph',
  'command.code.reload': 'Reload VS Code',
  'command.code.stop': 'Stop VS Code…',
  'code.title': 'VS Code',
  'code.stopped': 'VS Code on {machine} was stopped from this page.',
  'code.start': 'Start VS Code',
  'code.machineDisabled': '{machine} is disabled, so VS Code there is not available.',
  'code.enableMachine': 'Enable {machine}',
  'code.openInCode': 'Open in VS Code',
  'code.openNamed': 'Open {name} in VS Code',
  'code.noAgentPane': 'No pane to receive it: focus an agent pane first',
  'code.noAgentInWorkspace': 'No agent pane in {workspace}, the workspace of this VS Code pane',
  'code.stopAsk': 'Stop VS Code on {machine}…',
  'code.stopTitle': 'Stop VS Code on {machine}?',
  'code.stopBody':
    'This ends VS Code on the machine for every window and every device: {n} VS Code panes are open here. Unsaved changes in them are lost. A pane starts it again.',
  'code.stopBodyOne':
    'This ends VS Code on the machine for every window and every device: {n} VS Code pane is open here. Unsaved changes in it are lost. A pane starts it again.',
  'code.stopConfirm': 'Stop VS Code',
  'code.stopDone': 'VS Code on {machine} was stopped.',
  'code.stopFailed': 'VS Code on {machine} could not be stopped: {error}',
  'code.openFailed': 'Could not open the VS Code workspace in this window.',
  'code.crashed': 'The VS Code view stopped unexpectedly ({detail}).',
} as const;
