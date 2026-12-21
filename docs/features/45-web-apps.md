# 45 · Desktop Web Apps and identity pools

## Context

Several profiles can keep independent sign-ins to the same site. Those sign-ins are cookies and storage in partitions of the computer the desktop app runs on, so the apps and profiles belong to that computer, not to a hub. The desktop shell keeps the catalog (`web-apps.json` beside the built-in hub's settings), and every window reads and saves it there, whichever hub it shows; it stays manageable when the browser plugin is off. A hub plugin cannot hold it: a window of a remote hub would list that hub's profiles, which this computer's partitions do not have, and the catalog would be unavailable whenever the plugin restarted. A shared layout can name an app and profile by ID but cannot supply their address, credentials or partition path.

## Decisions

### Views and where things live

Let the main process own native views so a tab can move between windows without reloading or losing its popups. Preserve a page only for a matching app and partition. A view ID can be reused. A popup must remain a popup.

Move all views of a returning tab together, including hidden ones. Closing the source after a partial transfer would destroy the pages left behind. Bind placement measurements and delayed destruction events to the original registration. Browser and [VS Code](05-vscode-panes.md) views share these rules.

### Profile lifetime

Validate the complete catalog and use its normalized digest and file signature to guard edits across windows, external disk changes and restarts. A successful save retires earlier reads, and an external replacement invalidates any pending removal receipt. The shell updates its profile whitelist before it answers a save and tells every window that the catalog changed, so a profile just created opens at once. After a failed refresh, settings can retain the last good list and unsaved edits but must withdraw the write precondition and disable access to named profiles. An unavailable or vanished catalog cannot establish that a profile was removed.

Recreating a profile can restore the exact catalog contents. Bind confirmation to remove a profile or clear its site data to the catalog revision as well as the digest. Recheck the affected tabs before pinning an inherited profile because a pane can move between windows or open a different page during confirmation.

Losing a profile closes its views. Absence from a list cannot authorize deletion of site data because even a valid empty catalog could follow data loss.

The shell needs a single-use receipt for the specific committed removal. Consume it before clearing the session, even if cleanup fails, and remember consumed receipts across later removals. Electron lowercases partition directory names on all platforms, so case variants share one directory: suppress removal receipts while a case alias remains active, serialize clears and reclamation by normalized profile key, and require the exact directory entry name. Recheck the removal, session clear, and ancestor/target identities around each wait, then stage the directory by atomic rename and verify the staged inode before recursive deletion. Write a record of the verified identity before the first rename: a removal interrupted after it is finished at the next startup, but only for a staging directory that still matches the record, creation time included, because a name alone cannot tell the verified partition from a replacement, and device and inode alone can be reused by a directory created later. A later registration can reuse the same path, and a failed clear or a replacement can leave a directory to inspect manually. [Retention](../deployment.md#remote-resources) favors preserving unverified data.

### What a page may do

Keep guest pages sandboxed and context-isolated without Node or an app preload. Refuse navigation to hub and app origins. Allow fullscreen and sanitized clipboard writes so sites can support Copy. Clipboard reads would expose unrelated data. Leave the page its editing keys.

On macOS and Linux, deny WebAuthn in guest documents so sites can offer a fallback when Electron has no prompt. Windows uses the system dialog. Keep this restriction local to guests because [vault authentication](30-variable-vault.md#authenticators) needs WebAuthn.

Sign-in popups need their opener and its profile. Recheck profile eligibility, limit popup creation and validate destinations. Opening a popup cannot authorize a [port forward](32-browser-and-ports.md).

### One User-Agent per session

Changing identity by address can make headers and page APIs disagree during redirects and cause sign-in loops. Use the profile's mode for regular pages, frames and requests. Apps sharing a profile must agree on it.

Some sites need Chromium's standard identity and others expect an embedded browser. Keep the default profile standard. Electron can create a popup with the application fallback before the shell can override it. Preserve that standard identity throughout the popup's life, even when its opener uses an embedded profile.

### Views on screen

Place incoming native views first to avoid blank frames. Hide them under interactive overlays and move them clear of temporary notices. Hidden pages can freeze and unload to save memory. Preserve ongoing audio, downloads, debugging and [active automation](48-agent-browser-cdp.md).

On macOS a guest's backdrop filter can leave traces of another tab under vibrancy. Isolate backdrop effects and suppress filters in top-layer dialogs and popovers, which escape that isolation.

### Icons

A sidebar indicator reports an open tab. Probing every app for reachability could send profile cookies without a visit.

Fetch icons through the app's profile. Send credentials only to its own site and allow local destinations only for local apps. Bound downloads, check dimensions before decoding and store small raster images identified by their bytes. SVG can contain executable content. A live update or removal wins over an earlier icon snapshot.

See [desktop security](../../SECURITY.md#desktop-and-web-content) for the isolation boundary.
