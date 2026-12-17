---
name: performance
description: Keep interactions fast (INP) and pages stable (LCP, CLS) - break up long work, virtualise long lists, size images, split heavy client code, and use passive listeners and the shared observer hooks.
inspired-by:
  - performance
  - break-up-long-tasks
  - identify-inp-causes
  - optimize-image-priority
  - defer-work-until-scroll-ends
  - schedule-tasks-by-priority
owners:
  - libs/ui/web/src/hooks/useIntersectionObserver.ts
  - libs/ui/web/src/hooks/useHasVerticalOverflow.ts
  - libs/utils/core/src/utils/debounce.ts
  - libs/utils/core/src/utils/throttle.ts
  - apps/advisor-portal/next.config.ts
---

# Performance

## When

A click, keypress or filter change that feels slow; rendering a list that can
grow past about 100 rows; adding images; adding a heavy client library; or
listening to scroll, resize or visibility.

## Use our primitive

- Visibility: `useIntersectionObserver` from `@financialist/ui-web/hooks`.
  Size and overflow: `useHasVerticalOverflow`, or one `ResizeObserver` per
  component. Don't write another copy of these hooks in an app.
- Rate limiting: `debounce` / `throttle` from `@financialist/utils-core`
  (`libs/utils/core/src/utils/`).
- Long lists: `@tanstack/react-virtual` (already a dependency of
  advisor-portal).
- React Compiler runs in annotation mode in advisor-portal (`reactCompiler`
  in `next.config.ts`): only functions marked `"use memo"` compile, today the
  Family v2 Editor's hot paths. Everywhere else, and in user-portal, nothing is
  memoised for you: use `useMemo`, `useCallback` and `memo` where a large
  table or editor re-renders.

## Interactions (INP)

The browser can't paint the result of a click while JS is running. Aim for
under 200 ms from input to the next frame.

- Update what the user touched first, then do the heavy part: wrap
  expensive state updates (filtering a big list, recomputing a table) in
  `startTransition` / `useTransition` so the input stays responsive.
- Split long loops over large data into chunks and yield between them:

  ```ts
  const yieldToMain = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

  for (const [index, row] of rows.entries()) {
    process(row);
    if (index % 200 === 199) await yieldToMain();
  }
  ```

  `scheduler.yield()` is not on our browser floor; use the `setTimeout`
  version above.

- Debounce work driven by typing (search requests) by about 200–300 ms.

## Lists

Render only what is visible once a list can exceed about 100 rows: virtualise
with `@tanstack/react-virtual`, or paginate. Give rows a stable `key` (an id,
never the index for reorderable data).

## Images

- Icons: import an icon component from `@financialist/icons/<category>`, not
  `<Image src="/icon.svg">`.
- Photos, logos and illustrations: `next/image` with explicit `width` and
  `height` (or `fill` plus `sizes`, so the browser doesn't download the
  widest variant). Without dimensions, the layout jumps when it loads (CLS).
- Only the largest image visible on first load gets `priority`; everything
  else lazy-loads by default.

## Code splitting

Load heavy client-only pieces (charts, editors, PDF or spreadsheet viewers,
Lottie) with `next/dynamic` where they are not on the first screen. Server
Components must not import through barrels: the reasons are in
`scripts/rsc-boundaries/cli.ts`, and
`pnpm exec nx run rsc-boundaries:check-rsc-boundaries` enforces it.

## Listeners

- Scroll, wheel and touch listeners: `{ passive: true }` unless the handler
  calls `preventDefault()`.
- Throttle scroll and resize handlers, or better, replace them: visibility →
  `useIntersectionObserver`; element size → `ResizeObserver`; breakpoints →
  `useBreakpoints`.
- Always remove listeners and disconnect observers in the effect cleanup.

## DON'T

- Don't use `setTimeout(fn, 0)` to "fix" an ordering bug; find the real
  order. It is fine only for yielding as above.
- Don't read layout (`getBoundingClientRect`, `offsetHeight`) and then write
  styles in a loop; read everything first, then write.
- Don't import a whole library for one helper.

## Browser support

All of the above is on our floor except `scheduler.yield()` and
`content-visibility` (use virtualisation instead).

## Checks

- Chrome DevTools → Performance → record the slow interaction: no task over
  about 50 ms blocks the next frame.
- Lighthouse or the Performance panel on the page: no layout shift when
  images load.
- `next build` output: the route's first-load JS did not grow for code that
  is not on the first screen.
