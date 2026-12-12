# 24 · Design tokens and design language

One file, `spec/tokens.json`, holds the design language (colors, color themes, window materials, sizes for a pointer and for a finger, layers, motion, densities, contrasts and terminal palettes) for the web UI, the Mobile PWA, the Cloud Portal, the hub and the desktop shell alike.

## Context

The product is drawn in the desktop app's windows under a mouse, in the Mobile PWA under a finger, and in the Cloud Portal in any browser under either. It follows one design language: neutral greys, one accent for focus, selection and what asks for the user, color otherwise only for state, rows of fixed heights, in a light and a dark theme, with a color theme and, in the desktop app, a window material of the user's choice. The same values are needed in the chrome's CSS, the terminals' default colors (settings of the hub), the desktop window before the page paints and the shell that draws a material; copied into each place, they drift.

## Decisions

### One JSON file, a checked-in CSS file generated from it

`make tokens` (`backend/scripts/tokens.ts`) writes `web/src/tokens.css` from `spec/tokens.json`; the hub and the desktop shell import the JSON directly (terminal palettes as defaults of `terminal.colors.*`, theme and material ids as the values of their settings). The Mobile PWA and the Cloud Portal load the web UI's generated stylesheet and keep no tokens of their own. Style Dictionary and other token toolchains were rejected as a Node dependency for one small output. Generating at build time or reading the JSON at run time was rejected: Vite would need a step first, and colors would arrive after the first paint. A theme, a material, a density or a contrast is added as an entry of that file.

### Color themes change only the accent

Themes that change backgrounds and text, as VS Code's do, were rejected: a theme of the accent alone keeps every text contrast checked once. User-defined themes are out of scope. The accent marks only focus, selection, a place's one primary button, badges and an agent waiting for the user; the active tab adds an outline, so it stands out by more than color (WCAG 1.4.1).

### Sizes for a pointer and for a finger

Sizes are in `rem` of the page's root font size, so a page scales its whole chrome by one value (the desktop UI by `appearance.uiFontSize`, [13](13-settings-and-appearance.md#appearance)), and every font size and radius in the stylesheets names a token, so nothing stays behind ([52](52-ui-components.md#sizes-come-from-the-tokens)).

There are two sets: `size`, a pointer's, in rem of the desktop's root, and `touch.size`, a finger's rows, bars, controls and keys, in rem of the touch root. A second set rather than a larger root alone: a root large enough for a finger makes the text and the rows grow alike, and a 24 px row grown to a 16 px root is about 30 px, still a pointer's. What presses the page decides which set it uses:

- **The desktop app: a pointer's.** Its root is the UI font size.
- **The Mobile PWA: a finger's, always.** Its root is the touch root, so every size of the kit grows with it, and its rows, bars, controls and keys take the touch sizes ([53](53-mobile-pwa.md#visual-design)).
- **The Cloud Portal: by the pointer.** Under a mouse its root is the portal root, a pointer's sizes grown with it; under a coarse pointer it is the touch root, with touch rows and controls. Its layout follows the width instead, narrow up to 760 px, where the desktop app goes narrow ([52](52-ui-components.md#the-cloud-portal)), so an iPad held sideways gets the wide layout at a finger's size. Choosing both by one of them was rejected: by the pointer, a tablet's 1024 px would get the phone's list and a narrow window under a mouse a table that does not fit; by the width, a tablet held sideways would get targets sized for a mouse.

The touch root is 16 px, the smallest text iOS does not zoom a field into when it takes the keyboard. The portal root (`font.portalRoot`, 15 px) is larger than the desktop's 13 px: the desktop's root fits an app whose user sets the UI font size and density, while the portal is a page read in a browser with neither, and at 13 px most of its text (descriptions at 11 px, body at 12 px) is smaller than web pages are read at. Its sizes stay a pointer's, in rem, so its rows and controls grow with the text. The browser's default size (16 px, `font-size: medium`) was rejected: it gives a mouse's rows nearly a finger's height, and a reader who wants larger text has the browser's zoom. Both roots are tokens (`--ds-font-portal-root`, `--ds-touch-root`), so the portal names them rather than writing a length, which the stylesheet check refuses and which would drift from the JSON. A density changes only the pointer's sizes: a page at the touch root sets none.

### Layers, motion, density and contrast

