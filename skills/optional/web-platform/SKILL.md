---
name: web-platform
description: >-
  How web UI should behave in the Next.js apps and libs/ui/web: which overlay
  to use, form autofill and error wiring, toasts and live regions, motion,
  viewport units, INP and images, iframes and postMessage, and which browser
  features our support floor allows. Load with web-ui before writing web TSX.
---

# Web platform

Paths below are relative to `lib/src/javascript/`. Not for the Expo app or
`libs/ui/mobile`.

## 0. Load `web-ui` first

`web-ui` decides where code lives, which existing component to reuse, slots,
imports and tokens. `data-access` owns API types and hooks. A guide here never
overrides them: it says how the platform should behave once you have picked
the piece. When a guide names a component, read that component; it is the
source of truth, not this text.

## 1. Browser support

The supported browsers, and what is safe, what is an enhancement and what
needs a feature check and a fallback, are in
[browser-support](guides/browser-support.md). There is no browserslist; do not
add one in a feature change.

## 2. Pick the guide

| Working on                                                                                      | Read                                                 |
| ----------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| A JS or CSS feature you are not sure every supported browser has                                | [browser-support](guides/browser-support.md)         |
| Modal, sheet, confirm, dropdown, menu, select, tooltip, popover                                 | [overlays](guides/overlays.md)                       |
| Form fields, autofill, validation timing, error messages, Enter to submit                       | [forms](guides/forms.md)                             |
| Toasts, inline alerts, loading and progress, screen-reader announcements                        | [feedback](guides/feedback.md)                       |
| Transitions, animations, spinners                                                               | [motion](guides/motion.md)                           |
| Full-height layouts, responsive layout, sticky headers, z-index                                 | [layout-and-viewport](guides/layout-and-viewport.md) |
| Slow interactions, long lists, images, code splitting, scroll/resize/observe                    | [performance](guides/performance.md)                 |
| iframes, `postMessage`, opening windows, rendering HTML or markdown, cookies and `localStorage` | [security](guides/security.md)                       |

Read the whole guide before writing code. Each one has: when it applies, the
component or hook that already does it, DO / DON'T, browser support, and the
checks to run before you finish.

## 3. Where our rules win over generic web advice

Generic guidance (MDN, Chrome's Modern Web Guidance) often shows plain
HTML/CSS. In this repo:

- **Radix-based primitives, not native `<dialog>` or the `popover`
  attribute.** They already give Escape and outside-click dismissal, and the
  modal ones focus trapping and scroll locking
  ([overlays](guides/overlays.md)). Do not rebuild them with native elements.
- **React Hook Form + Yup** for forms, through the field components and RHF
  adapters. Not native `<form action>` with constraint validation.
- **Tailwind tokens.** Translate guide CSS into theme classes; do not paste
  raw CSS or arbitrary values. The exceptions are values no token can hold,
  which the guides name: `pb-[env(safe-area-inset-bottom)]` and
  `grid-rows-[0fr]`.
- **No `as any`** to pass a new HTML attribute. If React's types lack it, stop
  and report; do not cast.

## 4. Before you finish

- Run the checks listed at the end of each guide you used.
- `pnpm exec nx lint <project>` and `pnpm exec nx test <project>` for each
  touched project.

Guides are adapted from Chrome's Modern Web Guidance; see
[ATTRIBUTION.md](ATTRIBUTION.md).
