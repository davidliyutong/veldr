// Native shell dialog messages owned by the inspection desktop plugin.
export const en = {
  'inspection.pairedTarget': 'Paired hub {hub} · Machine {machine} · Workspace {workspace}',
  'inspection.localTarget': 'Built-in hub · Machine {machine} · Workspace {workspace}',
  'inspection.allow': 'Allow',
  'inspection.title': 'Let the program that started the app inspect and change this workspace?',
  'inspection.detail':
    'Only approve if you trust the launcher. Until you stop sharing or the launch pipes close (the launcher and any process it handed them to are gone), it can read this workspace’s layout and pane activity, sample frame timing, take screenshots of the whole window, show the sidebar, and turn plugins on or off for the app or this machine. Settings it changes stay changed after sharing ends.',
} as const;
