// The whiteboard plugin's English messages (renderer/src/i18n/en.ts gathers every
// plugin's). Placeholders: {name}.

export const en = {
  'settings.plugins.whiteboard.enabled': 'Whiteboard',
  'settings.plugins.whiteboard.enabled.desc': 'Excalidraw whiteboard tabs backed by the hub’s SQLite database.',
  'command.view.panel.whiteboard': 'Show Whiteboards',
  'whiteboard.title': 'Whiteboard',
  'whiteboard.description':
    'Excalidraw whiteboards in tabs, kept on the server, saved as you draw without overwriting changes made elsewhere, and linked to any workspaces.',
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
  'whiteboard.titleGone': '{title} · deleted',
  'whiteboard.toolbar': 'Whiteboard actions',
  'whiteboard.deleteBoard': 'Delete Whiteboard',
  'whiteboard.deleteConfirmTitle': 'Delete Whiteboard?',
  'whiteboard.deleteConfirm': 'Delete “{title}” permanently? Any tabs pointing to it will show it as deleted.',
  'whiteboard.deleteConfirmButton': 'Delete',
  'whiteboard.deleteN': 'Delete {n} Whiteboards…',
  'whiteboard.deleteNTitle': 'Delete {n} whiteboards?',
  'whiteboard.deleteNConfirm':
    '{names} are deleted permanently. This cannot be undone. Any tabs pointing to them will show them as deleted.',
  'whiteboard.deleteNButton': 'Delete {n} Whiteboards',
  'whiteboard.panel.open': 'Open',

  // The landing of a new whiteboard tab
  'whiteboard.landing.title': 'Whiteboards',
  'whiteboard.landing.hint': 'Start a new whiteboard, or open one you used recently.',
  'whiteboard.landing.opened': 'Opened {when}',
  'whiteboard.landing.edited': 'Edited {when}',
  'whiteboard.landing.more': 'Show {n} more',
  'whiteboard.landing.forget': 'Remove from Recent',

  // The right sidebar's panel
  'whiteboard.panel.title': 'Whiteboards',
  'whiteboard.panel.filter': 'Filter by title',
  'whiteboard.panel.scope': 'Whiteboards Shown',
  'whiteboard.panel.all': 'All',
  'whiteboard.panel.here': 'This Workspace',
  'whiteboard.panel.sort': 'Sort',
  'whiteboard.panel.sortModified': 'By Last Change',
  'whiteboard.panel.sortTitle': 'By Title',
  'whiteboard.panel.noMachine': 'No machine is shown.',
  'whiteboard.panel.noMatch': 'No whiteboards match.',
  'whiteboard.panel.rename': 'Rename',
  'whiteboard.panel.duplicate': 'Duplicate',
  'whiteboard.copyOf': '{title} copy',
  'whiteboard.copyOfN': '{title} copy {n}',
  'whiteboard.panel.renameNamed': 'Rename {title}',
  'whiteboard.panel.deleteNamed': 'Delete {title}',

  // Workspace bindings
  'whiteboard.workspaces': 'Workspaces',
  'whiteboard.workspacesCount': '{count} workspaces',
  'whiteboard.workspacesOne': '1 workspace',
  'whiteboard.workspacesNone': 'No workspaces',
  'whiteboard.workspacesTitle': 'Bind to Workspaces',
  'whiteboard.workspacesEmpty': 'No workspaces available.',
  'whiteboard.workspacesCurrent': 'Current',

  // Save status & optimistic concurrency conflict
  'whiteboard.status.loading': 'Loading…',
  'whiteboard.status.saved': 'Saved · v{version}',
  'whiteboard.status.saving': 'Saving…',
  'whiteboard.status.dirty': 'Unsaved changes…',
  'whiteboard.status.conflict': 'Version conflict',
  'whiteboard.status.tooLarge': 'Over 16 MiB limit',
  'whiteboard.status.unconfirmed': 'Save unconfirmed',
  'whiteboard.unconfirmed': 'The hub did not confirm this save. Your edits are still here. Check the saved version before saving again.',
  'whiteboard.checkSave': 'Check saved version',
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
  'whiteboard.error.bindings_conflict': 'The linked workspaces changed elsewhere. Review the current list before trying again.',
  'whiteboard.error.version_conflict': 'This whiteboard was updated elsewhere (now v{version}). Reload or overwrite to continue.',
  'whiteboard.error.not_found': 'The whiteboard could not be found.',
  'whiteboard.error.read_only': 'The hub database is read-only.',
  'whiteboard.error.limit_exceeded': 'Maximum number of whiteboards reached.',
  'whiteboard.error.network': 'Could not reach the hub.',
  'whiteboard.error.failed': 'Whiteboard request failed: {error}',
} as const;
