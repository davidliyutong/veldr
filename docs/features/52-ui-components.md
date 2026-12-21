# 52 · UI components and interaction rules

## Context

The desktop, [Mobile PWA](53-mobile-pwa.md) and [Cloud Portal](#the-cloud-portal) share controls across very different windows and input devices. A plugin may appear in several of them. Its users should recognize the same state, action and consequence wherever they find it.

## Decisions

### Draw with the kit

Shared controls own interaction, styling and accessible names. Features supply domain meaning and actions. Keep the kit independent of desktop stores, connections and dictionaries so a phone or portal can use a control without loading the desktop. Each client needs a single instance of the UI runtime for focus and overlay ownership to agree.

### React Aria for what is general, the kit for what is ours

Use React Aria inside the kit for general accessibility behavior. Keep interactions that depend on the application's focus and overlay rules in the kit. A global key handler can steal input from a [terminal](26-web-terminals.md), and an independent dismissal stack can close two surfaces with one press.

### Styles belong to their components

Lazy chunks can arrive in any order. A component must bring its own styles even when the first place it appears is a settings page and its plugin panel never opens.

### Sizes come from the tokens

Use [design tokens](24-design-tokens.md) so text, controls and hit areas scale together. Width determines the layout. Pointer precision determines target size. A narrow desktop window can still have a mouse.

### What a state means

Map domain states to the kit's shared status vocabulary. An intentionally stopped process or disabled feature is neutral. Reserve attention for a decision the user needs to make or a failure they can investigate. Convey meaning in words as well as color.

### Choosing a control

A switch takes effect immediately. Use checkboxes for a set of choices or a form applied together. Reserve segments for a small fixed vocabulary. An open-ended choice needs a dropdown even when it has few options today. [Setting definitions](13-settings-and-appearance.md) carry that distinction so a control stays consistent across pages and search.

### Buttons and bars

Keep action bars one line high. Moving low-priority actions into overflow preserves the position of the content below as the window narrows. The same actions must remain reachable with the keyboard. Content such as tags can wrap.

### Wheel stepping

A resting pointer can turn an intended scroll into a settings change. Respect the user's wheel preference through the end of the gesture. Count a trackpad stroke once and keep its direction stable through momentum.

### Hints and why a control cannot act

Use hints for information missing from the surface, such as a full path, a shortcut or the reason an action is unavailable. In file trees, show a path when the label or folder is clipped. Put a status explanation on its badge. Keep routine gesture instructions out of row and tab hints. Essential information must be reachable without hovering.

Keep an unavailable action discoverable when its reason helps the user proceed. Expose that reason to keyboard and screen reader users and prevent invocation through every input method.

### Overlays

One stack per window owns dismissal and focus restoration. Escape closes one interactive layer. A passive hint must let the focused terminal or field receive the key. Treat a child overlay as part of its parent even when the two render in different places.

Native browser and VS Code views sit above the page. Interactive overlays must participate in native view occlusion. A passive hint yields to the native view because hiding a whole document on hover is disruptive.

### Menus come from commands

Menus, shortcuts and the palette share a command's label, availability, target rules and confirmation policy. Preserve the identity of the selected objects and resolve them again at invocation. A tab's position can already refer to another tab by the time a menu closes.

### Lists, dropdowns and fields

A collection should keep its keyboard and selection behavior when a feature needs custom rows. Offer search from the start for unbounded choices. Keep short edits near their result and validation errors beside the field. Scrolling the anchor out of view must not discard a draft.

### Selection

Selection follows visible order and excludes rows hidden by filtering or folding. A selection gesture gives the list keyboard focus so Delete cannot reach a terminal. A batch should ask once for the affected objects and report one outcome, including any partial failure.

### Drops and cut and paste

A target should explain the proposed effect or refusal before release, including the destination machine when it matters. Route keyboard cut and paste through the same decision. Use the system clipboard so a subsequent copy supersedes the cut and ordinary text still pastes normally.

### Renaming in place

Preserve the row's primary double-click action. When double-click opens a file or checks out a branch, offer rename through the keyboard and menu.

### Panels

A panel must work in the [sidebar, dock or a pane](04-layout-and-keyboard.md#the-rail-and-the-dock). Keep scope visible so users can tell which machine will change. Place shared actions in the panel header. A view that can be moved or folded independently owns its own actions and cannot depend on a sibling being mounted.

### Panes

Let content and pane actions share one header and one overflow decision. A panel opened in a pane should never acquire a second copy of its controls. Reserve a separate row for content that needs its own interaction space, such as a browser address field.

### Feedback

Show persistent problems where the user can resolve them. A message offering Undo must pause while the user reaches for it. Undo belongs to the window's history so it remains discoverable after the toast disappears. Background tasks belong to the operation and survive dismissal of its progress view.

### Guards

Choose the guard by the consequence. Prefer [Undo](04-layout-and-keyboard.md#closing-and-undo) for reversible actions. Where a pointer action ends several things or a running program, a hold can prevent an accidental click. Always provide a keyboard alternative.

Irreversible loss and interruption of active agent work require explicit confirmation. Name what will be lost and start on Cancel. Recheck the targets after confirmation because another client can change them while the question is open. For [security decisions](../../SECURITY.md), show the evidence the user can compare and never accept trust through the initial focus.

### On touch screens

Every action needs a path without hover or drag. A row's long press opens its menu, so use an explicit control for selection or hold-to-confirm. Show unavailable actions' reasons directly in a sheet.

### Words

Describe the effect in the user's terms. Keep implementation details in diagnostics. Name the action that will actually happen in a confirmation. Give the header close control and the Cancel action distinct accessible names so voice input can target either one.

### The Cloud Portal

Wide and narrow layouts share routes, actions and guards. A narrow screen can show one level at a time without changing what a link means. The portal supplies its own scrolling page layout because the desktop keeps scrolling inside individual panes.

## Visual regression evidence

Keep [playground](../../CONTRIBUTING.md#reviewing-a-change) controls outside the sample frame so they cannot change its clipping or focus order. Inspect both sides of a toolbar's overflow threshold. An action can disappear at the transition even when the widest and narrowest layouts both look correct.
