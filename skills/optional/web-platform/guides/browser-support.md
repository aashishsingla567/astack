---
name: browser-support
description: Which JS and CSS platform features are safe on our support floor, which are harmless enhancements, and which need a feature check and a fallback.
inspired-by:
  - js
  - css
owners:
  - apps/advisor-portal/next.config.ts
  - libs/ui/web/src/styles/globals.css
---

# Browser support

## When

Before using a JS API or CSS feature you have not seen elsewhere in this repo,
or one newer than about 2022.

## Our floor

| Browser       | Minimum | Why                                    |
| ------------- | ------- | -------------------------------------- |
| Chrome / Edge | 111     | Next 16 default build target           |
| Safari (iOS)  | 16.4    | Next 16 default build target           |
| Firefox       | 128     | Tailwind v4's generated CSS needs this |

Next transpiles syntax for these targets but does not polyfill APIs. A
missing API throws at runtime in that browser.

## Safe: use directly

JS:

- `structuredClone` (not `JSON.parse(JSON.stringify(x))`)
- `Array.prototype.at`
- `Object.hasOwn` (not `hasOwnProperty.call`)
- `crypto.randomUUID()` (HTTPS and localhost only; not the `uuid` package for
  new code)
- `AbortSignal.timeout(ms)`, `new Error(msg, { cause })`
- `Intl.NumberFormat`, `Intl.DateTimeFormat`, `Intl.RelativeTimeFormat`,
  `Intl.ListFormat`, `Intl.PluralRules`. Dates still go through `date-fns`
  (see `AGENTS.md`).

In every supported browser, but not in our TypeScript `lib` (ES2022, set in
`tsconfig.base.json` and each project's `tsconfig.json`), so they do not
type-check: `findLast`, `findLastIndex`, `toSorted`, `toReversed`,
`toSpliced`, `with`. Use the ES2022 form (`[...x].sort()`, a loop) until the
`lib` moves up, which is a tsconfig change in its own PR. Never cast to reach
them.

CSS (as Tailwind classes where one exists):

- Container queries (`@container`, `@sm:`), `:has()` (`has-[…]:`)
- `dvh`, `svh`, `lvh` (`h-dvh`, `min-h-svh`)
- `aspect-ratio`, flex and grid `gap`, `inset`, `:focus-visible`,
  `accent-color`, `overscroll-behavior`
- `color-mix()`, `oklch()` (the theme already uses them)
- `inert` (attribute)

## Enhancement: fine to use, ignored where unsupported

Use only where the page is still correct without it:

- `text-wrap: balance` / `pretty` (`text-balance`, `text-pretty`) on headings
  and short copy
- `@starting-style` entry animations (the element just appears without one)
- `fetchPriority` on images
- Same-document view transitions behind
  `"startViewTransition" in document`

## Needs a feature check and a fallback

Do not use these unguarded. Prefer the alternative in the right-hand column.

| Feature                                         | Use instead                                           |
| ----------------------------------------------- | ----------------------------------------------------- |
| `Object.groupBy`, `Map.groupBy`                 | a `reduce` into an object or `Map`                    |
| `Promise.withResolvers`                         | `new Promise((resolve, reject) => …)`                 |
| Set methods (`union`, `intersection`, …)        | spread into arrays and filter                         |
| `Array.fromAsync`                               | a `for await` loop                                    |
| `scheduler.yield()`                             | `await new Promise((r) => setTimeout(r, 0))`          |
| `Intl.DurationFormat`, `Temporal`               | `date-fns` (`formatDuration`, `intervalToDuration`)   |
| Popover API, CSS anchor positioning             | our overlay primitives ([overlays](overlays.md))      |
| `field-sizing: content`                         | keep the measured auto-grow in JS                     |
| `light-dark()`, `interpolate-size`, `calc-size` | explicit values; the `grid-rows-[0fr]` collapse trick |
| `:user-invalid`                                 | RHF `mode: "onTouched"` ([forms](forms.md))           |
| Subgrid, scroll-driven animations               | plain grid; IntersectionObserver-driven classes       |
| `content-visibility`                            | virtualise long lists ([performance](performance.md)) |

A guarded use looks like this; the fallback must be the full behaviour, not a
degraded stub:

```ts
if ("startViewTransition" in document) {
  document.startViewTransition(update);
} else {
  update();
}
```

The JS built-ins in the table (`Object.groupBy`, `Promise.withResolvers`, Set
methods, `Array.fromAsync`) are also missing from our TypeScript `lib`, so
they do not compile even behind a check: use the right-hand column.

If the fallback is the whole implementation anyway, skip the check and use the
fallback.

## Checking a feature

Look the feature up on MDN (the "Browser compatibility" table) and compare each
browser's first version with the floor above. "Baseline Widely available"
features are safe; "Newly available" ones usually are not yet.

## Checks

- Every API or CSS feature newer than the floor is either guarded with a
  working fallback or is an enhancement from the list above.
- No polyfill package was added for a single call site.
