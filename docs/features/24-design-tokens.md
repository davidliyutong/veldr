# 24 · Design tokens and design language

## Context

The desktop shell paints before the renderer loads. Terminal palettes, desktop windows, the [UI kit](52-ui-components.md), Mobile PWA and Cloud Portal need the same design values from the first frame.

## Decisions

### One JSON file, a checked-in CSS file generated from it

Use [shared tokens](../../spec/tokens.json) for both application code and generated CSS. Check in the stylesheet so a client can start without a generation step or a runtime request. Regenerate it with `make tokens` after changes. Keep font sizes and radii tied to tokens. Mobile and Portal styles also take colors and shadows from the shared definitions.

### Color themes change only the accent

Vary the accent and text on it while keeping neutral surfaces stable. This preserves text contrast across color themes. Reserve the accent for focus, selection and primary actions. Add an outline to distinguish the active tab without relying on color alone.

### Sizes for a pointer and for a finger

Scale the interface in `rem` from the page's root font size. Raising the root alone enlarges text before making compact controls comfortable to tap. Give touch targets their own dimensions. A 16 px touch root also avoids automatic zoom on iOS fields.

The desktop follows the [UI font size](13-settings-and-appearance.md#appearance) and density setting. [Mobile](53-mobile-pwa.md#visual-design) keeps touch sizes even with a mouse. The [Cloud Portal](52-ui-components.md#the-cloud-portal) uses pointer type for target sizes and switches to a narrow layout at 760 CSS pixels or less. A tablet in landscape can fit a wide table while still needing touch targets. A narrow mouse-driven window needs the reverse combination.

Density changes pointer sizes only. Virtualized lists must use the current row height in CSS pixels, including the active root, density and touch overrides. Reading a token's raw number can put selection and scrolling on different rows.

### Layers, motion, density and contrast

Register floating controls with the [overlay stack](52-ui-components.md#overlays). Each stacked layer needs room for 99 positions above its base. Keep the generator and stack in agreement so opening another popover cannot put it above a dialog.

Resolve motion and contrast preferences once per page. A component's own media query could override an explicit user setting. Read exit duration from the page so reduced motion also removes the wait. Stop independent effects such as spinners under the same preference.

Override only existing tokens for density and contrast. High contrast uses opaque neutrals so it can combine with any accent and material. Keep contrast against the background at least 7 to 1 for secondary text and 3 to 1 for borders. Changing border width would move fixed-height rows. Leave Windows forced colors to Chromium.

### Materials

Let macOS draw vibrancy and Windows 11 22H2 or later draw its native backdrop. Keep windows opaque where the shell cannot supply the selected material. CSS blur cannot sample the desktop behind a window. Electron fixes transparency when a window opens. On Windows, transparency can also remove the native frame.

Tint each pane once through shared surface variables. [Terminals](26-web-terminals.md) apply opacity to their default background while preserving explicit cell colors. Keep overlays and independently painted content opaque so text from underlying panes cannot show through. Avoid backdrop filters because Chromium on macOS can retain pixels from earlier frames.

The [Playground](../../CONTRIBUTING.md#reviewing-a-change) varies viewport size and device scale together to simulate zoom. Document-level zoom would scale menu coordinates twice. For a native material, check the renderer cutout before composition and compare the system image with an opaque control on the same display. A blank image at zero opacity cannot establish that old pixels cleared.
