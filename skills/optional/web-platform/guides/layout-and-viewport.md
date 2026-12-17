---
name: layout-and-viewport
description: Full-height layouts that survive mobile browser bars and keyboards, container queries vs breakpoints, safe areas, sticky headers and z-index tokens.
inspired-by:
  - responsive-design
  - size-aware-styling
  - css-layout
  - state-aware-sticky-headers
  - form-factor-adaptation
owners:
  - libs/ui/web/tailwind.config.ts
  - libs/ui/web/src/hooks/useBreakpoints.ts
  - libs/ui/web/src/hooks/useStickyHeaderOffset.ts
  - libs/ui/web/src/components/layouts
---

# Layout and viewport

## When

A full-height screen or panel, a layout that changes with available width, a
sticky header, or anything that must sit above or below other layers.

## Use our primitive

- Breakpoints: Tailwind's screens plus `xs` (384px) and `schedule` (580px) in
  `libs/ui/web/tailwind.config.ts`. In JS, `useBreakpoints()` from
  `@financialist/ui-web/hooks` (`isMobile`, `isTablet`, `isDesktop`,
  `isCompact`). Don't add another `matchMedia` hook.
- Layout shells: `libs/ui/web/src/components/layouts/`.
- Sticky section headers under a fixed header: `useStickyHeaderOffset`.
- Layers: the `z-*` theme tokens - `z-app-content-sticky`, `z-app-table-sticky`,
  `z-app-sticky`, `z-app-tabs`, `z-app-header`, `z-overlay`, `z-modal`,
  `z-popover`, `z-above-modal`, `z-toast`.

## Viewport height

On phones, `100vh` (`h-screen`) is the height with the browser bars hidden, so
a full-height screen is taller than what is visible and its bottom is cut off.

| Want                                                    | Use                                   |
| ------------------------------------------------------- | ------------------------------------- |
| Fill the visible screen, stable while scrolling         | `h-svh` / `min-h-svh`                 |
| Track the bars as they show and hide (chat, editors)    | `h-dvh` / `min-h-dvh`                 |
| Desktop-only layouts behind an `md:` / `lg:` breakpoint | `h-dvh` too (same as `vh` on desktop) |

ESLint (`local-web-platform/no-viewport-vh`) reports `h-screen`,
`min-h-screen`, `max-h-screen` and `100vh` in class strings and styles, and
fixes them to `dvh`. The autofix always picks `dvh`: change it to `svh` by hand
for a page shell that should not resize while the user scrolls. Partial heights
such as `max-h-[90vh]` are deliberately not reported. Plain `.css` files are
not linted; use `dvh` or `svh` there too.

Pad fixed bottom bars for the iPhone home indicator:
`pb-[env(safe-area-inset-bottom)]` (as `ResponsiveModal` does).

## Container queries vs breakpoints

- Page-level layout (sidebar vs stacked, number of columns on the page):
  breakpoints (`md:`, `lg:`).
- A component that sits in places of different widths (a card in a grid, a
  panel in a sidebar or a modal): container queries. Mark the parent
  `@container` and style children with `@sm:`, `@md:`, … so the component
  adapts to its slot, not the window.
- Don't use `useBreakpoints` to switch styles that CSS can switch; use it
  only when the rendered tree differs (sheet on mobile, popover on desktop).

## DO

- Let content set height; give scrolling regions `min-h-0` inside flex
  columns so they can shrink and scroll.
- Use `gap-*` for spacing between siblings, not margins on each child.
- Check sticky headers inside scroll containers: `sticky` sticks to the
  nearest scrolling ancestor, not the window.

## DON'T

- Don't use `h-screen` / `100vh` for full-height layouts, behind a breakpoint
  or not.
- Don't use raw `z-[…]` numbers or `zIndex` styles; pick the token whose
  layer you mean, and add a token in `tailwind.config.ts` if none fits.
- Don't measure the window in JS to lay things out (`window.innerHeight`
  heights, resize listeners for column counts) when CSS can do it.

## Browser support

`svh`/`dvh`, container queries and `:has()` are on our floor. Subgrid and
container style queries are not.

## Checks

- Chrome DevTools device mode (iPhone 12 and a small Android) with the URL
  bar shown: nothing at the bottom is cut off, including behind the keyboard
  when a field is focused.
- The component renders correctly in its narrowest and widest slot.
- Sticky headers stay under the app header and above table content.
