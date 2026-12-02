// The whiteboard plugin's English messages (web/src/i18n/en.ts gathers every
// plugin's). Placeholders: {name}.

export const en = {
  'whiteboard.title': 'Whiteboard',
  'whiteboard.description':
    'An embedded Excalidraw whiteboard in a tab, stored in the hub’s SQLite database with offline bundled fonts, debounced autosave, version checks, and multi-workspace bindings.',
  'whiteboard.newTab': 'Whiteboard',
  'whiteboard.untitled': 'Untitled Whiteboard',
  'whiteboard.deleted': 'Whiteboard deleted',
  'command.whiteboard.open': 'New Whiteboard Tab',

  // Toolbar & switcher
  'whiteboard.boards': 'Boards',
  'whiteboard.boardsHere': 'In this workspace',
  'whiteboard.boardsOther': 'Other boards',
  'whiteboard.boardsEmpty': 'No whiteboards yet.',
  'whiteboard.newBoard': 'New Whiteboard',
  'whiteboard.newBoardInTab': 'Open in new tab',
  'whiteboard.renamePlaceholder': 'Whiteboard title…',
  'whiteboard.deleteBoard': 'Delete Whiteboard',
  'whiteboard.deleteConfirmTitle': 'Delete Whiteboard?',
  'whiteboard.deleteConfirm': 'Delete “{title}” permanently? Any tabs pointing to it will show it as deleted.',
  'whiteboard.deleteConfirmButton': 'Delete',

  // The landing of a new whiteboard tab
  'whiteboard.landing.title': 'Whiteboards',
  'whiteboard.landing.hint': 'Start a new whiteboard, or open one you used recently.',
  'whiteboard.landing.hintReadOnly': 'Open a whiteboard to view it.',
  'whiteboard.landing.opened': 'Opened {when}',
  'whiteboard.landing.edited': 'Edited {when}',
  'whiteboard.landing.more': 'Show {n} more',

  // The right sidebar's panel
  'whiteboard.panel.title': 'Whiteboards',
  'whiteboard.panel.filter': 'Filter by title',
  'whiteboard.panel.hereOnly': 'This workspace only',
  'whiteboard.panel.noMatch': 'No whiteboards match.',
  'whiteboard.panel.rename': 'Rename',
  'whiteboard.panel.renameNamed': 'Rename {title}',
  'whiteboard.panel.deleteNamed': 'Delete {title}',

  // Workspace bindings
  'whiteboard.workspaces': 'Workspaces',
  'whiteboard.workspacesCount': '{count} workspaces',
  'whiteboard.workspacesOne': '1 workspace',
  'whiteboard.workspacesNone': 'No workspaces',
  'whiteboard.workspacesTitle': 'Bind to Workspaces',
  'whiteboard.workspacesHint': 'A whiteboard can be bound to multiple workspaces across machines.',
  'whiteboard.workspacesEmpty': 'No workspaces available.',
  'whiteboard.workspacesCurrent': 'Current',

  // Save status & optimistic concurrency conflict
  'whiteboard.status.loading': 'Loading…',
  'whiteboard.status.saved': 'Saved · v{version}',
  'whiteboard.status.saving': 'Saving…',
  'whiteboard.status.dirty': 'Unsaved changes…',
  'whiteboard.status.readOnly': 'Read-only · v{version}',
  'whiteboard.status.conflict': 'Version conflict',
  'whiteboard.status.tooLarge': 'Over 16 MiB limit',
  'whiteboard.status.error': 'Save failed',
  'whiteboard.saveNow': 'Save now',

  'whiteboard.conflict.banner':
    'This whiteboard changed elsewhere (server is at v{serverVersion}, your edits are based on v{baseVersion}).',
  'whiteboard.conflict.reload': 'Reload latest',
  'whiteboard.conflict.overwrite': 'Keep mine & overwrite',

  // Missing / error states
  'whiteboard.notFoundTitle': 'Whiteboard not found',
  'whiteboard.notFoundHint': 'This whiteboard was deleted or does not exist on the current hub.',
  'whiteboard.retry': 'Retry',

  // Error codes
  'whiteboard.error.payload_too_large': 'Whiteboard exceeds the 16 MiB save limit. Remove large images or elements before saving.',
  'whiteboard.error.version_conflict': 'This whiteboard was updated elsewhere (now v{version}). Reload or overwrite to continue.',
  'whiteboard.error.not_found': 'The whiteboard could not be found.',
  'whiteboard.error.forbidden': 'You do not have permission to modify whiteboards.',
  'whiteboard.error.read_only': 'The hub database is read-only.',
  'whiteboard.error.limit_exceeded': 'Maximum number of whiteboards reached.',
  'whiteboard.error.network': 'Could not reach the hub.',
  'whiteboard.error.failed': 'Whiteboard request failed: {error}',
} as const;
