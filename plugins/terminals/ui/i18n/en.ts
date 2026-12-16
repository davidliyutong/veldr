export const en = {
  'terms.menu.endOtherTerminals': 'End All {n}',
  'terms.menu.otherTerminals': 'Other Terminals ({n})',
  'terms.menu.interrupt': 'Interrupt (Ctrl+C)',
  'terms.menu.endProgram': 'End Program',
  'terms.menu.restartProgram': 'Restart Program',
  'terms.guard.restarts': 'Ends {what} and starts its program again.',
  'terminals.recoveredShell': 'This pane was restored with a new shell. The original process ended.',
  'terminals.restartTitle': 'Restart the program?',
  'terminals.restartBody': 'This ends {what} and starts its program again in its place. This cannot be undone.',
  'terminals.restartWorking':
    'This ends {what} and starts its program again in its place. The agent’s current work stops and does not resume.',
  'terms.restartEndFailed':
    'The program was started again, but the old terminal could not be ended and is still running: the machine’s menu lists it under Other Terminals.',
  'terminals.restartChanged':
    'The program started, but the restart was interrupted. Check both terminals in the machine menu before trying again.',
  'terms.endFailedN': '{n} terminals could not be ended.',
  'terminals.attachFailed': 'Could not attach to the terminal: {error}',
  'terminals.math.title': 'Formula',
  'terminals.math.copy': 'Copy LaTeX',
  'command.app.fullDiskAccess': 'Open Full Disk Access Settings…',
  'fda.title': 'Full Disk Access',
  'fda.desc':
    'Without it, macOS keeps terminals and the file browser out of other apps’ data and asks before they open Desktop, Documents, Downloads or external disks.',
  'fda.terminals': 'Terminals',
  'fda.files': 'File browser and VS Code',
  'fda.granted': 'Granted',
  'fda.denied': 'Not granted',
  'fda.unknown': 'Unknown',
  'fda.open': 'Open System Settings…',
  'fda.reveal': 'Show {program} in Finder',
  'fda.howTo':
    'In the list, turn on {app}. Terminals run in {program}, which macOS treats as an app of its own: add it with + or drag it into the list from Finder.',
  'fda.afterTerminals':
    'Once {program} is on, restart the terminal service and open new terminals: terminals opened before keep running without it until you close them.',
  'fda.afterFiles': 'Once {app} is on, quit and reopen it; your terminals keep running.',
  'fda.relaunch': 'Quit and Reopen…',
  'fda.relaunchTitle': 'Quit and reopen {app}?',
  'fda.relaunchInfo': 'The file browser and VS Code restart with the app; your terminals keep running.',
  'fda.relaunchConfirm': 'Quit and Reopen',
} as const;
