# 24 · Design tokens and design language

One file, `spec/tokens.json`, holds the design language's colors, color themes, window materials, sizes, touch sizes and terminal palettes, for the web UI, the Mobile PWA, the hub and the desktop shell alike.

## Context

The web UI follows one design language: neutral greys, one accent for focus, selection and what asks for the user, color otherwise only for state, rows of fixed heights, in a light and a dark theme, with a color theme and, in the desktop app, a window material of the user's choice. The same values are needed in the chrome's CSS, the terminals' default colors (settings of the hub), the desktop window before the page paints and the shell that draws a material; copied into each place, they drift.

## Decisions

### One JSON file, a checked-in CSS file generated from it

`make tokens` (`backend/scripts/tokens.ts`) writes `web/src/tokens.css` from `spec/tokens.json`; the hub and the desktop shell import the JSON directly (terminal palettes as defaults of `terminal.colors.*`, theme and material ids as the values of their settings). Style Dictionary and other token toolchains were rejected as a Node dependency for one small output. Generating at build time or reading the JSON at run time was rejected: Vite would need a step first, and colors would arrive after the first paint. A theme or a material is added as an entry of that file.

### Color themes change only the accent

Themes that change backgrounds and text, as VS Code's do, were rejected: a theme of the accent alone keeps every text contrast checked once. User-defined themes are out of scope. The accent marks only focus, selection, a place's one primary button, badges and an agent waiting for the user; the active tab adds an outline, so it stands out by more than color (WCAG 1.4.11).

### Sizes scale with the UI font

Sizes are in `rem` of the UI's root font size, and every font size and radius in the stylesheets names a token (the type scale and radii of `web/src/styles/base.css`), so the whole chrome scales together ([52](52-ui-components.md#sizes-come-from-the-tokens)). Touch sizes are a second set for a finger rather than a pointer: the Mobile PWA sets its root font size to the touch root ([53](53-mobile-pwa.md#visual-design)) and draws with the same tokens and no color of its own.

### Materials

A theme is two independent choices that combine freely, in both the light and the dark theme: the color theme (the accent) and the window material (what the desktop app's windows show behind the page). A material as a color theme was rejected, since glass could not then be combined with an accent. The first material, `opaque`, is the default; each other names the macOS vibrancy and the Windows 11 22H2+ backdrop the shell draws, and how much clearer the chrome is than the panes.

- **Only where the shell draws one.** The page sets `data-material` only for a material the shell draws on this system, so a browser, Linux or an older Windows keeps the opaque look whatever the setting says, and the settings show the material rows only there.
- **Redefine surfaces, not each pane's CSS.** Some 200 rules paint the page's backgrounds, so rather than making each pane kind see-through, `web/src/styles/material.css` redefines the surface variables inside regions: `--bg` becomes transparent (a region's tint is the one tint, and tints must not pile up), fields, cards and hovered rows become light films of the text's color. Every pane is tinted once at `window.opacity`; terminals draw their own background at it while colors programs gave cells stay opaque ([26](26-web-terminals.md)). A plugin's CSS names a surface by its role and the material does the rest, also for pane kinds added later.
- **Floats stay opaque.** Menus, popovers, switchers, sticky heads, dialogs, drawers and the frames of what paints itself (web pages, VS Code, program windows, PDFs) get opaque backgrounds back: a menu over a pane would mix its text with the pane's, and a site paints its own page.
- **No `backdrop-filter`.** Under a material, one element with a backdrop filter anywhere in a window makes Chromium on macOS composite the whole window without clearing its see-through parts between frames: scrolled terminals and panels leave ghosts and the material darkens. Small overlays are opaque instead.
- **The system draws the material.** A transparent window with CSS blur was rejected: Electron fixes transparency when a window is made, Windows' transparent windows lose their frame, and `backdrop-filter` blurs only the page, not the desktop behind it.

## Invariants

- `web/src/tokens.css` is generated; `make check` fails on a stale one (`tokens.ts --check`).
- Font sizes and radii outside the token files go through `var()`, and the Mobile PWA's stylesheets have no color, shadow or backdrop filter of their own (`backend/scripts/css-tokens.ts --check`).
- No style uses `backdrop-filter`, and every positioned rule painting a `--bg…`, `--field` or `--card` background is among those `material.css` keeps opaque (`web/src/__tests__/theme.test.ts`).
