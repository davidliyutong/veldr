# 58 · Updates

How an installed command line and the desktop app move to a newer release. Commands are in [reference](../reference.md#commands), what an upgrade changes in [deployment](../deployment.md#upgrading).

## Context

A hub and its clients speak one [Hub API version](46-remote-mode.md), so an update of one side alone can cut the other off, and databases are migrated forward only: an update cannot be undone by installing the older build. Machines need nothing here, since the hub that connects to them brings their build ([39](39-nodes.md)).

## Decisions

### Both

- **Only when asked.** Nothing installs itself. A hub that did would disconnect clients of the older version and could not go back. The desktop app only looks by itself, and names the paired hubs that have to follow.
- **The build names its source.** A build updates from the releases page its own release URL belongs to, so a fork's build stays with the fork and a build of no release cannot be updated. The latest tag comes from the page's redirect: GitHub's API limits anonymous requests per address, which shared networks exhaust.

### The command line

- **The new executable runs before it is installed.** A digest proves that the file is the release's, not that this system can run it (C library, processor). The staged executable must state the release's version first.
- **All files or none.** The executable and `veldr-rtc` are one version. They are staged in the same directory, since only a rename within a file system is atomic, and the old ones return when either cannot be placed. A kill between the two renames leaves the new helper beside the old executable, which the next `veldr update` completes: a journal for that instant was rejected.
- **No downgrade**, also when a version is named: the older hub could not open the migrated databases.
- **Someone else's copy is refused**: a machine's build belongs to the hub, the desktop app's to the app, whose signature a replaced file would break.
- **A running hub is not restarted unasked.** It keeps running the old file, and a restart ends VS Code's terminals ([05](05-vscode-panes.md)). `--restart` restarts the systemd and launchd services whose main process is this executable. They are found by the process, because the user names the service. A hub started by hand is left alone: nothing would start it again.

### The desktop app

- **The installer is opened, not run silently, on every system.** macOS replaces an app in place only when it carries a Developer ID signature, which the releases do not have. `electron-updater` for Windows and Linux alone was rejected: a second mechanism with manifests of its own in the release, for two systems of three.
- **It looks once, when it starts,** and in **Check for Updates…**. A timer was rejected: an app that stays open for weeks would interrupt work for something that is not urgent. A skipped version is not offered at startup again. **Settings › Notifications** turns the look off.
- **A failed look at startup says nothing**: being offline is no problem to report. What the person asked for always answers.
- **Native dialogs**, since the main process owns the download and the window may show a remote hub's workspace.
- **An AppImage is only shown in its folder**: it has no installer, and its file is where the person put it.
- **The app quits first**, through the usual questions about unsaved changes, because the installers cannot replace a running app.

## Security

The digests come from the release over the same HTTPS as the archive. They show damage and mix-ups, not a compromised release; that needs the provenance attestation, which `gh attestation verify` checks. Redirects never leave HTTPS. An installer is opened only after its digest matched. A file the app downloads carries no quarantine mark on macOS, so Gatekeeper does not ask about an ad hoc signed update again; the digest check is what stands in its place.
