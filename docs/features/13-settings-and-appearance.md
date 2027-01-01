# 13 · Settings, keybindings and appearance

## Context

Several windows can show one hub, and a desktop can connect to several hubs. The desktop shell needs the same preferences as its windows. Storing them separately in each renderer would leave native menus and window controls out of sync.

See the [settings catalog](../reference.md#settings) for scopes and ownership and the [shortcut reference](../reference.md#keyboard-shortcuts) for key syntax, contexts and defaults.

## Decisions

### Registry

The [two halves of a hub](../architecture.md#the-hubs-two-halves) have distinct authority. The desktop's built-in hub owns appearance, shortcuts and other UI preferences even in paired windows. The selected hub owns backend behavior shared by its clients. Only backend settings can vary by machine. A remote hub cannot grant itself control of the desktop.

Treat the build registry as a first-paint cache. A live catalog supersedes it, including removals. Revalidate flags and the source file against the entire candidate catalog before publishing a registration or removal. Keep unfamiliar values on disk so a returning definition can recover them. Each owner has its own connection and [definition revision](../reference.md#hub) so a local reconnect cannot invalidate edits to a remote hub. A stale edit requires a fresh review.

A definition describes both the value and what an editor must know about it. Validation alone cannot tell a client which controls belong together, what a change depends on or when it takes effect. Derive the settings pages, search and reference tables from these declarations. For an option set that grows with available data, use a dropdown even when there are only two choices today. Adding a provider or language should not change how the control works.

### Files, scopes and precedence

The hub's namespace owns the editable settings and keybindings files. A command-line flag locks its setting across machines because scripts and service definitions depend on it. Otherwise an explicit machine value wins over the global value, which wins over the declared default. A machine's overrides follow its ID through SSH destination edits.

Preserve comments, formatting and unfamiliar settings when updating a JSONC file. Report invalid values and treat them as unset. Watch the containing directory so an editor replacing the file by rename does not break subsequent updates. Poll when watching is unavailable. A hand edit can leave the settings file temporarily incomplete. Confirm a parse failure before reverting to defaults on reload, and refuse writes to a broken file.

A plugin owns the exact keys it declares and its enable switch. Sections and prefixes can be shared. Keep those keys in the file while the plugin is absent, outside the effective settings, diagnostics and unknown-entry cleanup. On installation, validate the current file against the returning definitions. The build supplies names for optional plugins so a shared file is safe even on a host that has never installed them. For other packages the hub retains the names with the removal record.

Unknown entries belong to the file that reported them. A paired window reviewing the selected hub's file cannot authorize cleanup of a local file. Compare the entries themselves because a value can change without changing its key or length. Refuse edits to duplicate keys or duplicate machine blocks when the reader and the editor could select different occurrences. A renamed setting is migrated once on startup by its owner without overwriting an existing value (the migration call is removed after the next release line); a conflicting old value is parked under a review-only key (`<from> (not migrated)`, numbered on repeat conflicts) so it is never imported later.

### Concurrent edits

An explicit override that matches its parent today has independent meaning when the parent changes. Compare both the stored value and its origin after reading external edits. Editing an inherited value or removing an override also depends on the visible parent. Copying an override depends on the source. Conditional writes need a distinct operation so an older hub cannot silently discard these checks. Comparing values cannot detect a change followed by a change back.

A [plugin switch](27-plugins.md#a-switch-per-plugin) can start or stop work. For a global switch, check the visible overrides in the same operation because they determine which machines inherit it. A delegated machine switch must still target the machine kind and destination the user approved. Even an unchanged request must pass its checks. Avoid creating a new override or announcing a change when nothing changed. A saved switch cannot authorize a [plugin restart](27-plugins.md#hub-plugin-lifetimes).

An editor can preserve a file's size and modification time when replacing it. Check the file's identity and version again under a short-lived advisory commit lock before publishing, so concurrent hub writers serialize without blocking unrelated external editors. Because external editors do not hold that lock, an external write landing in the microsecond window between that check and the rename (including during bundled commits) can still be overwritten; the hub accepts that residual window rather than relying on platform-specific filesystem tricks. Keybindings replace an ordered array. Bind an edit to the rules the window saw and undo to the rules its save produced. Comments alone can change without invalidating the edit. A newer push takes precedence over a delayed save reply.

Keep a local text draft through a concurrent update and ask before replacing the newer value. Machine Differences commits each edit independently. A conflict or failed request stops the batch and leaves completed changes in place. Undoing removal requires that the machine still inherits. The hub must verify that a machine is still absent before deleting its orphaned settings.

A reply must identify the affected setting even when the owner normalizes its value. Arrival order cannot establish which overlapping write committed last. Reconcile affected keys from their owner once writes settle. A lost reply calls for a fresh read without replaying the change. A later push supersedes an outstanding read. During reconnect a fresh keybinding event supplies the effective keys even when a pending read still supplies command definitions.

### Keybindings

Plugins declare their bindable commands. The hub combines the declarations before checking each platform's defaults because independent plugins can choose the same key. User rules address stable command IDs. A removal disables a binding. When applicable bindings conflict, report the conflict and give the user's choice precedence. A chord can narrow its original choices as focus changes. Replacing the bindings cancels it so a new command cannot inherit an earlier keystroke.

A repeated first stroke that has no matching chord goes through the terminal's normal key encoder. Synthesizing a control character would only work for Ctrl with a letter. Only global gesture commands such as [push-to-talk](43-ai-assistant.md#dictation) can start a chord in a text field. Password fields and shortcut recorders keep their keys. See [layout and keyboard](04-layout-and-keyboard.md#keybindings) for focus and terminal behavior.

### The settings tab

Settings belongs to the window because devices share machine layouts. Opening global settings returns to the last global page. Selecting an open tab resumes its actual scope. Undo restores the closed tab's destination even if it had no explicit page. Never turn an unavailable or malformed machine target into an editable global page.

A paired window separates the workspace catalog from the device catalog. Package review names the target and the exact bytes before a transfer. Losing a write response triggers a fresh read because repeating the action could replace a newer selection. A Node counts as synchronized only after it acknowledges the selected modules on its current connection.

Navigation and search use the same plugin registrations and effective switches for the selected scope. Keep routes available through deactivation so switching off a plugin cannot strand a page. Retain a suspended plugin's recovery action. Only opening a contribution needs its implementation.

### Setting rows

Use the [shared controls](52-ui-components.md#choosing-a-control) in both pages and search. Explain disabled controls and show local window overrides beside saved values. Show each language's name in its own language so a user can recover from choosing an unfamiliar locale.

### Appearance

A language change waits for both the application and control labels. A slower earlier selection may populate its cache, but cannot change the visible language or start a fallback after the user makes another choice.

Interface text size scales the surrounding controls while terminals retain their own font size. Desktop zoom scales the entire window. CSS zoom would distort pointer coordinates and canvas sharpness.

[Density tokens](24-design-tokens.md#layers-motion-density-and-contrast) keep virtualized row measurements consistent with the visible rows. The phone uses touch targets. Contrast and motion follow system preferences unless the user makes an explicit choice. System media queries must not override that choice. Wheel stepping can be disabled to prevent accidental changes while scrolling. Where [window materials](24-design-tokens.md#materials) are unavailable, retain an opaque background.

## Invariants

Every setting has exactly one owner. The registry used for startup defaults and the published reference must agree with the declarations. Hub and client must parse keys identically. Default bindings must be free of conflicts on every supported platform and must leave text input available.

## Security

The hub validates settings independently of the client. Only designated multiline values admit line breaks and tabs. Reject other control characters so a setting cannot carry escape sequences.