- **Layers** are whole numbers, the overlays' 100 apart, from the bottom: content floating over the panes on narrow windows, hints, popovers, dialogs, notifications, then a drag. A higher layer covers every lower one whatever opened last; within a layer the overlay stack raises each overlay by its order of opening ([52](52-ui-components.md#overlays)).
- **Motion** is two durations, entering and leaving, which what appears and goes takes (hints, popovers, dialogs, sheets, the find bar, notifications). `data-motion='reduced'` sets both to 0 ms, so one attribute stops them all and no rule that takes them needs a media query of its own. Motion that does not take them (a spinner, a pulse, a held button's countdown) stops under `:root[data-motion='reduced']`, never under `@media (prefers-reduced-motion)`, which would override a choice made in settings ([13](13-settings-and-appearance.md#appearance)); `backend/scripts/css-tokens.ts` refuses that query and `prefers-contrast` in every stylesheet. Code that waits for an exit reads its duration from the page, not from the JSON, so it waits as long as the animation plays, and not at all with reduced motion.
- **Density** and **contrast** override tokens the base defines rather than adding new ones (density the row height, contrast the muted and faint text and the two borders), so every rule that reads them follows without knowing; the generator refuses an override of a name the base does not define. A page that sets no attribute is compact, of standard contrast and fully animated: the Mobile PWA and the Cloud Portal set no density and take contrast and motion from the system ([13](13-settings-and-appearance.md#appearance)).
- **High contrast** changes only the neutrals, never the accent, so it combines with every color theme, and its colors are opaque, so they hold under the glass material. Muted and faint text reach 7:1 against the background (WCAG 1.4.6) and borders 3:1 (1.4.11), tested from the JSON. Borders keep their width: thicker ones would shift rows of fixed height. Windows' forced colors are left to Chromium, which replaces the page's colors itself.

### Materials

A theme is two independent choices that combine freely, in both the light and the dark theme: the color theme (the accent) and the window material (what the desktop app's windows show behind the page). A material as a color theme was rejected, since glass could not then be combined with an accent. The first material, opaque, is the default; each other names what the shell asks of macOS (a vibrancy) and of Windows 11 22H2 and later (a system backdrop), and how much clearer the chrome is than the panes.

- **Only where the shell draws one.** The page sets `data-material` only for a material the shell draws on this system, so a browser, Linux or an older Windows keeps the opaque look whatever the setting says, and the settings show the material rows only there.
- **Redefine surfaces, not each pane's CSS.** Hundreds of rules paint the page's backgrounds, so rather than making each pane kind see-through, `web/src/styles/material.css` redefines the surface variables inside regions: `--bg` becomes transparent (a region's tint is the one tint, and tints must not pile up), fields, cards and hovered rows become light films of the text's color. Every pane is tinted once at `window.opacity`; terminals draw their own background at it while colors programs gave cells stay opaque ([26](26-web-terminals.md)). A plugin's CSS names a surface by its role and the material does the rest, also for pane kinds added later.
- **Floats stay opaque.** Menus, popovers, switchers, sticky heads, dialogs, drawers and the frames of what paints itself (web pages, VS Code, program windows, PDFs) get opaque backgrounds back, and so does what lies over the panes (the dock maximized): a menu over a pane would mix its text with the pane's, and a site paints its own page.
- **No `backdrop-filter`.** Under a material, one element with a backdrop filter anywhere in a window makes Chromium on macOS composite the whole window without clearing its see-through parts between frames: scrolled terminals and panels leave ghosts and the material darkens. Small overlays are opaque instead.
- **The system draws the material.** A transparent window with CSS blur was rejected: Electron fixes transparency when a window is made, Windows' transparent windows lose their frame, and `backdrop-filter` blurs only the page, not the desktop behind it.

## Invariants

- `web/src/tokens.css` is generated; `make check` fails on a stale one (`tokens.ts --check`).
- The overlays' layers stay at least 100 apart: the overlay stack raises an overlay by up to 99 within its layer (`web/src/ui/overlay.ts`), so a closer layer would be covered by the one below it; the generator refuses a closer one (`STACK_DEPTH` of `backend/scripts/tokens.ts`, the same number as the stack's).
- Code that lays out by number (a windowed list, an option list) takes a size in pixels from the page's root and density (`sizePx` and `useSize` of `web/src/lib/sizes.ts`, the kit's `rowSize.ts`), never a token's number alone, which is wrong at another root font size and in the comfortable density.
- Font sizes and radii outside the token files go through `var()`, and the stylesheets of the Mobile PWA and of the Cloud Portal have no color, shadow or backdrop filter of their own (`backend/scripts/css-tokens.ts --check`).
- No style uses `backdrop-filter`, and every positioned rule painting a `--bg…`, `--field` or `--card` background is among those `material.css` keeps opaque (`web/src/__tests__/theme.test.ts`).
